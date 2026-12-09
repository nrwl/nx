import '@nx/devkit/internal-testing-utils/mock-project-graph';

import { type NxJsonConfiguration } from '@nx/devkit/workspace';
import { readJson, type Tree, updateJson } from '@nx/devkit/generators';
import { filterUsingGlobPatterns } from '@nx/devkit/internals/executors';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { jestConfigExtensions } from '../../utils/config/config-file';
import { jestInitGenerator } from './init';
import { JestInitSchema } from './schema';

describe('jest', () => {
  let tree: Tree;
  let options: JestInitSchema;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
    // ensure targetDefaults starts as an empty map so assertions target it
    updateJson<NxJsonConfiguration>(tree, 'nx.json', (json) => {
      json.targetDefaults = {};
      return json;
    });
    options = {};
  });

  it('should exclude jest files from production fileset', async () => {
    updateJson<NxJsonConfiguration>(tree, 'nx.json', (json) => {
      json.namedInputs ??= {};
      json.namedInputs.production = ['default'];
      return json;
    });

    await jestInitGenerator(tree, options);

    const productionFileSet = readJson<NxJsonConfiguration>(tree, 'nx.json')
      .namedInputs?.production;
    expect(productionFileSet).toContain(
      '!{projectRoot}/**/?(*.)+(spec|test).[jt]s?(x)?(.snap)'
    );
    expect(productionFileSet).toContain('!{projectRoot}/tsconfig.spec.json');
    expect(productionFileSet).toContain(
      '!{projectRoot}/jest.config.{cjs,mjs,js,cts,mts,ts}'
    );
    expect(productionFileSet).toContain('!{projectRoot}/src/test-setup.[jt]s');
  });

  it('should exclude every jest config extension from the production fileset', async () => {
    updateJson<NxJsonConfiguration>(tree, 'nx.json', (json) => {
      json.namedInputs ??= {};
      // filterUsingGlobPatterns takes raw globs, so use the project fileset
      // `default` expands to rather than the named input itself.
      json.namedInputs.production = ['{projectRoot}/**/*'];
      return json;
    });

    await jestInitGenerator(tree, options);

    const productionFileSet = readJson<NxJsonConfiguration>(tree, 'nx.json')
      .namedInputs?.production as string[];
    const jestConfigs = jestConfigExtensions.map((ext) => ({
      file: `libs/my-lib/jest.config.${ext}`,
      hash: '',
    }));

    expect(
      filterUsingGlobPatterns('libs/my-lib', jestConfigs, productionFileSet)
    ).toEqual([]);
  });

  it('should not alter target defaults if jest.preset.js already exists', async () => {
    updateJson<NxJsonConfiguration>(tree, 'nx.json', (json) => {
      json.namedInputs ??= {};
      json.namedInputs.production = ['default', '^production'];
      return json;
    });
    await jestInitGenerator(tree, options);
    let nxJson: NxJsonConfiguration | undefined;
    updateJson<NxJsonConfiguration>(tree, 'nx.json', (json) => {
      json.namedInputs ??= {};
      json.namedInputs.production = [
        'default',
        '^production',
        '!{projectRoot}/**/?(*.)+(spec|test).[jt]s?(x)?(.snap)',
        '!{projectRoot}/**/*.md',
      ];
      json.targetDefaults ??= {};
      json.targetDefaults['test'] = {
        inputs: [
          'default',
          '^production',
          '{workspaceRoot}/jest.preset.js',
          '{workspaceRoot}/testSetup.ts',
        ],
      };
      nxJson = json;
      return json;
    });
    tree.write('jest.preset.js', '');

    await jestInitGenerator(tree, options);

    expect(readJson<NxJsonConfiguration>(tree, 'nx.json')).toEqual(nxJson);
  });

  it('should register the plugin when jest.preset.js exists without it', async () => {
    tree.write('jest.preset.js', '');

    await jestInitGenerator(tree, options);

    expect(readJson<NxJsonConfiguration>(tree, 'nx.json').plugins).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ plugin: '@nx/jest/plugin' }),
      ])
    );
  });

  it('should add dependencies', async () => {
    await jestInitGenerator(tree, options);

    const packageJson = readJson(tree, 'package.json');
    expect(packageJson.devDependencies.jest).toBeDefined();
    expect(packageJson.devDependencies['@nx/jest']).toBeDefined();
  });

  it('uses inference without changing existing executor defaults', async () => {
    updateJson<NxJsonConfiguration>(tree, 'nx.json', (json) => {
      json.targetDefaults = {
        test: { executor: '@nx/jest:jest' },
        '@nx/jest:jest': [{ filter: { projects: ['tag:unit'] }, cache: false }],
      };
      return json;
    });

    await jestInitGenerator(tree, options);

    expect(readJson(tree, 'nx.json').plugins).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ plugin: '@nx/jest/plugin' }),
      ])
    );
    const td = readJson<NxJsonConfiguration>(tree, 'nx.json').targetDefaults;
    // The target-scoped and filtered entries the user authored are left as-is.
    expect(td?.['test']).toEqual({ executor: '@nx/jest:jest' });
    expect(td?.['@nx/jest:jest']).toEqual([
      { filter: { projects: ['tag:unit'] }, cache: false },
    ]);
  });
});
