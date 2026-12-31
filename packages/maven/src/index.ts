import { createNodes as _createNodes } from './plugins/nodes';
import { createDependencies as _createDependencies } from './plugins/dependencies';

// NX_MAVEN_DISABLE empties the hooks but keeps them, so they match the plugin manifest.
const isDisabled = process.env.NX_MAVEN_DISABLE === 'true';

export const name = '@nx/maven';
export const createNodes: typeof _createNodes = isDisabled
  ? [_createNodes[0], () => []]
  : _createNodes;
export const createNodesV2 = createNodes;
export const createDependencies: typeof _createDependencies = isDisabled
  ? () => []
  : _createDependencies;
