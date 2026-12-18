import { createNodes as createDotNetNodes } from './create-nodes';
import { createDependencies as createDotNetDependencies } from './create-dependencies';

// NX_DOTNET_DISABLE empties the hooks but keeps them, so they match the plugin manifest.
const disabled = process.env.NX_DOTNET_DISABLE === 'true';

export const name = '@nx/dotnet';

export const createNodes: typeof createDotNetNodes = disabled
  ? [createDotNetNodes[0], () => []]
  : createDotNetNodes;

export const createNodesV2 = createNodes;

export const createDependencies: typeof createDotNetDependencies = disabled
  ? () => []
  : createDotNetDependencies;
