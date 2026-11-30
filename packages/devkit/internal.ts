export {
  signalToCode,
  createProjectRootMappingsFromProjectConfigurations,
  PluginCache,
  safeWriteFileCache,
  emitPluginWorkerLog,
  resolveImplementation,
  resolveInstalledPackage,
  resolveSchema,
  ImplementationResolutionError,
  SchemaResolutionError,
  resolvePrompt,
  PromptResolutionError,
  acknowledgeBuildScripts,
  acknowledgeDeclaredBuildScripts,
  createCliOptions,
  createOverrides,
  isAiAgent,
  readShebangHeaders,
  transformProjectGraphForProjectMatching,
  unmatchedProjectPatterns,
  // getCatalogManager takes the barrel route here because this file *is*
  // @nx/devkit/internal — first-party consumers only, released in lockstep. Its
  // class-1 siblings in packages/devkit/src/utils/ (semver.ts, package-json.ts)
  // ship to external plugins under the +/- 1 tolerance, so they must keep
  // importing nx/src/utils/catalog directly. See packages/devkit/CLAUDE.md.
  getCatalogManager,
  getDaemonClientEnvGeneration,
  getAppliedDaemonClientEnv,
  applyDaemonEnvFromClient,
  getGraphTimeDotEnvForTask,
  hashDaemonClientEnv,
  readLockFileSnapshot,
  resolveStartupHost,
  validateOptsAgainstSchema,
} from 'nx/src/devkit-internals';

// Formatter detection and setup. `@nx/js` needs these to write and detect a
// workspace's formatter config, and it depends on `@nx/devkit` rather than on
// `nx`, so this is its declared route to them. Against an older nx they arrive
// as `undefined` rather than as a load error; `@nx/js` turns that into one
// descriptive error up front (`assertNxSupportsFormatters`) instead of carrying
// a fallback per call site.
export {
  detectFormatterInTree,
  prettierConfigFiles,
  oxfmtConfigFiles,
} from 'nx/src/devkit-internals';
export type { FormatterType } from 'nx/src/devkit-internals';

// Generators
export {
  addReadyWhenSignalToTargets,
  readApplicableTargetDefaults,
} from './src/generators/add-ready-when-signal';
export {
  determineArtifactNameAndDirectoryOptions,
  getRelativeCwd,
  type FileExtensionType,
} from './src/generators/artifact-name-and-directory-utils';
export {
  getE2EWebServerInfo,
  type E2EWebServerDetails,
} from './src/generators/e2e-web-server-info-utils';
export { forEachExecutorOptions } from './src/generators/executor-options-utils';
export { AggregatedLog } from './src/generators/plugin-migrations/aggregate-log-util';
export { finalizeBatchConversion } from './src/generators/plugin-migrations/batch-conversion-finalize';
export {
  openBatchConversionSession,
  type BatchConversionSession,
} from './src/generators/plugin-migrations/batch-conversion-session';
export {
  migrateProjectExecutorsToPlugin,
  migrateProjectExecutorsToPluginV1,
  NoTargetsToMigrateError,
  type InferredTargetConfiguration,
} from './src/generators/plugin-migrations/executor-to-plugin-migrator';
export {
  processTargetOutputs,
  deleteMatchingProperties,
  toProjectRelativePath,
} from './src/generators/plugin-migrations/plugin-migration-utils';
export {
  determineProjectNameAndRootOptions,
  ensureRootProjectName,
  resolveImportPath,
  type ProjectNameAndRootOptions,
} from './src/generators/project-name-and-root-utils';
export { isInteractive } from './src/generators/prompt';
export {
  addBuildTargetDefaults,
  addE2eCiTargetDefaults,
  findTargetDefault,
  readTargetDefaultsForTarget,
  updateTargetDefault,
  upsertTargetDefault,
} from './src/generators/target-defaults-utils';

// Utils
export { addPlugin } from './src/utils/add-plugin';
export {
  getDeclaredPackageVersion,
  getInstalledPackageVersion,
  getInstalledPackageVersionFromGraph,
  getInstalledPackageVersionFromTree,
} from './src/utils/installed-version';
export {
  assertSupportedInstalledPackageVersion,
  assertSupportedPackageVersion,
  getNpmAliasRange,
  getResolvedPackageVersion,
  getSatisfyingInstalledPackageVersion,
} from './src/utils/version-floor';
export {
  createAsyncIterable,
  combineAsyncIterables,
  mapAsyncIterable,
} from './src/utils/async-iterable';
export {
  calculateHashForCreateNodes,
  calculateHashesForCreateNodes,
} from './src/utils/calculate-hash-for-create-nodes';
export { loadConfigFile, clearRequireCache } from './src/utils/config-utils';
export {
  assertUniqueConfigTargetNames,
  createConfigFileTargetResolver,
  type ConfigFileEntry,
  type ConfigFileNamePatterns,
  type ConfigFileTargetNames,
  type ConfigFileTargets,
} from './src/utils/config-files';
export {
  isRequireEsmRaceError,
  retryOnRequireEsmRace,
} from './src/utils/require-esm-race';
export { findPluginForConfigFile } from './src/utils/find-plugin-for-config-file';
export { getNamedInputs } from './src/utils/get-named-inputs';
export {
  matchNxDirective,
  NX_DIRECTIVE_NAMES,
  parseNxDirectives,
  readNxDirectiveHeader,
  type NxDirectiveHeaderLine,
} from './src/utils/nx-directives';
export {
  getForwardedArgs,
  getListeningUrl,
  getReadyCheckReadyWhen,
  getServerAddress,
  parseCacArgs,
  parseCommanderArgs,
  runReadyCheck,
  type ServerAddress,
} from './src/utils/readiness';
export {
  applyTestFileDirectives,
  appliesTestFileDirective,
  recordedTestFile,
  type TestFileDirective,
} from './src/utils/test-file-directives';
export { dependsOnProjects } from './src/utils/test-file-depends-on';
export {
  ensureClassicTypescript,
  ensureTypescript,
} from './src/utils/ensure-typescript';
export * as tsquery from './src/utils/tsquery';
export { hasIgnoreServerInputsDirective } from './src/utils/ignore-server-inputs-directive';
export { logShowProjectCommand } from './src/utils/log-show-project-command';
export { eachValueFrom } from './src/utils/rxjs-for-await';
export { checkAndCleanWithSemver } from './src/utils/semver';
export {
  camelize,
  capitalize,
  classify,
  dasherize,
} from './src/utils/string-utils';

// Re-exported for first-party plugins in this repo.
export {
  runCommandsExecutor,
  // NOTE: distinct from @nx/devkit's TaskResult (tasks-runner/life-cycle) —
  // this is the batch-executor result shape.
  type TaskResult,
  type Agent,
  type BatchExecutorTaskResult,
  BatchFunctionRunner,
  type BatchResults,
  type CLIErrorMessageConfig,
  type CLINoteMessageConfig,
  type CLISuccessMessageConfig,
  type CLIWarnMessageConfig,
  Cache,
  type CachedResult,
  type Change,
  type ChangedFile,
  CompositeLifeCycle,
  DeletedFileChange,
  confirmationPrompt,
  // NOTE: distinct from @nx/devkit's public FileChange (generators/tree.ts),
  // which describes a pending Tree write. This one is a per-file diff
  // ({ file, getChanges }), and the two barrels are routinely imported side by
  // side — an editor auto-import can silently pick the wrong one.
  type FileChange,
  type FileDataDependency,
  FileLock,
  type FileMapCache,
  type FinalConfigForProject,
  FsTree,
  type GeneratorInformation,
  IS_WASM,
  type InputDefinition,
  type JsonInput,
  LARGE_BUFFER,
  type LifeCycle,
  LockFileChange,
  NX_PREFIX,
  type NormalizedTargetDependencyConfig,
  type NxCloudOnBoardingStatus,
  type NxReleaseVersionConfiguration,
  type PackageJson,
  type PackageJsonDependencySection,
  type PackageManagerCommands,
  type ProjectMetadata,
  type ProjectRootMappings,
  RemoteCacheV2,
  type RunCommandsOptions,
  SyncError,
  type SyncGeneratorResult,
  TEN_MEGABYTES,
  TargetProjectLocator,
  type TaskMetadata,
  type TaskStatus,
  type TaskWithCachedResult,
  type TasksRunner,
  type UnregisterCallback,
  WholeFileChange,
  addSyntheticLeadingComment,
  buildPackageJsonPatterns,
  buildPackageJsonWorkspacesMatcher,
  buildProjectGraphAndSourceMapsWithoutDaemon,
  calculateFileChanges,
  calculateReverseDeps,
  checkCircularPath,
  circularPathHasPair,
  codeFrameColumns,
  combineGlobPatterns,
  computeJsonLineNumbers,
  connectToNxCloud,
  createDirectory,
  createFileMapUsingProjectGraph,
  createLockFile,
  createNxCloudOnboardingURL,
  createNxCloudOnboardingURLForWelcomeApp,
  createPackageJson,
  createProjectGraphAndSourceMapsAsync,
  createProjectRootMappings,
  createRunManyDynamicOutputRenderer,
  createTargetDefaultsResults,
  createTaskId,
  createTsModuleResolver,
  daemonClient,
  deduceDefaultBase,
  defaultFileRead,
  deriveGroupNameFromTarget,
  directoryExists,
  dropEmptyPeerDependencySections,
  expandDependencyConfigSyntaxSugar,
  expandIgnoredCircularDependencies,
  expandInitiatingTasksThroughNoop,
  expandWildcardTargetConfiguration,
  fileDataDepTarget,
  fileDataDepType,
  fileExists,
  filterUsingGlobPatterns,
  findAllProjectNodeDependencies,
  findFilesInCircularPath,
  findFilesWithDynamicImports,
  findInstalledPlugins,
  findMatchingConfigFiles,
  findClosestMatches,
  findMatchingProjects,
  findMatchingTargetNames,
  findProjectForPath,
  findProjectsNpmDependencies,
  flushChanges,
  forceRegisterEsmLoader,
  generatePrunedDeployOutput,
  getCliPath,
  getCustomHasher,
  getDependencyConfigs,
  getEnvFilesForTask,
  getEnvPathsForTask,
  getExecutorForTask,
  getExecutorInformation,
  getExecutorNameForTask,
  getFilesInDirectoryUsingContext,
  getGeneratorInformation,
  getGlobPatternsFromPackageManagerWorkspaces,
  getLastValueFromAsyncIterableIterator,
  getLatestCommitSha,
  getLockFileName,
  getNxCloudAppOnBoardingUrl,
  getNxCloudUrl,
  getNxRequirePaths,
  getOutputs,
  getPrintableCommandArgsForTask,
  getProjectSourceRoot,
  getRelativeProjectJsonSchemaPath,
  getSerializedArgsForTask,
  getSyntaxErrors,
  getTargetConfigurationForTask,
  getTargetInputs,
  getPath,
  getTypescriptAst,
  getTypescriptBackend,
  getUnparsedOverrideArgs,
  getVcsRemoteInfo,
  getWorkspacePackagesFromGraph,
  globWithWorkspaceContext,
  handleErrors,
  handleImport,
  handleProjectGraphError,
  hashFile,
  hashObject,
  hashWithWorkspaceContext,
  hasParseErrors,
  interpolate,
  isBuiltinModuleImport,
  isCI,
  isCacheableTask,
  isDeletedFileChange,
  isLockFileChange,
  isNpmProject,
  isNxCloudUsed,
  isProjectGraphExternalNode,
  isProjectGraphProjectNode,
  isRelativePath,
  isWholeFileChange,
  killChildOnHostExit,
  killProcessTreeGraceful,
  loadTsFile,
  matchGlobPaths,
  matchPluginFiles,
  mergeTargetConfigurations,
  movePeerDependencyToDependencies,
  multiselectPrompt,
  normalizeDependencyConfigDefinition,
  normalizeDependencyConfigProjects,
  normalizeTargetDependencyWithStringProjects,
  nxVersion,
  openUserLock,
  orange,
  parseExecutor,
  parseTsConfigContent,
  parseVersionFromPackageManagerField,
  pathExists,
  preventRecursionInGraphConstruction,
  printList,
  printNode,
  printNodeUpdate,
  quoteShellArg,
  readCachedProjectConfiguration,
  readFileIfExisting,
  readFileMapCache,
  readModulePackageJson,
  readNxJsonFromDisk,
  readNxMigrateConfig,
  readPackageJson,
  readProjectAndTargetFromTargetString,
  readTsConfig,
  readTsConfigWithoutFiles,
  registerTsConfigPaths,
  registerTsProject,
  relocatePrunedLocalPathSpec,
  removeTasksFromTaskGraph,
  requireClassicTypescript,
  requireWithTsconfigFallback,
  resetWorkspaceContext,
  resolveCommandSyntacticSugar,
  resolveNxTokensInOptions,
  resolveWorkspaceModuleDependency,
  runNxSync,
  safeExecFileSync,
  safeSpawn,
  selectPrompt,
  setWorkspaceRoot,
  setupAiAgentsGenerator,
  setupWorkspaceContext,
  shouldStreamOutput,
  toNewFormat,
  toOldFormat,
  transformLegacyOutputs,
  tsEnums,
  textPrompt,
  unparse,
  hasTextBunLockfile,
  validateOutputs,
  warnUnshippableLocalPathSpec,
  unhandledTypescriptBackend,
  withSourceFileChecker,
  withTypescriptApi,
  workspaceDataDirectory,
  workspaceRootInner,
} from 'nx/src/devkit-internals';
export type {
  ApiTypes,
  ApiTypescriptBackend,
  BindingElement,
  Bundle,
  CallExpression,
  ClassDeclaration,
  ClassicTypescript,
  CompilerOptions,
  CustomTransformerFactory,
  CustomTransformers,
  Diagnostic,
  ElementAccessExpression,
  ExportAssignment,
  Expression,
  ExpressionStatement,
  ExtendedConfigCacheEntry,
  FunctionDeclaration,
  Identifier,
  IfClassicTypescript,
  ImportDeclaration,
  LanguageVariant,
  MapLike,
  Node,
  NodeArray,
  NumericLiteral,
  ObjectBindingPattern,
  ObjectLiteralExpression,
  ParseConfigHost,
  ParsedCommandLine,
  Program,
  PropertyAssignment,
  PropertySignature,
  ScriptKind,
  SourceFile,
  SourceFileChecker,
  SourceFileSymbol,
  SpreadElement,
  StringLiteral,
  SymbolFlags,
  SyntaxKind,
  TransformerFactory,
  TsConfigHost,
  TypescriptAst,
  VariableDeclaration,
  VariableStatement,
} from 'nx/src/devkit-internals';

// Release runtime values (releasePublish, releaseVersion, VersionActions) are
// intentionally NOT re-exported here: this barrel is imported by plugin graph
// hooks, and value-re-exporting `nx/release` would add ~73 modules to the
// closure they eagerly load. It is a startup-cost constraint, not a require
// cycle — nothing under packages/nx/src imports either devkit barrel back.
// Consumers import those from the public `nx/release` entry point directly.
// Only erased types are re-exported — `AfterAllProjectsVersioned` below, and
// `FinalConfigForProject` via nx/src/devkit-internals.
export type { AfterAllProjectsVersioned } from 'nx/release';
export { migrateRemovedExecutors } from './src/generators/plugin-migrations/remove-executors';
export {
  assertAcceptedOptions,
  assertOutputOptionsKept,
  convertWithUninferredTargetsRewritten,
  isPlainPath,
  optionsFor,
  readResolvedTarget,
  type TargetOptions,
  type UninferredTargetRewrite,
} from './src/generators/plugin-migrations/rewrite-uninferred-targets';
export {
  mappedConfigFileName,
  toMappedConfigPath,
  type MappableConfigOption,
} from './src/generators/plugin-migrations/mapped-config-files';
