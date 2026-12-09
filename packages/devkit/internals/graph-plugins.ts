export {
  PluginCache,
  safeWriteFileCache,
  emitPluginWorkerLog,
  unmatchedProjectPatterns,
  buildPackageJsonPatterns,
  buildPackageJsonWorkspacesMatcher,
  createTargetDefaultsResults,
  deriveGroupNameFromTarget,
  findInstalledPlugins,
  findMatchingConfigFiles,
  findMatchingTargetNames,
  getGlobPatternsFromPackageManagerWorkspaces,
  matchPluginFiles,
  mergeTargetConfigurations,
  resolveCommandSyntacticSugar,
  resolveNxTokensInOptions,
} from 'nx/src/devkit-internals/graph-plugins';
export {
  calculateHashForCreateNodes,
  calculateHashesForCreateNodes,
} from '../src/utils/calculate-hash-for-create-nodes';
export { loadConfigFile, clearRequireCache } from '../src/utils/config-utils';
export {
  isRequireEsmRaceError,
  retryOnRequireEsmRace,
} from '../src/utils/require-esm-race';
export { findPluginForConfigFile } from '../src/utils/find-plugin-for-config-file';
export { getNamedInputs } from '../src/utils/get-named-inputs';
export {
  matchNxDirective,
  NX_DIRECTIVE_NAMES,
  parseNxDirectives,
  readNxDirectiveHeader,
  type NxDirectiveHeaderLine,
} from '../src/utils/nx-directives';
export {
  applyTestFileDirectives,
  appliesTestFileDirective,
  recordedTestFile,
  type TestFileDirective,
} from '../src/utils/test-file-directives';
export { dependsOnProjects } from '../src/utils/test-file-depends-on';
export { hasIgnoreServerInputsDirective } from '../src/utils/ignore-server-inputs-directive';
