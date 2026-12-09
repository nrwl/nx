// Public API of @nx/devkit. See ../devkit-exports.ts before adding to it.
/**
 * @category Workspace
 */
export type {
  AsyncIteratorExecutor,
  CustomHasher,
  Executor,
  ExecutorContext,
  ExecutorsJson,
  HasherContext,
  PromiseExecutor,
  TaskGraphExecutor,
} from '../config/misc-interfaces';

/**
 * @category Tasks
 */
export type { Task, TaskGraph, TaskGraphEdge } from '../config/task-graph';

/**
 * @category Tasks
 */
export type { TaskResult, TaskResults } from '../tasks-runner/life-cycle';

/**
 * @category Commands
 */
export type { Target } from '../command-line/run/run';

/**
 * @category Commands
 */
export { runExecutor } from '../command-line/run/run';

/**
 * @category Utils
 */
export { getOutputsForTargetAndConfiguration } from '../tasks-runner/utils';

/**
 * @category Utils
 */
export {
  defaultTasksRunner,
  DefaultTasksRunnerOptions,
  RemoteCache,
} from '../tasks-runner/default-tasks-runner';

export { Hash, Hasher, TaskHasher } from '../hasher/task-hasher';

/**
 * @category Utils
 */
export {
  getReadyUrl,
  emitReadySignal,
} from '../tasks-runner/readiness/ready-signal';
