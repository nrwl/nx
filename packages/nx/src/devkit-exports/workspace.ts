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
  Workspace,
  WorkspaceJsonConfiguration,
} from '../config/workspace-json-project-json';

/**
 * @category Workspace
 */
export type {
  ExpandedPluginConfiguration,
  ImplicitDependencyEntry,
  ImplicitJsonSubsetDependency,
  NxAffectedConfig,
  NxConformanceConfiguration,
  NxOwnersConfiguration,
  NxJsonConfiguration,
  PluginConfiguration,
  TargetDefaults,
  TargetDefaultEntry,
  TargetDefaultValue,
  TargetDefaultArrayEntry,
  TargetDefaultFilter,
} from '../config/nx-json';

/**
 * @category Package Manager
 */
export type { PackageManager } from '../utils/package-manager';

/**
 * @category Package Manager
 */
export {
  detectPackageManager,
  getPackageManagerCommand,
  getPackageManagerVersion,
  isWorkspacesEnabled,
} from '../utils/package-manager';

/**
 * @category Package Manager
 */
export { acknowledgeBuildScripts } from '../utils/acknowledge-build-scripts';

/**
 * @category Utils
 */
export { workspaceRoot } from '../utils/workspace-root';

/**
 * @category Utils
 */
export { cacheDir } from '../utils/cache-directory';
