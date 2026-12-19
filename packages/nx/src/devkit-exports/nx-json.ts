// Public API of @nx/devkit. See ../devkit-exports.ts before adding to it.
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
 * @category Generators
 */
export {
  readNxJson,
  updateNxJson,
} from '../generators/utils/project-configuration';
