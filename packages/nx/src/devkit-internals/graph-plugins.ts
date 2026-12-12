// nx internals for @nx/devkit. See ../devkit-internals.ts for the version rules.
export { retrieveProjectConfigurationsWithAngularProjects } from '../project-graph/utils/retrieve-workspace-files';

export {
  mergeTargetConfigurations,
  resolveCommandSyntacticSugar,
  resolveNxTokensInOptions,
} from '../project-graph/utils/project-configuration/target-merging';

export {
  findMatchingTargetNames,
  readProjectConfigurationsFromRootMap,
} from '../project-graph/utils/project-configuration/project-nodes-manager';

export { findMatchingConfigFiles } from '../project-graph/utils/project-configuration-utils';

export {
  createTargetDefaultsResults,
  readTargetDefaultsForTarget,
  resolveApplicableTargetDefaults,
} from '../project-graph/utils/project-configuration/target-defaults';

export { retrieveProjectConfigurations } from '../project-graph/utils/retrieve-workspace-files';

export { LoadedNxPlugin } from '../project-graph/plugins/loaded-nx-plugin';

export * from '../project-graph/error-types';

export { PluginCache, safeWriteFileCache } from '../utils/plugin-cache-utils';

export { emitPluginWorkerLog } from '../project-graph/plugins/isolation/worker-streaming';

export { matchPluginFiles, unmatchedProjectPatterns } from '../native';

export { getGlobPatternsFromPackageManagerWorkspaces } from '../plugins/package-json';

export {
  buildPackageJsonPatterns,
  buildPackageJsonWorkspacesMatcher,
} from '../plugins/package-json/create-nodes';

// Sourced from the leaf module rather than ./utils/plugins: the barrel index
// pulls output.ts and core-plugins.ts into the eager closure for a function that
// depends on neither.
export { deriveGroupNameFromTarget } from '../utils/plugins/atomizer-utils';

export { findInstalledPlugins } from '../utils/plugins/installed-plugins';
