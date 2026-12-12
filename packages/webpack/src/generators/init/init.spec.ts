import '@nx/devkit/internal-testing-utils/mock-project-graph';

import { readJson, Tree, updateJson } from '@nx/devkit/generators';
import { withPnpm } from '@nx/devkit/internal-testing-utils';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';

import { webpackDevServerVersion } from '../../utils/versions';
import { webpackInitGenerator } from './init';

describe('webpackInitGenerator', () => {
  let tree: Tree;

  beforeEach(async () => {
    tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
  });

  it('should deny the @parcel/watcher build script pulled in by sass', async () => {
    await withPnpm(tree, '11.2.2', () => webpackInitGenerator(tree, {}));

    expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toMatch(
      /['"]@parcel\/watcher['"]: false/
    );
  });

  it('should install plugin, webpack, webpack-dev-server, and webpack-cli', async () => {
    await webpackInitGenerator(tree, {});

    const packageJson = readJson(tree, 'package.json');
    expect(packageJson).toEqual({
      name: expect.any(String),
      dependencies: {},
      devDependencies: {
        '@nx/webpack': expect.any(String),
        '@nx/web': expect.any(String),
        webpack: expect.any(String),
        'webpack-dev-server': expect.any(String),
        'webpack-cli': expect.any(String),
      },
    });
  });

  it('should not overwrite an already-installed webpack version', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.devDependencies = {
        ...(json.devDependencies ?? {}),
        webpack: '5.50.0',
      };
      return json;
    });

    await webpackInitGenerator(tree, {});

    const packageJson = readJson(tree, 'package.json');
    expect(packageJson.devDependencies['webpack']).toBe('5.50.0');
  });

  describe.each([
    ['webpack', '5.100.0', '5.101.0'],
    ['webpack-cli', '7.1.0', '7.2.0'],
    ['@pmmmwh/react-refresh-webpack-plugin', '0.6.2', '0.6.3'],
    ['cypress', '16.3.0', '16.4.0'],
  ])('with %s declared', (packageName, belowFloor, floor) => {
    function declare(version: string) {
      updateJson(tree, 'package.json', (json) => {
        json.devDependencies = { [packageName]: version };
        return json;
      });
    }

    it(`should install webpack-dev-server 5 below ${floor}`, async () => {
      declare(belowFloor);

      await webpackInitGenerator(tree, {});

      const packageJson = readJson(tree, 'package.json');
      expect(packageJson.devDependencies['webpack-dev-server']).toBe('^5.2.1');
    });

    it(`should install the latest webpack-dev-server at ${floor}`, async () => {
      declare(floor);

      await webpackInitGenerator(tree, {});

      const packageJson = readJson(tree, 'package.json');
      expect(packageJson.devDependencies['webpack-dev-server']).toBe(
        webpackDevServerVersion
      );
    });
  });

  it.each([
    [{ 'webpack-dev-server': '^5.0.0' }, '^5.2.1'],
    [
      { 'webpack-dev-server': '^6.0.0', webpack: '5.100.0' },
      webpackDevServerVersion,
    ],
  ])(
    'should keep the declared webpack-dev-server major when updating versions (%j)',
    async (devDependencies, expected) => {
      updateJson(tree, 'package.json', (json) => {
        json.devDependencies = devDependencies;
        return json;
      });

      await webpackInitGenerator(tree, { keepExistingVersions: false });

      const packageJson = readJson(tree, 'package.json');
      expect(packageJson.devDependencies['webpack-dev-server']).toBe(expected);
    }
  );
});
