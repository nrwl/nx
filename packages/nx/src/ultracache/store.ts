import { readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';
import type { NxJsonConfiguration } from '../config/nx-json';
import {
  FileLock,
  UltracacheConfigurationStore,
  IS_WASM,
  type UltracacheConfigurations,
} from '../native';
import {
  getDbConnection,
  sharedWorkspaceDataDirectory,
} from '../utils/db-connection';
import { getLatestCommitSha } from '../utils/git-utils';
import { logger } from '../utils/logger';
import { output } from '../utils/output';
import { workspaceRoot } from '../utils/workspace-root';
import {
  ultracacheEnv,
  isUltracacheConfigurationFetchEnabled,
  type UltracacheCloudOptions,
  type UltracacheEnv,
} from './config';
import {
  fetchUltracacheConfigurations,
  loadCloudClient,
  readUltracachePipelineId,
  type ReadUltracacheConfigurationsResult,
} from './fetch';

/**
 * What resolving this run's Ultracache configurations came to. Only an
 * outcome that resolved carries them.
 */
export type UltracacheConfigurationOutcome =
  | { status: 'fetched' | 'cached'; configurations: UltracacheConfigurations }
  | { status: 'skipped'; reason: string; message: string };

export function skippedUltracacheOutcome(
  reason: string,
  message: string
): UltracacheConfigurationOutcome {
  return { status: 'skipped', reason, message };
}

/** The configurations an outcome resolved to, if any. */
export function configurationsOf(
  outcome: UltracacheConfigurationOutcome | null
): UltracacheConfigurations | undefined {
  return outcome && outcome.status !== 'skipped'
    ? outcome.configurations
    : undefined;
}

// Reasons that indicate misconfiguration rather than an expected offline
// state or a client that simply predates Ultracache.
const WARNED_REASONS = new Set([
  'unauthorized',
  'invalid-response',
  'write-failed',
]);

/** The Ultracache configuration store in this process's workspace database. */
export function getUltracacheConfigurationStore(): UltracacheConfigurationStore {
  return new UltracacheConfigurationStore(getDbConnection());
}

/**
 * Stores the configurations the Nx Cloud client read for `requestedCommit` and
 * returns their handle, for `runDiscreteTasks` and `runContinuousTasks`. Exposed to the
 * client through `nx/nx-cloud-internals`. Throws with the store's `code`.
 */
export function importUltracacheConfigurations(
  requestedCommit: string,
  configurations: ReadUltracacheConfigurationsResult['configurations']
): UltracacheConfigurations {
  return getUltracacheConfigurationStore().importEntries(
    requestedCommit,
    configurations
  );
}

/** Imports the immutable manifest and objects supplied by the Nx Cloud client. */
export function importUltracacheConfigurationFiles(
  requestedCommit: string,
  manifestPath: string,
  filesDirectory: string
): UltracacheConfigurations {
  return getUltracacheConfigurationStore().importFiles(
    requestedCommit,
    manifestPath,
    filesDirectory
  );
}

/**
 * The stored version `importUltracacheConfigurations` returned, reopened by its commit and
 * `resolution.fetchedAt`, so other processes hash from it without importing
 * it again. `null` when it isn't stored. Exposed through `nx/nx-cloud-internals`.
 */
export function openUltracacheConfigurations(
  commit: string,
  fetchedAt: number
): UltracacheConfigurations | null {
  return getUltracacheConfigurationStore().getVersion(commit, fetchedAt);
}

/**
 * This run's Ultracache configurations for HEAD, in the process that owns the
 * fetch: the set stored for this CI pipeline, otherwise what Nx Cloud reads,
 * imported into the store. Each pipeline pins its own set, so a checkout
 * reused by a later pipeline at the same commit imports that pipeline's set
 * instead of hashing with the earlier one's. Without a pipeline id (outside
 * a pipeline, or a Nx Cloud client that can't name it), the newest stored set
 * for HEAD is reused. Returns `null` when Ultracache is not enabled for this
 * workspace; never throws.
 */
export async function loadUltracacheConfigurationsForRun(
  nxJson: NxJsonConfiguration,
  runnerOptions: UltracacheCloudOptions,
  env: UltracacheEnv = ultracacheEnv()
): Promise<UltracacheConfigurationOutcome | null> {
  if (!isUltracacheConfigurationFetchEnabled(nxJson, runnerOptions, env)) {
    return null;
  }
  const head = getLatestCommitSha();
  if (!head) {
    return reportUltracacheConfigurationResolution(
      skippedUltracacheOutcome('not-a-git-repo', 'Could not resolve HEAD')
    );
  }
  try {
    const store = getUltracacheConfigurationStore();
    // Loaded once for both the pipeline id and, on a miss, the read.
    const cloudClient = loadCloudClient(runnerOptions);
    cloudClient.catch(() => {});
    const pipelineId = await readUltracachePipelineId(cloudClient);
    const cached = () => {
      const stored = pipelineId
        ? storedForPipeline(store, head, pipelineId)
        : store.get(head);
      return (
        stored &&
        reportUltracacheConfigurationResolution({
          status: 'cached',
          configurations: stored,
        })
      );
    };
    return (
      cached() ??
      // Processes that miss together fetch once: the rest find its set.
      (await withUltracacheConfigurationFetchLock(async () => {
        const stored = cached();
        if (stored) {
          return stored;
        }
        const result = await fetchUltracacheConfigurations(
          runnerOptions,
          cloudClient
        );
        const configurations =
          'files' in result
            ? store.importFiles(
                head,
                result.files.manifestPath,
                result.files.filesDirectory
              )
            : store.importEntries(head, result.configurations);
        if (pipelineId) {
          recordPipelineImport(
            head,
            pipelineId,
            configurations.resolution.fetchedAt
          );
        }
        return reportUltracacheConfigurationResolution({
          status: 'fetched',
          configurations,
        });
      }))
    );
  } catch (e) {
    // No fallback to an older set for this commit: it would hash from a
    // recording the run could not refresh, and CI can hash natively instead.
    return reportUltracacheConfigurationResolution(
      skippedUltracacheOutcome(reasonFromError(e), errorMessage(e))
    );
  }
}

/**
 * The set each pipeline imported, per commit, beside the workspace database.
 * Written under the fetch lock.
 */
const PIPELINE_IMPORTS_FILE = 'ultracache-configuration-pipelines.json';
const MAX_PIPELINE_IMPORTS = 32;

interface PipelineImport {
  commit: string;
  pipelineId: string;
  fetchedAt: number;
}

function pipelineImportKey(commit: string, pipelineId: string): string {
  return JSON.stringify([commit, pipelineId]);
}

function pipelineImportsPath(): string {
  return join(
    sharedWorkspaceDataDirectory(workspaceRoot),
    PIPELINE_IMPORTS_FILE
  );
}

function readPipelineImports(): Record<string, PipelineImport> {
  try {
    const parsed = JSON.parse(readFileSync(pipelineImportsPath(), 'utf-8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** The set this pipeline imported for `commit`, if it is still stored. */
function storedForPipeline(
  store: UltracacheConfigurationStore,
  commit: string,
  pipelineId: string
): UltracacheConfigurations | null {
  const recorded = readPipelineImports()[pipelineImportKey(commit, pipelineId)];
  return typeof recorded?.fetchedAt === 'number'
    ? store.getVersion(commit, recorded.fetchedAt)
    : null;
}

function recordPipelineImport(
  commit: string,
  pipelineId: string,
  fetchedAt: number
): void {
  const imports = readPipelineImports();
  imports[pipelineImportKey(commit, pipelineId)] = {
    commit,
    pipelineId,
    fetchedAt,
  };
  const kept = Object.entries(imports)
    .sort(([, a], [, b]) => b.fetchedAt - a.fetchedAt)
    .slice(0, MAX_PIPELINE_IMPORTS);
  const path = pipelineImportsPath();
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(Object.fromEntries(kept)));
    renameSync(temporary, path);
  } catch (e) {
    // Without the record the next load fetches again, which is only slower.
    logger.verbose(
      `Could not record the Ultracache configuration pipeline: ${errorMessage(e)}`
    );
  }
}

/** Runs `fetch` holding a lock beside the workspace database, across processes. */
async function withUltracacheConfigurationFetchLock<T>(
  fetch: () => Promise<T>
): Promise<T> {
  if (IS_WASM) {
    return fetch();
  }
  const lock = new FileLock(
    join(
      sharedWorkspaceDataDirectory(workspaceRoot),
      'ultracache-configuration.lock'
    )
  );
  while (!lock.tryLock()) {
    await lock.wait();
  }
  try {
    return await fetch();
  } finally {
    lock.unlock();
  }
}

const OFFLINE_CODES = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ETIMEDOUT',
]);

/** A skip reason from an error's `code`: from the Nx Cloud read or the store. */
function reasonFromError(e: unknown): string {
  const code = (e as { code?: unknown })?.code;
  if (typeof code !== 'string') return 'fetch-failed';
  if (OFFLINE_CODES.has(code)) return 'offline';
  return code.toLowerCase().replace(/_/g, '-');
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** Warns or logs what a resolution came to. */
function reportUltracacheConfigurationResolution(
  outcome: UltracacheConfigurationOutcome
): UltracacheConfigurationOutcome {
  if (outcome.status === 'skipped') {
    if (WARNED_REASONS.has(outcome.reason)) {
      output.warn({
        title: `Nx Cloud Ultracache configurations are unavailable (${outcome.reason})`,
        bodyLines: [outcome.message, 'Tasks will be hashed without them.'],
      });
    } else {
      logger.verbose(
        `Skipping Nx Cloud Ultracache configurations (${outcome.reason}): ${outcome.message}`
      );
    }
    return outcome;
  }
  const { resolution } = outcome.configurations;
  logger.verbose(
    `Nx Cloud Ultracache configurations ${outcome.status}: ${resolution.tasks} tasks for ${resolution.requestedCommit.slice(
      0,
      12
    )}`
  );
  return outcome;
}
