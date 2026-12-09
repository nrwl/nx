import { ProjectGraph } from '@nx/devkit/project-graph';
import { readNxJson, Tree, updateNxJson } from '@nx/devkit/generators';
import { FsTree } from '@nx/devkit/internals/generators';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';

import { initGenerator } from './init';

let projectGraph: ProjectGraph;
vi.mock('@nx/devkit/project-graph', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/project-graph')),
  createProjectGraphAsync: vi.fn().mockImplementation(async () => {
    return projectGraph;
  }),
}));

describe('@nx/playwright:init', () => {
  let tree: Tree;

  beforeEach(() => {
    projectGraph = {
      nodes: {},
      dependencies: {},
    };
    tree = createTreeWithEmptyWorkspace();
  });

  it('should add the plugin', async () => {
    await initGenerator(tree, {
      skipFormat: true,
      skipPackageJson: false,
    });
    const nxJson = readNxJson(tree);
    expect(nxJson.plugins).toMatchInlineSnapshot(`
      [
        {
          "options": {
            "targetName": "e2e",
          },
          "plugin": "@nx/playwright/plugin",
        },
      ]
    `);
  });

  it('should not overwrite existing plugins', async () => {
    updateNxJson(tree, {
      plugins: ['foo'],
    });
    await initGenerator(tree, {
      skipFormat: true,
      skipPackageJson: false,
    });
    const nxJson = readNxJson(tree);
    expect(nxJson.plugins).toMatchInlineSnapshot(`
      [
        "foo",
        {
          "options": {
            "targetName": "e2e",
          },
          "plugin": "@nx/playwright/plugin",
        },
      ]
    `);
  });

  it('should not add plugin if already in array', async () => {
    updateNxJson(tree, {
      plugins: ['@nx/playwright/plugin'],
    });
    await initGenerator(tree, {
      skipFormat: true,
      skipPackageJson: false,
    });
    const nxJson = readNxJson(tree);
    expect(nxJson.plugins).toMatchInlineSnapshot(`
      [
        "@nx/playwright/plugin",
      ]
    `);
  });

  // The plugin has to infer the targets from files on disk to find a conflict.
  describe('in a workspace on disk', () => {
    let tempFs: TempFs;
    let cwd: string;

    beforeEach(() => {
      tempFs = new TempFs('playwright-init');
      cwd = process.cwd();
      process.chdir(tempFs.tempDir);
      tempFs.createFilesSync({
        'nx.json': JSON.stringify({ plugins: [] }),
        'package.json': JSON.stringify({ name: 'ws', devDependencies: {} }),
        'apps/app-e2e/project.json': JSON.stringify({ name: 'app-e2e' }),
        'apps/app-e2e/playwright.config.js': `module.exports = { testDir: 'e2e' };`,
        'apps/app-e2e/e2e/app.spec.ts': '',
      });
    });

    afterEach(() => {
      process.chdir(cwd);
      tempFs.cleanup();
    });

    it('names the install target differently when the root has a playwright-install target', async () => {
      tree = new FsTree(tempFs.tempDir, false);
      projectGraph = {
        nodes: {
          ws: {
            name: 'ws',
            type: 'lib',
            data: {
              root: '.',
              targets: { 'playwright-install': { command: 'echo install' } },
            },
          },
        },
        dependencies: {},
      };

      await initGenerator(tree, { skipFormat: true, skipPackageJson: true });

      expect(readNxJson(tree).plugins).toEqual([
        {
          plugin: '@nx/playwright/plugin',
          options: {
            targetName: 'e2e',
            installBrowsers: { targetName: 'playwright:install' },
          },
        },
      ]);
    });
  });
});
