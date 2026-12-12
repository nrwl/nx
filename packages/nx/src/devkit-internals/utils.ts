// nx internals for @nx/devkit. See ../devkit-internals.ts for the version rules.
export { createTempNpmDirectory } from '../utils/package-manager';

export { splitTarget } from '../utils/split-target';

export { stripIndent } from '../utils/logger';

export {
  readModulePackageJson,
  installPackageToTmp,
  installPackageToTmpAsync,
} from '../utils/package-json';

export { splitByColons } from '../utils/split-target';

export { hashObject } from '../hasher/file-hasher';

export { isCI } from '../utils/is-ci';

export { createCliOptions } from '../utils/create-cli-options';

export { createOverrides } from '../utils/command-line-utils';

export { readYamlFile } from '../utils/fileutils';

export { globalSpinner } from '../utils/spinner';

export { signalToCode } from '../utils/exit-codes';

export { handleErrors } from '../utils/handle-errors';

export { computeJsonLineNumbers } from '../utils/json';

export { handleImport } from '../utils/handle-import';

export {
  resolveImplementation,
  resolveSchema,
  ImplementationResolutionError,
  SchemaResolutionError,
} from '../config/schema-utils';

export {
  resolvePrompt,
  PromptResolutionError,
} from '../command-line/migrate/prompt-files';

export { hashFile } from '../hasher/file-hasher';

export type { JsonInput } from '../native';

export {
  FileLock,
  IS_WASM,
  isAiAgent,
  matchGlobPaths,
  readShebangHeaders,
} from '../native';

export { findClosestMatches } from '../utils/string-similarity';

export { codeFrameColumns } from '../utils/code-frames';

export {
  createDirectory,
  directoryExists,
  fileExists,
  isRelativePath,
  readFileIfExisting,
} from '../utils/fileutils';

export { combineGlobPatterns, isGlobPattern } from '../utils/globs';

export { NX_PREFIX } from '../utils/logger';

export type {
  CLIErrorMessageConfig,
  CLINoteMessageConfig,
  CLISuccessMessageConfig,
  CLIWarnMessageConfig,
} from '../utils/output';

export { orange } from '../utils/output';

export { openUserLock } from '../utils/user-lock';

export type {
  PackageJson,
  PackageJsonDependencySection,
} from '../utils/package-json';

export { readNxMigrateConfig } from '../utils/package-json';

export { quoteShellArg } from '../utils/shell-quoting';

export type { SyncGeneratorResult } from '../utils/sync-generators';

export { SyncError } from '../utils/sync-generators';

export { nxVersion } from '../utils/versions';
