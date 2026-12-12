// Public API of @nx/devkit. See ../devkit-exports.ts before adding to it.
/**
 * @category Logger
 */
export { logger } from '../utils/logger';

/**
 * @category Utils
 */
export { output } from '../utils/output';

/**
 * @category Utils
 */
export { parseJson, serializeJson, stripJsonComments } from '../utils/json';

/**
 * @category Utils
 */
export type { JsonParseOptions, JsonSerializeOptions } from '../utils/json';

/**
 * @category Utils
 */
export { readJsonFile, writeJsonFile } from '../utils/fileutils';

/**
 * @category Utils
 */
export { stripIndents } from '../utils/strip-indents';

/**
 * @category Utils
 */
export { joinPathFragments, normalizePath } from '../utils/path';

/**
 * @category Utils
 */
export { hashArray } from '../hasher/file-hasher';
