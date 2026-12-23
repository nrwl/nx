import { PluginEvaluationCache } from '../../../native';
import {
  getDbConnection,
  getLocalDbConnection,
} from '../../../utils/db-connection';
import { isCI } from '../../../utils/is-ci';
import { logger } from '../../../utils/logger';

/**
 * Results are large, so the database checkouts share keeps them out of the one
 * task runs write to. Its name does not depend on the machine, so it can be
 * restored on another one.
 */
const SHARED_DB_NAME = 'plugin-cache';

let cache: PluginEvaluationCache | null | undefined;

/**
 * Runs `use` on the plugin cache database, or answers `fallback` when the
 * database cannot be opened or read. Plugins run without a cache then.
 */
export function withPluginCache<T, F>(
  use: (cache: PluginEvaluationCache) => T,
  fallback: F
): T | F {
  try {
    if (cache === undefined) {
      // Set first, so a database that cannot be opened is tried only once.
      cache = null;
      cache = new PluginEvaluationCache(
        // CI saves and restores the workspace, not the home directory.
        isCI()
          ? getLocalDbConnection()
          : getDbConnection({ dbName: SHARED_DB_NAME })
      );
    }
    return cache ? use(cache) : fallback;
  } catch (e) {
    logger.verbose(`[plugin-evaluation-cache] database error: ${e}`);
    return fallback;
  }
}
