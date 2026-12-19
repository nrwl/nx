/**
 * Note to developers: STOP! These are nx internals, not part of the public
 * @nx/devkit API.
 *
 * This barrel is NOT under @nx/devkit's version-tolerance contract. That contract
 * (nx at the current major +/- 1, per devkit's peerDependencies) covers the public
 * @nx/devkit API only. Two classes of consumer read this file, and the rules
 * differ:
 *
 *   1. packages/devkit/src/ — devkit's own implementation. It ships to external
 *      plugins, so it *does* run under the +/- 1 tolerance (@nx/devkit@23 may be
 *      installed against nx@22) and must still guard: check at runtime, or only
 *      use symbols that have existed since the oldest supported nx major.
 *   2. First-party plugins in this repo, via @nx/devkit/internal. They release in
 *      lockstep with nx, so they require an exactly matching nx version and need
 *      no guarding.
 *
 * See packages/devkit/CLAUDE.md.
 */
export { createTempNpmDirectory } from './utils/package-manager';
export {
  getExecutorInformation,
  parseExecutor,
} from './command-line/run/executor-utils';
export { calculateDefaultProjectName } from './config/calculate-default-project-name';
export { retrieveProjectConfigurationsWithAngularProjects } from './project-graph/utils/retrieve-workspace-files';
export {
  findMatchingTargetNames,
  readProjectConfigurationsFromRootMap,
} from './project-graph/utils/project-configuration/project-nodes-manager';
export { findMatchingConfigFiles } from './project-graph/utils/project-configuration-utils';
export {
  createTargetDefaultsResults,
  readTargetDefaultsForTarget,
  resolveApplicableTargetDefaults,
} from './project-graph/utils/project-configuration/target-defaults';
// Only the tree-bound checkers and their type cross the boundary. The
// primitives they are built from carry preconditions a caller can violate - a
// chain must be resolved from the file's own directory, and the array it
// returns is the memo cache itself - and nothing outside this package needs
// them.
export {
  createGitIgnoreChecker,
  createOxfmtIgnoreChecker,
  createPrettierIgnoreChecker,
  type TreeIgnoreChecker,
} from './utils/ignore';
export { splitTarget } from './utils/split-target';
export {
  selectPrompt,
  multiselectPrompt,
  textPrompt,
  confirmationPrompt,
  type Choice as PromptChoice,
} from './utils/prompt-helpers';
export {
  combineOptionsForExecutor,
  validateOptsAgainstSchema,
} from './utils/params';
export { sortObjectByKeys } from './utils/object-sort';
export { splitByColons } from './utils/split-target';
export { retrieveProjectConfigurations } from './project-graph/utils/retrieve-workspace-files';
export { LoadedNxPlugin } from './project-graph/plugins/loaded-nx-plugin';
export * from './project-graph/error-types';
export { interpolate } from './tasks-runner/utils';
export { createCliOptions } from './utils/create-cli-options';
export { createOverrides } from './utils/command-line-utils';
export {
  isUsingPrettierInTree,
  prettierConfigFiles,
} from './utils/formatters/prettier';
export { detectFormatter, detectFormatterInTree } from './utils/formatters';
export type { FormatterType } from './utils/formatters';
export {
  formatFilesWithOxfmt,
  oxfmtConfigFiles,
} from './utils/formatters/oxfmt';
export { globalSpinner } from './utils/spinner';
export { handleErrors } from './utils/handle-errors';
export {
  checkCircularPath,
  circularPathHasPair,
  expandIgnoredCircularDependencies,
  findFilesInCircularPath,
  findFilesWithDynamicImports,
  getPath,
  pathExists,
} from './project-graph/utils/project-graph-paths';
export { handleImport } from './utils/handle-import';
export {
  resolveImplementation,
  resolveSchema,
  ImplementationResolutionError,
  SchemaResolutionError,
} from './config/schema-utils';
export {
  resolvePrompt,
  PromptResolutionError,
} from './command-line/migrate/prompt-files';
export {
  checkFilesAreInputs,
  checkFilesAreOutputs,
} from './hasher/check-task-files';
export {
  acknowledgeBuildScripts,
  acknowledgeDeclaredBuildScripts,
} from './utils/acknowledge-build-scripts';

// Exposed for first-party plugins in this repo (imported via @nx/devkit/internal).
export { default as runCommandsExecutor } from './executors/run-commands/run-commands.impl';
// NOTE: distinct from @nx/devkit's TaskResult (tasks-runner/life-cycle) —
// this is the batch-executor result shape.
export type { TaskResult } from './config/misc-interfaces';
export { toNewFormat, toOldFormat } from './adapter/angular-json';
export { setupAiAgentsGenerator } from './ai/set-up-ai-agents/set-up-ai-agents';
export type { Agent } from './ai/utils';
export type { GeneratorInformation } from './command-line/generate/generator-utils';
export { getGeneratorInformation } from './command-line/generate/generator-utils';
// Type-only: a value re-export would pull release-graph and the project graph
// into this barrel's eager closure, which every plugin worker loads. Not a
// cycle — nothing under packages/nx/src imports the barrel.
export type { FinalConfigForProject } from './command-line/release/utils/release-graph';
export { BatchFunctionRunner } from './command-line/watch/watch';
export type { BatchExecutorTaskResult } from './config/misc-interfaces';
export type { NxReleaseVersionConfiguration } from './config/nx-json';
export type { FileDataDependency } from './config/project-graph';
export {
  fileDataDepTarget,
  fileDataDepType,
  isProjectGraphExternalNode,
  isProjectGraphProjectNode,
} from './config/project-graph';
export type { UnregisterCallback } from './daemon/client/daemon-client';
export type { ChangedFile } from './daemon/message-types/messages';
export { daemonClient } from './daemon/client';
export type { RunCommandsOptions } from './executors/run-commands/run-commands.impl';
export {
  LARGE_BUFFER,
  interpolateArgsIntoCommand,
  normalizeArgs as normalizeRunCommandsArgs,
} from './executors/run-commands/run-commands.impl';
export { getRelativeProjectJsonSchemaPath } from './generators/utils/project-configuration';
export { filterUsingGlobPatterns, getTargetInputs } from './hasher/task-hasher';
export { FileLock, matchPluginFiles, unmatchedProjectPatterns } from './native';
export { transformProjectGraphForProjectMatching } from './native/transform-objects';
export { connectToNxCloud } from './nx-cloud/generators/connect-to-nx-cloud/connect-to-nx-cloud';
export type { NxCloudOnBoardingStatus } from './nx-cloud/models/onboarding-status';
export {
  createNxCloudOnboardingURLForWelcomeApp,
  getNxCloudAppOnBoardingUrl,
} from './nx-cloud/utilities/onboarding';
export { createNxCloudOnboardingURL } from './nx-cloud/utilities/url-shorten';
export {
  createPackageJson,
  findProjectsNpmDependencies,
} from './plugins/js/package-json/create-package-json';
export { getWorkspacePackagesFromGraph } from './plugins/js/utils/get-workspace-packages-from-graph';
// NOTE: distinct from @nx/devkit's public FileChange (generators/tree.ts), which
// describes a pending Tree write ({ path, type: 'CREATE' | 'DELETE' | 'UPDATE',
// content }). This one describes a per-file diff ({ file, getChanges }). The two
// barrels are routinely imported side by side, so an editor auto-import can
// silently pick the wrong — but structurally plausible — FileChange.
export type { Change, FileChange } from './project-graph/file-utils';
export {
  DeletedFileChange,
  LockFileChange,
  TEN_MEGABYTES,
  WholeFileChange,
  calculateFileChanges,
  defaultFileRead,
  isDeletedFileChange,
  isLockFileChange,
  isWholeFileChange,
  readPackageJson,
} from './project-graph/file-utils';
export type { FileMapCache } from './project-graph/nx-deps-cache';
export {
  readFileMapCache,
  readSourceMapsCache,
} from './project-graph/nx-deps-cache';
export { findClosestMatches } from './utils/string-similarity';
export { isNpmProject } from './project-graph/operators';
export {
  buildProjectGraphAndSourceMapsWithoutDaemon,
  createProjectGraphAndSourceMapsAsync,
  handleProjectGraphError,
  readCachedProjectConfiguration,
} from './project-graph/project-graph';
export { preventRecursionInGraphConstruction } from './project-graph/prevent-recursion';
export type { BatchResults } from './tasks-runner/batch/batch-messages';
export type { CachedResult, TaskWithCachedResult } from './tasks-runner/cache';
export { Cache } from './tasks-runner/cache';
export { RemoteCacheV2 } from './tasks-runner/default-tasks-runner';
export type { LifeCycle, TaskMetadata } from './tasks-runner/life-cycle';
export { CompositeLifeCycle } from './tasks-runner/life-cycle';
export { createRunManyDynamicOutputRenderer } from './tasks-runner/life-cycles/dynamic-run-many-terminal-output-life-cycle';
export type { TaskStatus, TasksRunner } from './tasks-runner/tasks-runner';
export type { NormalizedTargetDependencyConfig } from './tasks-runner/utils';
export {
  calculateReverseDeps,
  createTaskId,
  expandDependencyConfigSyntaxSugar,
  expandInitiatingTasksThroughNoop,
  expandWildcardTargetConfiguration,
  getCliPath,
  // TODO(v25): remove custom hasher support (NXC-5052).
  getCustomHasher,
  getDependencyConfigs,
  getExecutorForTask,
  getExecutorNameForTask,
  getOutputs,
  getPrintableCommandArgsForTask,
  getSerializedArgsForTask,
  getTargetConfigurationForTask,
  getUnparsedOverrideArgs,
  isCacheableTask,
  normalizeDependencyConfigDefinition,
  normalizeDependencyConfigProjects,
  normalizeTargetDependencyWithStringProjects,
  readProjectAndTargetFromTargetString,
  removeTasksFromTaskGraph,
  shouldStreamOutput,
  transformLegacyOutputs,
  unparse,
  validateOutputs,
} from './tasks-runner/utils';
export { getLastValueFromAsyncIterableIterator } from './utils/async-iterator';
export { runNxSync } from './utils/child-process';
export { codeFrameColumns } from './utils/code-frames';
export {
  createDirectory,
  directoryExists,
  fileExists,
  isRelativePath,
  readFileIfExisting,
} from './utils/fileutils';
export { getNxCloudUrl, isNxCloudUsed } from './utils/nx-cloud-utils';
export { openUserLock } from './utils/user-lock';
export { readNxMigrateConfig } from './utils/package-json';
export {
  dropEmptyPeerDependencySections,
  movePeerDependencyToDependencies,
  relocatePrunedLocalPathSpec,
  resolveWorkspaceModuleDependency,
  warnUnshippableLocalPathSpec,
} from './plugins/js/lock-file/pruned-output';
export { findInstalledPlugins } from './utils/plugins/installed-plugins';
export {
  findAllProjectNodeDependencies,
  getProjectSourceRoot,
} from './utils/project-graph-utils';
export { nxVersion } from './utils/versions';
export { setWorkspaceRoot, workspaceRootInner } from './utils/workspace-root';
export { resolveStartupHost } from './tasks-runner/readiness/startup-host';

export * from './devkit-internals/catalog';
export * from './devkit-internals/child-process';
export * from './devkit-internals/create-nodes';
export * from './devkit-internals/environment';
export * from './devkit-internals/file-map';
export * from './devkit-internals/git';
export * from './devkit-internals/globs';
export * from './devkit-internals/hash';
export * from './devkit-internals/installed-packages';
export * from './devkit-internals/json';
export * from './devkit-internals/lock-file';
export * from './devkit-internals/lock-file-name';
export * from './devkit-internals/logger';
export * from './devkit-internals/nx-json';
export * from './devkit-internals/package-json';
export * from './devkit-internals/package-manager';
export * from './devkit-internals/plugin-cache';
export * from './devkit-internals/project-configuration';
export * from './devkit-internals/project-matching';
export * from './devkit-internals/project-roots';
export * from './devkit-internals/run-commands';
export * from './devkit-internals/shebang';
export * from './devkit-internals/sync';
export * from './devkit-internals/target-project-locator';
export * from './devkit-internals/task-env';
export * from './devkit-internals/tree';
export * from './devkit-internals/typescript';
export * from './devkit-internals/workspace-context';
