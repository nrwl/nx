// Public API of @nx/devkit. See ../devkit-exports.ts before adding to it.
export type {
  CreateNodesContext,
  CreateNodesContextV2,
  CreateNodesResultArray,
  CreateNodesResultV2,
  CreateNodesFunction,
  CreateNodesFunctionV2,
  CreateNodesResult,
  CreateNodes,
  CreateNodesV2,
  NxPlugin,
  NxPluginV2,
} from '../project-graph/plugins/public-api';

export { AggregateCreateNodesError } from '../project-graph/error-types';

export { createNodesFromFiles } from '../project-graph/plugins';
