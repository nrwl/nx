import { type NxJsonConfiguration } from '@nx/devkit/workspace';
import { readNxJson, type Tree, updateNxJson } from '@nx/devkit/generators';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import update from './turn-off-browser-install';

describe('turn-off-browser-install migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  function setPlugins(plugins: NxJsonConfiguration['plugins']) {
    updateNxJson(tree, { ...readNxJson(tree), plugins });
  }

  it('should turn the install off in every entry that does not configure it', async () => {
    setPlugins([
      '@nx/eslint/plugin',
      '@nx/playwright/plugin',
      {
        plugin: '@nx/playwright/plugin',
        include: ['apps/a-e2e/**'],
        options: { targetName: 'e2e' },
      },
      {
        plugin: '@nx/playwright/plugin',
        include: ['apps/b-e2e/**'],
        options: { installBrowsers: { browsers: ['chromium'] } },
      },
    ]);

    const result = await update(tree);

    expect(readNxJson(tree).plugins).toEqual([
      '@nx/eslint/plugin',
      {
        plugin: '@nx/playwright/plugin',
        options: { installBrowsers: false },
      },
      {
        plugin: '@nx/playwright/plugin',
        include: ['apps/a-e2e/**'],
        options: { targetName: 'e2e', installBrowsers: false },
      },
      {
        plugin: '@nx/playwright/plugin',
        include: ['apps/b-e2e/**'],
        options: { installBrowsers: { browsers: ['chromium'] } },
      },
    ]);
    expect(result.skipAgentic).toBeFalsy();
    expect(result.agentContext).toEqual([
      expect.stringContaining('plugins[1], plugins[2].'),
    ]);
    expect(result.nextSteps).toEqual([
      expect.stringContaining('"installBrowsers": false'),
    ]);
  });

  it.each<[string, NxJsonConfiguration['plugins']]>([
    ['there are no plugins', undefined],
    ['the Playwright plugin is not registered', ['@nx/eslint/plugin']],
    [
      'the migration already ran',
      [
        {
          plugin: '@nx/playwright/plugin',
          options: { installBrowsers: false },
        },
      ],
    ],
  ])('should change nothing when %s', async (_, plugins) => {
    setPlugins(plugins);
    const before = tree.read('nx.json', 'utf-8');

    expect(await update(tree)).toEqual({ skipAgentic: true });
    expect(tree.read('nx.json', 'utf-8')).toEqual(before);
  });
});
