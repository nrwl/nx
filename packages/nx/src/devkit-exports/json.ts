// Public API of @nx/devkit. See ../devkit-exports.ts before adding to it.
/**
 * @category Generators
 */
export { readJson, updateJson, writeJson } from '../generators/utils/json';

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
