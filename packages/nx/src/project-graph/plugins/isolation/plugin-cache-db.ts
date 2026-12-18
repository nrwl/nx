import { PluginCache } from '../../../native';
import { getDbConnection } from '../../../utils/db-connection';
import { logger } from '../../../utils/logger';

/**
 * Results are large, so they get a database of their own rather than lengthen
 * the writes task runs wait on. Its name does not depend on the machine, so it
 * can be restored on another one.
 */
const DB_NAME = 'plugin-cache';

let cache: PluginCache | null | undefined;

/**
 * Runs `use` on the plugin cache database, or answers `fallback` when the
 * database cannot be opened or read. Plugins run without a cache then.
 */
export function withPluginCache<T, F>(
  use: (cache: PluginCache) => T,
  fallback: F
): T | F {
  try {
    if (cache === undefined) {
      // Set first, so a database that cannot be opened is tried only once.
      cache = null;
      cache = new PluginCache(getDbConnection({ dbName: DB_NAME }));
    }
    return cache ? use(cache) : fallback;
  } catch (e) {
    logger.verbose(`[plugin-evaluation-cache] database error: ${e}`);
    return fallback;
  }
}
