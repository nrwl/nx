import { type NxJsonConfiguration } from '@nx/devkit/workspace';
import { readNxJson, type Tree, updateNxJson } from '@nx/devkit/generators';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import update from './turn-off-binary-install';

describe('turn-off-binary-install migration', () => {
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
      '@nx/cypress/plugin',
      {
        plugin: '@nx/cypress/plugin',
        include: ['apps/a-e2e/**'],
        options: { targetName: 'e2e' },
      },
      {
        plugin: '@nx/cypress/plugin',
        include: ['apps/b-e2e/**'],
        options: { installBinary: { targetName: 'install-cypress' } },
      },
      {
        plugin: '@nx/cypress/plugin',
        exclude: ['apps/c-e2e/**'],
        options: { installBinary: true },
      },
    ]);

    const result = await update(tree);

    expect(readNxJson(tree)?.plugins).toEqual([
      '@nx/eslint/plugin',
      {
        plugin: '@nx/cypress/plugin',
        options: { installBinary: false },
      },
      {
        plugin: '@nx/cypress/plugin',
        include: ['apps/a-e2e/**'],
        options: { targetName: 'e2e', installBinary: false },
      },
      {
        plugin: '@nx/cypress/plugin',
        include: ['apps/b-e2e/**'],
        options: { installBinary: { targetName: 'install-cypress' } },
      },
      {
        plugin: '@nx/cypress/plugin',
        exclude: ['apps/c-e2e/**'],
        options: { installBinary: true },
      },
    ]);
    expect(result.skipAgentic).toBeFalsy();
    expect(result.agentContext).toEqual([
      expect.stringContaining('plugins[1], plugins[2].'),
    ]);
    expect(result.nextSteps).toEqual([
      expect.stringContaining('"installBinary": false'),
    ]);
  });

  it.each<[string, NxJsonConfiguration['plugins']]>([
    ['there are no plugins', undefined],
    ['the Cypress plugin is not registered', ['@nx/eslint/plugin']],
    [
      'the migration already ran',
      [
        {
          plugin: '@nx/cypress/plugin',
          options: { installBinary: false },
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
