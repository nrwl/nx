import { readNxJson, updateNxJson, type Tree } from '@nx/devkit/generators';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import update from './replace-tsgo-compiler';

describe('replace-tsgo-compiler migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  function setPlugins(plugins: any[]) {
    const nxJson = readNxJson(tree)!;
    nxJson.plugins = plugins;
    updateNxJson(tree, nxJson);
  }

  it('should replace tsgo with tsc in @nx/vite/plugin registrations', async () => {
    setPlugins([
      {
        plugin: '@nx/vite/plugin',
        include: ['apps/web/**'],
        options: { compiler: 'tsgo', buildTargetName: 'bundle' },
      },
      { plugin: '@nx/vite/plugin', options: { compiler: 'vue-tsc' } },
      { plugin: '@nx/js/typescript', options: { compiler: 'tsgo' } },
    ]);

    expect(await update(tree)).toEqual({ skipAgentic: true });
    expect(readNxJson(tree)!.plugins).toEqual([
      {
        plugin: '@nx/vite/plugin',
        include: ['apps/web/**'],
        options: { compiler: 'tsc', buildTargetName: 'bundle' },
      },
      { plugin: '@nx/vite/plugin', options: { compiler: 'vue-tsc' } },
      { plugin: '@nx/js/typescript', options: { compiler: 'tsgo' } },
    ]);
  });

  it('should not touch a workspace without tsgo', async () => {
    setPlugins([
      '@nx/vite/plugin',
      { plugin: '@nx/vite/plugin', options: { compiler: 'tsc' } },
    ]);
    const before = tree.read('nx.json', 'utf-8');

    expect(await update(tree)).toEqual({ skipAgentic: true });
    expect(tree.read('nx.json', 'utf-8')).toBe(before);
  });
});
