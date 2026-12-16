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
  type ReadUltracacheConfigurationsResult,
  type UltracacheTaskDefaults,
} from './fetch';

/**
 * What resolving this run's Ultracache configurations came to. Only an
 * outcome that resolved carries them.
 */
export type UltracacheConfigurationOutcome = (
  | { status: 'fetched' | 'cached'; configurations: UltracacheConfigurations }
  | { status: 'skipped'; reason: string; message: string }
) & {
  /** Stays in the command process, even when the daemon hashes the tasks. */
  taskDefaults?: UltracacheTaskDefaults;
};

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
  performance.mark('importUltracacheConfigurationFiles:start');
  const configurations = getUltracacheConfigurationStore().importFiles(
    requestedCommit,
    manifestPath,
    filesDirectory
  );
  performance.mark('importUltracacheConfigurationFiles:end');
  performance.measure(
    'importUltracacheConfigurationFiles',
    'importUltracacheConfigurationFiles:start',
    'importUltracacheConfigurationFiles:end'
  );
  return configurations;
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
 * fetch: the newest stored set, otherwise what Nx Cloud reads, imported into
 * the store. The store stops returning a set well before it deletes it (see
 * `RETENTION_MILLIS` in `native/ultracache/store.rs`), so the run's set
 * outlasts the run. Returns `null` when Ultracache is not enabled for this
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
  // The defaults can change while HEAD's recordings stay cached. Read them
  // even on a first run, sharing the client with a fetch on a cache miss.
  const client = loadCloudClient(runnerOptions);
  const [outcome, taskDefaults] = await Promise.all([
    loadConfigurationsForHead(runnerOptions, client),
    client
      .then((c) => c?.readUltracacheTaskDefaults?.({ workspaceRoot }))
      .catch((e) => {
        logger.verbose(
          `Skipping Nx Cloud Ultracache task defaults: ${errorMessage(e)}`
        );
        return undefined;
      }),
  ]);
  return taskDefaults ? { ...outcome, taskDefaults } : outcome;
}

async function loadConfigurationsForHead(
  runnerOptions: UltracacheCloudOptions,
  client: ReturnType<typeof loadCloudClient>
): Promise<UltracacheConfigurationOutcome> {
  const head = getLatestCommitSha();
  if (!head) {
    return reportUltracacheConfigurationResolution(
      skippedUltracacheOutcome('not-a-git-repo', 'Could not resolve HEAD')
    );
  }
  performance.mark('loadUltracacheConfigurationsForRun:start');
  try {
    const store = getUltracacheConfigurationStore();
    const cached = () => {
      const stored = store.get(head);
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
          client
        );
        return reportUltracacheConfigurationResolution({
          status: 'fetched',
          configurations:
            'files' in result
              ? store.importFiles(
                  head,
                  result.files.manifestPath,
                  result.files.filesDirectory
                )
              : store.importEntries(head, result.configurations),
        });
      }))
    );
  } catch (e) {
    // No fallback to an older set for this commit: it would hash from a
    // recording the run could not refresh, and CI can hash natively instead.
    return reportUltracacheConfigurationResolution(
      skippedUltracacheOutcome(reasonFromError(e), errorMessage(e))
    );
  } finally {
    performance.mark('loadUltracacheConfigurationsForRun:end');
    performance.measure(
      'loadUltracacheConfigurationsForRun',
      'loadUltracacheConfigurationsForRun:start',
      'loadUltracacheConfigurationsForRun:end'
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
