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
export type { Optional } from './project-graph/plugins/public-api';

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

export * from './devkit-exports/common';
export * from './devkit-exports/create-dependencies';
export * from './devkit-exports/create-nodes';
export * from './devkit-exports/executors';
export * from './devkit-exports/generators';
