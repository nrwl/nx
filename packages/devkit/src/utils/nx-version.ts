import { join } from 'path';

/**
 * @description The version of Nx used by the workspace. Returns null if no version is found.
 */
export const NX_VERSION: string = require(join('nx', 'package.json')).version;
