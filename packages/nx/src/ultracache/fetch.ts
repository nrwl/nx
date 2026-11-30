import { findAncestorNodeModules } from '../nx-cloud/resolution-helpers';
import {
  verifyOrUpdateNxCloudClient,
  type NxCloudClient,
} from '../nx-cloud/update-manager';
import { logger } from '../utils/logger';
import { workspaceRoot } from '../utils/workspace-root';
import type { UltracacheCloudOptions } from './config';

const READ_TIMEOUT_MS = 10_000;

/** The Nx Cloud client's `readUltracacheConfigurations` contract, as far as nx uses it. */
export interface ReadUltracacheConfigurationsOptions {
  workspaceRoot?: string;
  nxCloudOptions?: UltracacheCloudOptions;
  timeoutMs?: number;
}

export interface ReadUltracacheConfiguration {
  commit: string;
  inputs: readonly string[];
  outputs: readonly string[];
}

export interface ReadUltracacheConfigurationsResult {
  configurations: Readonly<Record<string, ReadUltracacheConfiguration>>;
}

export interface ReadUltracacheConfigurationFilesResult {
  commits: string[];
  updatedAt: number;
  manifestPath: string;
  filesDirectory: string;
}

/**
 * Reads HEAD's Ultracache configurations from Nx Cloud. Throws with a `code`
 * saying why it could not: the client's own, or `NO_CLOUD_CLIENT`, `UNSUPPORTED_CLIENT` or
 * `NO_CONFIGURATIONS`.
 */
export async function fetchUltracacheConfigurations(
  runnerOptions: UltracacheCloudOptions,
  cloudClient: Promise<NxCloudClient | undefined> = loadCloudClient(
    runnerOptions
  )
): Promise<
  | ReadUltracacheConfigurationsResult
  | { files: ReadUltracacheConfigurationFilesResult }
> {
  const client = await cloudClient.catch((e) => {
    throw codedError(
      'NO_CLOUD_CLIENT',
      e instanceof Error ? e.message : String(e)
    );
  });
  if (!client) {
    throw codedError(
      'NO_CLOUD_CLIENT',
      'The Nx Cloud client could not be loaded'
    );
  }
  const options = {
    workspaceRoot,
    nxCloudOptions: runnerOptions,
    timeoutMs: READ_TIMEOUT_MS,
  };
  if (typeof client.readUltracacheConfigurationFiles === 'function') {
    const files = await client.readUltracacheConfigurationFiles(options);
    if (files) return { files };
  } else if (typeof client.readUltracacheConfigurations === 'function') {
    const result = await client.readUltracacheConfigurations(options);
    if (result) return result;
  } else {
    throw codedError(
      'UNSUPPORTED_CLIENT',
      'The installed Nx Cloud client does not expose Ultracache configurations; update nx-cloud'
    );
  }
  throw codedError(
    'NO_CONFIGURATIONS',
    'Nx Cloud returned no Ultracache configurations'
  );
}

/**
 * The Nx Cloud client's say in which stored set of `commit` this run reuses.
 * It keeps that per CI pipeline, so a later pipeline at the same commit
 * imports its own pinned set instead of hashing with an earlier one's.
 */
export interface UltracacheConfigurationReuse {
  /**
   * The `fetchedAt` of the stored set to reuse; `null` to fetch (also when
   * the client can't be loaded); `undefined` to reuse the newest stored set
   * (outside a pipeline, or a client without a say).
   */
  toReuse(): number | null | undefined;
  /** Tells the client which stored set this run imported. */
  recordImport(fetchedAt: number): void;
}

export async function ultracacheConfigurationReuse(
  cloudClient: Promise<NxCloudClient | undefined>,
  commit: string,
  runnerOptions: UltracacheCloudOptions
): Promise<UltracacheConfigurationReuse> {
  const client = await cloudClient.catch(() => undefined);
  if (!client) {
    // No client to fetch with: no stored set either, the run hashes natively.
    return { toReuse: () => null, recordImport: () => {} };
  }
  if (
    typeof client.ultracacheConfigurationsToReuse !== 'function' ||
    typeof client.recordUltracacheConfigurationsImport !== 'function'
  ) {
    return { toReuse: () => undefined, recordImport: () => {} };
  }
  const options = { commit, nxCloudOptions: runnerOptions };
  return {
    toReuse: () => {
      try {
        return client.ultracacheConfigurationsToReuse(options);
      } catch {
        return null;
      }
    },
    recordImport: (fetchedAt) => {
      try {
        client.recordUltracacheConfigurationsImport({ ...options, fetchedAt });
      } catch (e) {
        // Without the record the next run in this pipeline fetches again, which is only slower.
        logger.verbose(
          `Could not record the imported Ultracache configurations: ${e instanceof Error ? e.message : String(e)}`
        );
      }
    },
  };
}

export async function loadCloudClient(
  runnerOptions: UltracacheCloudOptions
): Promise<NxCloudClient | undefined> {
  const client = (await verifyOrUpdateNxCloudClient(runnerOptions))
    ?.nxCloudClient;
  client?.configureLightClientRequire()(findAncestorNodeModules(__dirname, []));
  return client;
}

function codedError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}
