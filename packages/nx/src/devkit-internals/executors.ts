// nx internals for @nx/devkit. See ../devkit-internals.ts for the version rules.
export {
  getExecutorInformation,
  parseExecutor,
} from '../command-line/run/executor-utils';

export {
  combineOptionsForExecutor,
  validateOptsAgainstSchema,
} from '../utils/params';

export { interpolate } from '../tasks-runner/utils';

export {
  getEnvFilesForTask,
  getGraphTimeDotEnvForTask,
} from '../tasks-runner/task-env';

export { getEnvPathsForTask } from '../tasks-runner/task-env-paths';

export {
  hashDaemonClientEnv,
  getDaemonClientEnvGeneration,
  getAppliedDaemonClientEnv,
  applyDaemonEnvFromClient,
} from '../daemon/client/daemon-environment';

export {
  checkFilesAreInputs,
  checkFilesAreOutputs,
} from '../hasher/check-task-files';

// Exposed for first-party plugins in this repo (imported via @nx/devkit/internal).
export { default as runCommandsExecutor } from '../executors/run-commands/run-commands.impl';

// NOTE: distinct from @nx/devkit's TaskResult (tasks-runner/life-cycle) —
// this is the batch-executor result shape.
export type { TaskResult } from '../config/misc-interfaces';

export { BatchFunctionRunner } from '../command-line/watch/watch';

export type { BatchExecutorTaskResult } from '../config/misc-interfaces';

export type { InputDefinition } from '../config/workspace-json-project-json';

export type { RunCommandsOptions } from '../executors/run-commands/run-commands.impl';

export {
  LARGE_BUFFER,
  interpolateArgsIntoCommand,
  normalizeArgs as normalizeRunCommandsArgs,
} from '../executors/run-commands/run-commands.impl';

export {
  filterUsingGlobPatterns,
  getTargetInputs,
} from '../hasher/task-hasher';

export { killProcessTreeGraceful } from '../native';

export { killChildOnHostExit } from '../utils/kill-child-on-host-exit';

export type { BatchResults } from '../tasks-runner/batch/batch-messages';

export type { CachedResult, TaskWithCachedResult } from '../tasks-runner/cache';

export { Cache } from '../tasks-runner/cache';

export { RemoteCacheV2 } from '../tasks-runner/default-tasks-runner';

export type { LifeCycle, TaskMetadata } from '../tasks-runner/life-cycle';

export { CompositeLifeCycle } from '../tasks-runner/life-cycle';

export { createRunManyDynamicOutputRenderer } from '../tasks-runner/life-cycles/dynamic-run-many-terminal-output-life-cycle';

export type { TaskStatus, TasksRunner } from '../tasks-runner/tasks-runner';

export type { NormalizedTargetDependencyConfig } from '../tasks-runner/utils';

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
} from '../tasks-runner/utils';

export { getLastValueFromAsyncIterableIterator } from '../utils/async-iterator';

export { runNxSync } from '../utils/child-process';

export { safeExecFileSync, safeSpawn } from '../utils/safe-spawn';

export { resolveStartupHost } from '../tasks-runner/readiness/startup-host';
