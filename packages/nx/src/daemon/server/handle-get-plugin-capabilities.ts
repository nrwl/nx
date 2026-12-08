import { readNxJson } from '../../config/nx-json';
import { getPlugins } from '../../project-graph/plugins/get-plugins';
import { workspaceRoot } from '../../utils/workspace-root';
import type { RequestResult } from './handler-result';

export async function handleGetPluginCapabilities(): Promise<
  RequestResult<'GET_PLUGIN_CAPABILITIES'>
> {
  const plugins = await getPlugins(readNxJson(workspaceRoot), workspaceRoot);

  return {
    response: plugins.map((plugin) => plugin.capabilities()),
    description: 'handleGetPluginCapabilities',
  };
}
