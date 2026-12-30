// Public API of @nx/devkit. See ../devkit-exports.ts before adding to it.
/**
 * @category Workspace
 */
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
export { glob, globAsync } from '../generators/utils/glob';

/**
 * @category Generators
 */
export {
  addProjectConfiguration,
  getProjects,
  readNxJson,
  readProjectConfiguration,
  removeProjectConfiguration,
  updateNxJson,
  updateProjectConfiguration,
} from '../generators/utils/project-configuration';

/**
 * @category Package Manager
 */
export { acknowledgeBuildScripts } from '../utils/acknowledge-build-scripts';
