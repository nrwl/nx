import { readNxJson, updateNxJson, type Tree } from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import update from './switch-from-tsgo-compiler';

describe('switch-from-tsgo-compiler migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  function setPlugins(plugins: any[]) {
    const nxJson = readNxJson(tree)!;
    nxJson.plugins = plugins;
    updateNxJson(tree, nxJson);
  }

  it('should report the @nx/js/typescript registrations that use tsgo without changing nx.json', async () => {
    setPlugins([
      '@nx/js/typescript',
      { plugin: '@nx/js/typescript', options: { compiler: 'tsgo' } },
      { plugin: '@nx/js/typescript', options: { compiler: 'tsc' } },
      { plugin: '@nx/vite/plugin', options: { compiler: 'tsgo' } },
      {
        plugin: '@nx/js/typescript',
        include: ['libs/**'],
        options: { compiler: 'tsgo', typecheck: { targetName: 'check' } },
      },
    ]);
    const before = tree.read('nx.json', 'utf-8');

    const result = await update(tree);

    expect(tree.read('nx.json', 'utf-8')).toBe(before);
    expect(result).toEqual({
      nextSteps: [
        expect.stringContaining(
          "The `compiler: 'tsgo'` option of @nx/js/typescript in nx.json is deprecated and will be removed in Nx 25."
        ),
      ],
      agentContext: [
        "nx.json sets `compiler: 'tsgo'` on the @nx/js/typescript registrations at these indexes of `plugins`: 1, 4.",
      ],
    });
  });

  it.each<[string, () => void]>([
    [
      'no @nx/js/typescript registration uses tsgo',
      () =>
        setPlugins([
          '@nx/js/typescript',
          { plugin: '@nx/js/typescript', options: { compiler: 'tsc' } },
          { plugin: '@nx/vite/plugin', options: { compiler: 'tsgo' } },
        ]),
    ],
    ['the workspace has no nx.json', () => tree.delete('nx.json')],
  ])('should skip the AI step when %s', async (_, arrange) => {
    arrange();
    const before = tree.read('nx.json', 'utf-8');

    expect(await update(tree)).toEqual({ skipAgentic: true });
    expect(tree.read('nx.json', 'utf-8')).toBe(before);
  });
});
