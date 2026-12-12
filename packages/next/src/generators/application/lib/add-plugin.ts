import { Tree, readNxJson, updateNxJson } from '@nx/devkit/generators';

export function addPlugin(tree: Tree) {
  const nxJson = readNxJson(tree);
  if (!nxJson) {
    throw new Error('Cannot find nx.json');
  }
  nxJson.plugins ??= [];

  for (const plugin of nxJson.plugins) {
    if (
      typeof plugin === 'string'
        ? plugin === '@nx/next/plugin'
        : plugin.plugin === '@nx/next/plugin'
    ) {
      return;
    }
  }

  nxJson.plugins.push({
    plugin: '@nx/next/plugin',
    options: {
      buildTargetName: 'build',
      serveTargetName: 'serve',
      exportTargetName: 'export',
    },
  });

  updateNxJson(tree, nxJson);
}
