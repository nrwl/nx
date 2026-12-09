// Formatter detection and setup. `@nx/js` depends on `@nx/devkit` rather than
// on `nx`, so this is its declared route to them. Against an older nx they
// arrive as `undefined`; `@nx/js` turns that into one descriptive error up front
// (`assertNxSupportsFormatters`).
export {
  detectFormatterInTree,
  prettierConfigFiles,
  oxfmtConfigFiles,
  type Agent,
  confirmationPrompt,
  FsTree,
  type GeneratorInformation,
  connectToNxCloud,
  flushChanges,
  getGeneratorInformation,
  getRelativeProjectJsonSchemaPath,
  multiselectPrompt,
  selectPrompt,
  setupAiAgentsGenerator,
  toNewFormat,
  toOldFormat,
  textPrompt,
} from 'nx/src/devkit-internals/generators';
export type { FormatterType } from 'nx/src/devkit-internals/generators';
export {
  addReadyWhenSignalToTargets,
  readApplicableTargetDefaults,
} from '../src/generators/add-ready-when-signal';
export {
  determineArtifactNameAndDirectoryOptions,
  getRelativeCwd,
  type FileExtensionType,
} from '../src/generators/artifact-name-and-directory-utils';
export {
  getE2EWebServerInfo,
  type E2EWebServerDetails,
} from '../src/generators/e2e-web-server-info-utils';
export { forEachExecutorOptions } from '../src/generators/executor-options-utils';
export { AggregatedLog } from '../src/generators/plugin-migrations/aggregate-log-util';
export { finalizeBatchConversion } from '../src/generators/plugin-migrations/batch-conversion-finalize';
export {
  openBatchConversionSession,
  type BatchConversionSession,
} from '../src/generators/plugin-migrations/batch-conversion-session';
export {
  migrateProjectExecutorsToPlugin,
  migrateProjectExecutorsToPluginV1,
  NoTargetsToMigrateError,
  type InferredTargetConfiguration,
} from '../src/generators/plugin-migrations/executor-to-plugin-migrator';
export {
  processTargetOutputs,
  deleteMatchingProperties,
  toProjectRelativePath,
} from '../src/generators/plugin-migrations/plugin-migration-utils';
export {
  determineProjectNameAndRootOptions,
  ensureRootProjectName,
  resolveImportPath,
  type ProjectNameAndRootOptions,
} from '../src/generators/project-name-and-root-utils';
export { isInteractive } from '../src/generators/prompt';
export {
  addBuildTargetDefaults,
  addE2eCiTargetDefaults,
  findTargetDefault,
  readTargetDefaultsForTarget,
  updateTargetDefault,
  upsertTargetDefault,
} from '../src/generators/target-defaults-utils';
export { addPlugin } from '../src/utils/add-plugin';
export { logShowProjectCommand } from '../src/utils/log-show-project-command';
export { migrateRemovedExecutors } from '../src/generators/plugin-migrations/remove-executors';
export {
  assertAcceptedOptions,
  assertOutputOptionsKept,
  convertWithUninferredTargetsRewritten,
  isPlainPath,
  optionsFor,
  readResolvedTarget,
  type TargetOptions,
  type UninferredTargetRewrite,
} from '../src/generators/plugin-migrations/rewrite-uninferred-targets';
export {
  mappedConfigFileName,
  toMappedConfigPath,
  type MappableConfigOption,
} from '../src/generators/plugin-migrations/mapped-config-files';
