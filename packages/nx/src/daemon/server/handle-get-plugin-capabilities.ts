import { readNxJson } from '../../config/nx-json';
import { getPlugins } from '../../project-graph/plugins/get-plugins';
import { workspaceRoot } from '../../utils/workspace-root';
import type { HandlerResult } from './handler-result';
import type { DaemonResponseOf } from '../message-types/messages';

export async function handleGetPluginCapabilities(): Promise<
  HandlerResult<DaemonResponseOf<'GET_PLUGIN_CAPABILITIES'>>
> {
  const plugins = await getPlugins(readNxJson(workspaceRoot), workspaceRoot);

  return {
    response: plugins.map((plugin) => plugin.capabilities()),
    description: 'handleGetPluginCapabilities',
  };
}
