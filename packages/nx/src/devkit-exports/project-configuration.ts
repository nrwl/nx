// Public API of @nx/devkit. See ../devkit-exports.ts before adding to it.
/**
 * @category Workspace
 */
export type {
  ProjectConfiguration,
  ProjectsConfigurations,
  ProjectType,
  TargetConfiguration,
  TargetDependencyConfig,
} from '../config/workspace-json-project-json';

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
