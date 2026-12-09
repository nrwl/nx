import '@nx/devkit/internal-testing-utils/mock-project-graph';

import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import { NxJsonConfiguration } from '@nx/devkit/workspace';
import {
  readJson,
  readNxJson,
  Tree,
  updateJson,
} from '@nx/devkit/generators';
import { FsTree } from '@nx/devkit/internals/generators';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';

import { cypressVersion } from '../../utils/versions';
import { cypressInitGenerator } from './init';
import { Schema } from './schema';

describe('init', () => {
  let tree: Tree;

  let options: Schema;

  beforeEach(() => {
    options = {};
    tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
  });

  it('should add dependencies into `package.json` file', async () => {
    const existing = 'existing';
    const existingVersion = '1.0.0';
    updateJson(tree, 'package.json', (json) => {
      json.dependencies['@nx/cypress'] = cypressVersion;

      json.dependencies[existing] = existingVersion;
      json.devDependencies[existing] = existingVersion;
      return json;
    });
    await cypressInitGenerator(tree, options);
    const packageJson = readJson(tree, 'package.json');

    expect(packageJson.devDependencies.cypress).toBeDefined();
    expect(packageJson.devDependencies['@nx/cypress']).toBeDefined();
    expect(packageJson.devDependencies[existing]).toBeDefined();
    expect(packageJson.dependencies['@nx/cypress']).toBeUndefined();
    expect(packageJson.dependencies[existing]).toBeDefined();
  });

  it('should setup @nx/cypress/plugin', async () => {
    updateJson<NxJsonConfiguration>(tree, 'nx.json', (json) => {
      json.namedInputs ??= {};
      json.namedInputs.production = ['default'];
      return json;
    });

    await cypressInitGenerator(tree, options);

    expect(readJson<NxJsonConfiguration>(tree, 'nx.json'))
      .toMatchInlineSnapshot(`
      {
        "affected": {
          "defaultBase": "main",
        },
        "namedInputs": {
          "production": [
            "default",
            "!{projectRoot}/cypress/**/*",
            "!{projectRoot}/**/*.cy.[jt]s?(x)",
            "!{projectRoot}/cypress.config.[jt]s",
          ],
        },
        "plugins": [
          {
            "options": {
              "ciTargetName": "e2e-ci",
              "componentTestingTargetName": "component-test",
              "openTargetName": "open-cypress",
              "targetName": "e2e",
            },
            "plugin": "@nx/cypress/plugin",
          },
        ],
        "targetDefaults": {
          "build": {
            "cache": true,
          },
          "lint": {
            "cache": true,
          },
        },
      }
    `);
  });

  // The plugin has to infer the targets from files on disk to find a conflict.
  describe('in a workspace on disk', () => {
    let tempFs: TempFs;
    let cwd: string;

    beforeEach(() => {
      tempFs = new TempFs('cypress-init');
      cwd = process.cwd();
      process.chdir(tempFs.tempDir);
      tempFs.createFilesSync({
        'nx.json': JSON.stringify({ plugins: [] }),
        'package.json': JSON.stringify({ name: 'ws', devDependencies: {} }),
        'apps/app-e2e/project.json': JSON.stringify({ name: 'app-e2e' }),
        'apps/app-e2e/cypress.config.js': 'module.exports = { e2e: {} };',
      });
    });

    afterEach(() => {
      process.chdir(cwd);
      tempFs.cleanup();
    });

    it('names the install target differently when the root has a cypress-install target', async () => {
      tree = new FsTree(tempFs.tempDir, false);
      vi.mocked(createProjectGraphAsync).mockResolvedValueOnce({
        nodes: {
          ws: {
            name: 'ws',
            type: 'lib',
            data: {
              root: '.',
              targets: { 'cypress-install': { command: 'echo install' } },
            },
          },
        },
        dependencies: {},
      });

      await cypressInitGenerator(tree, {
        skipFormat: true,
        skipPackageJson: true,
      });

      expect(readNxJson(tree)?.plugins).toEqual([
        {
          plugin: '@nx/cypress/plugin',
          options: {
            targetName: 'e2e',
            openTargetName: 'open-cypress',
            componentTestingTargetName: 'component-test',
            ciTargetName: 'e2e-ci',
            installBinary: { targetName: 'cypress:install' },
          },
        },
      ]);
    });
  });
});
