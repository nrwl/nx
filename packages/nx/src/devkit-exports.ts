/**
 * Note to developers: STOP! These exports end up as the public API of @nx/devkit.
 * Try hard to not add to this API to reduce the surface area we need to maintain.
 */

/**
 * @category Workspace
 */
export type {
  Workspace,
  WorkspaceJsonConfiguration,
} from './config/workspace-json-project-json';

/**
 * @category Workspace
 */
export type {
  AsyncIteratorExecutor,
  CustomHasher,
  Executor,
  ExecutorContext,
  ExecutorsJson,
  Generator,
  GeneratorCallback,
  GeneratorsJson,
  HasherContext,
  Migration,
  MigrationReturnObject,
  MigrationsJson,
  PromiseExecutor,
  TaskGraphExecutor,
} from './config/misc-interfaces';

export { workspaceLayout } from './config/configuration';

export type {
  NxPlugin,
  NxPluginV2,
  Optional,
  PostTasksExecution,
  PostTasksExecutionContext,
  PreTasksExecution,
  PreTasksExecutionContext,
} from './project-graph/plugins/public-api';

/**
 * @category Tasks
 */
export type { Task, TaskGraph, TaskGraphEdge } from './config/task-graph';

/**
 * @category Tasks
 */
export type { TaskResult, TaskResults } from './tasks-runner/life-cycle';

/**
 * @category Package Manager
 */
export { acknowledgeBuildScripts } from './utils/acknowledge-build-scripts';

/**
 * @category Commands
 */
export type { Target } from './command-line/run/run';
/**
 * @category Commands
 */
export { runExecutor } from './command-line/run/run';

/**
 * @category Generators
 */
export { glob, globAsync } from './generators/utils/glob';

/**
 * @category Utils
 */
export { stripIndents } from './utils/strip-indents';

/**
 * @category Utils
 */
export { getOutputsForTargetAndConfiguration } from './tasks-runner/utils';

/**
 * @category Utils
 */
export {
  defaultTasksRunner,
  DefaultTasksRunnerOptions,
  RemoteCache,
} from './tasks-runner/default-tasks-runner';
export { Hash, Hasher, TaskHasher } from './hasher/task-hasher';

/**
 * @category Utils
 */
export {
  getReadyUrl,
  emitReadySignal,
} from './tasks-runner/readiness/ready-signal';

export * from './devkit-exports/create-dependencies';
export * from './devkit-exports/create-metadata';
export * from './devkit-exports/create-nodes';
export * from './devkit-exports/hash';
export * from './devkit-exports/json';
export * from './devkit-exports/logger';
export * from './devkit-exports/nx-json';
export * from './devkit-exports/package-manager';
export * from './devkit-exports/path';
export * from './devkit-exports/project-configuration';
export * from './devkit-exports/project-graph';
export * from './devkit-exports/tree';
