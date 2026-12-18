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

export type { Optional } from './project-graph/plugins/public-api';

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
 * @category Generators
 */
export {
  addProjectConfiguration,
  getProjects,
  readNxJson,
  readProjectConfiguration,
  removeProjectConfiguration,
  updateNxJson,
  updateProjectConfiguration,
} from './generators/utils/project-configuration';

/**
 * @category Utils
 */
export {
  createProjectGraphAsync,
  readCachedProjectGraph,
  readProjectsConfigurationFromProjectGraph,
} from './project-graph/project-graph';

/**
 * @category Utils
 */
export { createProjectFileMapUsingProjectGraph } from './project-graph/file-map-utils';

export { isDaemonEnabled } from './daemon/client';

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

export * from './devkit-exports/common';
export * from './devkit-exports/create-dependencies';
export * from './devkit-exports/create-nodes';
