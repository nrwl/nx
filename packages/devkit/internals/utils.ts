export {
  signalToCode,
  resolveImplementation,
  resolveSchema,
  ImplementationResolutionError,
  SchemaResolutionError,
  resolvePrompt,
  PromptResolutionError,
  createCliOptions,
  createOverrides,
  isAiAgent,
  readShebangHeaders,
  type CLIErrorMessageConfig,
  type CLINoteMessageConfig,
  type CLISuccessMessageConfig,
  type CLIWarnMessageConfig,
  FileLock,
  IS_WASM,
  type JsonInput,
  NX_PREFIX,
  type PackageJson,
  type PackageJsonDependencySection,
  SyncError,
  type SyncGeneratorResult,
  codeFrameColumns,
  combineGlobPatterns,
  computeJsonLineNumbers,
  createDirectory,
  directoryExists,
  fileExists,
  findClosestMatches,
  handleErrors,
  handleImport,
  hashFile,
  hashObject,
  isCI,
  isRelativePath,
  matchGlobPaths,
  nxVersion,
  openUserLock,
  orange,
  quoteShellArg,
  readFileIfExisting,
  readModulePackageJson,
  readNxMigrateConfig,
} from 'nx/src/devkit-internals/utils';
export {
  getDeclaredPackageVersion,
  getInstalledPackageVersion,
  getInstalledPackageVersionFromGraph,
  getInstalledPackageVersionFromTree,
} from '../src/utils/installed-version';
export {
  assertSupportedInstalledPackageVersion,
  assertSupportedPackageVersion,
  getNpmAliasRange,
  getResolvedPackageVersion,
  getSatisfyingInstalledPackageVersion,
} from '../src/utils/version-floor';
export {
  createAsyncIterable,
  combineAsyncIterables,
  mapAsyncIterable,
} from '../src/utils/async-iterable';
export {
  assertUniqueConfigTargetNames,
  createConfigFileTargetResolver,
  type ConfigFileEntry,
  type ConfigFileNamePatterns,
  type ConfigFileTargetNames,
  type ConfigFileTargets,
} from '../src/utils/config-files';
export {
  ensureClassicTypescript,
  ensureTypescript,
} from '../src/utils/ensure-typescript';
export * as tsquery from '../src/utils/tsquery';
export { eachValueFrom } from '../src/utils/rxjs-for-await';
export { checkAndCleanWithSemver } from '../src/utils/semver';
export {
  camelize,
  capitalize,
  classify,
  dasherize,
} from '../src/utils/string-utils';
