// Public API of @nx/devkit. See ../devkit-exports.ts before adding to it.
export { StaleProjectGraphCacheError } from '../project-graph/error-types';

/**
 * @category Project Graph
 */
export type {
  FileData,
  FileMap,
  ProjectFileMap,
  ProjectGraph,
  ProjectGraphDependency,
  ProjectGraphExternalNode,
  ProjectGraphProjectNode,
} from '../config/project-graph';

export type { GraphJson } from '../command-line/graph/graph';

/**
 * @category Utils
 */
export { reverse } from '../project-graph/operators';

/**
 * @category Utils
 */
export {
  createProjectGraphAsync,
  readCachedProjectGraph,
  readProjectsConfigurationFromProjectGraph,
} from '../project-graph/project-graph';

/**
 * @category Utils
 */
export { createProjectFileMapUsingProjectGraph } from '../project-graph/file-map-utils';

export { isDaemonEnabled } from '../daemon/client';
