import { createDependencies as _createDependencies } from './src/plugin/dependencies';
import { createNodes as _createNodes } from './src/plugin/nodes';

// NX_GRADLE_DISABLE empties the hooks but keeps them, so they match the plugin manifest.
const isDisabled = process.env.NX_GRADLE_DISABLE === 'true';

export const name = '@nx/gradle';
export const createNodes: typeof _createNodes = isDisabled
  ? [_createNodes[0], () => []]
  : _createNodes;
/**
 * @deprecated Use {@link createNodes} instead. This will be removed in Nx 24.
 */
export const createNodesV2 = createNodes;
export const createDependencies: typeof _createDependencies = isDisabled
  ? () => []
  : _createDependencies;
