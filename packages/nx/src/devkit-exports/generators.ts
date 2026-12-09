// Public API of @nx/devkit. See ../devkit-exports.ts before adding to it.
/**
 * @category Tree
 */
export type { FileChange, Tree } from '../generators/tree';

export type {
  Generator,
  GeneratorCallback,
  GeneratorsJson,
  Migration,
  MigrationReturnObject,
  MigrationsJson,
} from '../config/misc-interfaces';

export { workspaceLayout } from '../config/configuration';

/**
 * @category Generators
 */
export {
  addProjectConfiguration,
  getProjects,
  readProjectConfiguration,
  removeProjectConfiguration,
  updateProjectConfiguration,
} from '../generators/utils/project-configuration';

/**
 * @category Generators
 */
export { glob, globAsync } from '../generators/utils/glob';

/**
 * @category Generators
 */
export {
  readNxJson,
  updateNxJson,
} from '../generators/utils/project-configuration';

/**
 * @category Generators
 */
export { readJson, updateJson, writeJson } from '../generators/utils/json';
