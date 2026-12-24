// Public API of @nx/devkit. See ../devkit-exports.ts before adding to it.
export type {
  CreateDependenciesContext,
  CreateDependencies,
} from '../project-graph/plugins/public-api';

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
