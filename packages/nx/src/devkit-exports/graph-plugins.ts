// Public API of @nx/devkit. See ../devkit-exports.ts before adding to it.
export type * from '../project-graph/plugins/public-api';

export {
  AggregateCreateNodesError,
  StaleProjectGraphCacheError,
} from '../project-graph/error-types';

export { createNodesFromFiles } from '../project-graph/plugins';

/**
 * @category Project Graph
 */
export { DependencyType } from '../config/project-graph';

/**
 * @category Project Graph
 */
export {
  DynamicDependency,
  ImplicitDependency,
  RawProjectGraphDependency,
  StaticDependency,
  validateDependency,
} from '../project-graph/project-graph-builder';
