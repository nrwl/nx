import type {
  Tree,
  PluginConfiguration,
  CreateNodes,
} from 'nx/src/devkit-exports';
import { readNxJson } from '../nx/devkit-exports/generators';
import { matchPluginFiles } from './match-plugin-files';

export async function findPluginForConfigFile(
  tree: Tree,
  pluginName: string,
  pathToConfigFile: string
): Promise<PluginConfiguration | undefined> {
  const plugins = readNxJson(tree)?.plugins;
  if (!plugins) {
    return;
  }

  const pluginRegistrations: PluginConfiguration[] = plugins.filter((p) =>
    typeof p === 'string' ? p === pluginName : p.plugin === pluginName
  );

  for (const plugin of pluginRegistrations) {
    if (typeof plugin === 'string') {
      return plugin;
    }

    if (!plugin.include && !plugin.exclude) {
      return plugin;
    }

    if (plugin.include || plugin.exclude) {
      const resolvedPlugin: {
        createNodes?: CreateNodes;
        createNodesV2?: CreateNodes;
      } = await import(pluginName);
      const pluginGlob =
        resolvedPlugin.createNodes?.[0] ?? resolvedPlugin.createNodesV2?.[0];
      const matchingConfigFile = matchPluginFiles([pathToConfigFile], {
        pattern: pluginGlob,
        include: plugin.include,
        exclude: plugin.exclude,
        name: pluginName,
        index: plugins.indexOf(plugin),
      });
      if (matchingConfigFile.length) {
        return plugin;
      }
    }
  }
}
