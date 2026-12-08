import { readNxJson } from '../../config/nx-json';
import { getPlugins } from '../../project-graph/plugins/get-plugins';
import { workspaceRoot } from '../../utils/workspace-root';
import type { HandlerResult } from './handler-result';
import type { GetPluginCapabilitiesResponse } from '../generated/message-types/get-plugin-capabilities';

export async function handleGetPluginCapabilities(): Promise<
  HandlerResult<GetPluginCapabilitiesResponse>
> {
  const plugins = await getPlugins(readNxJson(workspaceRoot), workspaceRoot);

  return {
    response: plugins.map((plugin) => plugin.capabilities()),
    description: 'handleGetPluginCapabilities',
  };
}
