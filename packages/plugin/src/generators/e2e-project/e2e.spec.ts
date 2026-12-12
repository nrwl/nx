import '@nx/devkit/internal-testing-utils/mock-project-graph';

import {
  Tree,
  addProjectConfiguration,
  getProjects,
  readJson,
  readProjectConfiguration,
  updateJson,
  writeJson,
} from '@nx/devkit/generators';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { e2eProjectGenerator } from './e2e';

describe('NxPlugin e2e-project Generator', () => {
  let tree: Tree;
  let envBackup: string | undefined;
  beforeEach(() => {
    envBackup = process.env.ESLINT_USE_FLAT_CONFIG;
    delete process.env.ESLINT_USE_FLAT_CONFIG;
    tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });

    // add a plugin project to the workspace for validations
    addProjectConfiguration(tree, 'my-plugin', {
      root: 'libs/my-plugin',
      targets: {},
    });
    writeJson(tree, 'libs/my-plugin/package.json', {
      name: 'my-plugin',
    });
  });

  afterEach(() => {
    if (envBackup === undefined) delete process.env.ESLINT_USE_FLAT_CONFIG;
    else process.env.ESLINT_USE_FLAT_CONFIG = envBackup;
  });

  it('should validate the plugin name', async () => {
    await expect(
      e2eProjectGenerator(tree, {
        pluginName: 'my-plugin',
        pluginOutputPath: `dist/libs/my-plugin`,
        npmPackageName: '@proj/my-plugin',
      })
    ).resolves.toBeDefined();

    await expect(
      e2eProjectGenerator(tree, {
        pluginName: 'my-nonexistentplugin',
        pluginOutputPath: `dist/libs/my-nonexistentplugin`,
        npmPackageName: '@proj/my-nonexistentplugin',
      })
    ).rejects.toThrow();
  });

  it('should add files related to e2e', async () => {
    await e2eProjectGenerator(tree, {
      pluginName: 'my-plugin',
      pluginOutputPath: `dist/libs/my-plugin`,
      npmPackageName: '@proj/my-plugin',
    });

    expect(tree.exists('my-plugin-e2e/tsconfig.json')).toBeTruthy();
    expect(tree.exists('my-plugin-e2e/src/my-plugin.spec.ts')).toBeTruthy();
  });

  it.each([
    {
      packageManager: 'npm' as const,
      dlxCommand: 'npx --workspaces=false',
      addCommand: /npm install -D .*my-plugin@e2e/,
      listCommand: /npm ls .*my-plugin/,
    },
    {
      packageManager: 'pnpm' as const,
      dlxCommand: 'pnpm dlx',
      addCommand: /pnpm add .*my-plugin@e2e/,
      listCommand: /pnpm ls .*my-plugin/,
    },
  ])(
    'should create the test workspace with $packageManager',
    async ({ packageManager, dlxCommand, addCommand, listCommand }) => {
      await e2eProjectGenerator(tree, {
        pluginName: 'my-plugin',
        pluginOutputPath: `dist/libs/my-plugin`,
        npmPackageName: '@proj/my-plugin',
        packageManager,
      });

      const spec = tree.read('my-plugin-e2e/src/my-plugin.spec.ts', 'utf-8');

      expect(spec).toContain(`--packageManager=${packageManager}`);
      expect(spec).toContain(`${dlxCommand} create-nx-workspace@latest`);
      expect(spec).toMatch(addCommand);
      expect(spec).toMatch(listCommand);
    }
  );

  it('should budget the setup hook for a cold package manager cache', async () => {
    await e2eProjectGenerator(tree, {
      pluginName: 'my-plugin',
      pluginOutputPath: `dist/libs/my-plugin`,
      npmPackageName: '@proj/my-plugin',
    });

    // The hook shells out synchronously, which jest cannot interrupt but vitest
    // fails after the fact, so an under-budgeted hook is an intermittent failure
    // rather than a consistent one. It has to cover two installs.
    const spec = tree.read('my-plugin-e2e/src/my-plugin.spec.ts', 'utf-8');
    const budget = /\}, (\d[\d_]*)\);/.exec(spec);

    expect(budget).not.toBeNull();
    expect(Number(budget[1].replace(/_/g, ''))).toBeGreaterThanOrEqual(240_000);
  });

  it('should extend from root tsconfig.base.json', async () => {
    await e2eProjectGenerator(tree, {
      pluginName: 'my-plugin',
      pluginOutputPath: `dist/libs/my-plugin`,
      npmPackageName: '@proj/my-plugin',
    });

    const tsConfig = readJson(tree, 'my-plugin-e2e/tsconfig.json');
    expect(tsConfig.extends).toEqual('../tsconfig.base.json');
  });

  it('should extend from root tsconfig.json when no tsconfig.base.json', async () => {
    tree.rename('tsconfig.base.json', 'tsconfig.json');

    await e2eProjectGenerator(tree, {
      pluginName: 'my-plugin',
      pluginOutputPath: `dist/libs/my-plugin`,
      npmPackageName: '@proj/my-plugin',
    });

    const tsConfig = readJson(tree, 'my-plugin-e2e/tsconfig.json');
    expect(tsConfig.extends).toEqual('../tsconfig.json');
  });

  it('should set project root with the directory option', async () => {
    await e2eProjectGenerator(tree, {
      pluginName: 'my-plugin',
      pluginOutputPath: `dist/libs/namespace/my-plugin`,
      npmPackageName: '@proj/namespace-my-plugin',
      projectDirectory: 'namespace/my-plugin',
    });

    const project = readProjectConfiguration(tree, 'my-plugin-e2e');
    expect(project.root).toBe('namespace/my-plugin-e2e');
  });

  it('should update the implicit dependencies', async () => {
    await e2eProjectGenerator(tree, {
      pluginName: 'my-plugin',
      pluginOutputPath: `dist/libs/my-plugin`,
      npmPackageName: '@proj/my-plugin',
    });
    const projects = Object.fromEntries(getProjects(tree));
    expect(projects).toMatchObject({
      'my-plugin-e2e': {
        implicitDependencies: ['my-plugin'],
      },
    });
  });

  it('should update the workspace', async () => {
    await e2eProjectGenerator(tree, {
      pluginName: 'my-plugin',
      pluginOutputPath: `dist/libs/my-plugin`,
      npmPackageName: '@proj/my-plugin',
    });

    const project = readProjectConfiguration(tree, 'my-plugin-e2e');

    expect(project).toBeTruthy();
    expect(project.root).toEqual('my-plugin-e2e');
    expect(project.targets.e2e).toBeTruthy();
    expect(project.targets.e2e).toMatchInlineSnapshot(`
      {
        "dependsOn": [
          "^build",
        ],
        "options": {
          "runInBand": true,
        },
      }
    `);
  });

  it('should register the jest plugin for the e2e target', async () => {
    await e2eProjectGenerator(tree, {
      pluginName: 'my-plugin',
      pluginOutputPath: `dist/libs/my-plugin`,
      npmPackageName: '@proj/my-plugin',
    });

    expect(readJson(tree, 'nx.json').plugins).toContainEqual({
      plugin: '@nx/jest/plugin',
      include: ['my-plugin-e2e/**/*'],
      options: { targetName: 'e2e' },
    });
  });

  // The e2e target itself is inferred; the generator only contributes the
  // `^build` dependency and serialized run that the inferred target lacks.
  it('only contributes the e2e overrides when a plugin already covers the target', async () => {
    updateJson(tree, 'nx.json', (json) => {
      return {
        ...(json ?? {}),
        plugins: [
          ...(json.plugins ?? []),
          {
            plugin: '@nx/jest/plugin',
            include: ['e2e/**/*'],
            options: {
              targetName: 'e2e',
              ciTargetName: 'e2e-ci',
            },
          },
        ],
      };
    });

    await e2eProjectGenerator(tree, {
      pluginName: 'my-plugin',
      pluginOutputPath: `dist/libs/my-plugin`,
      npmPackageName: '@proj/my-plugin',
    });

    const project = readProjectConfiguration(tree, 'my-plugin-e2e');

    expect(project).toBeTruthy();
    expect(project.root).toEqual('my-plugin-e2e');
    expect(project.targets.e2e).toEqual({
      dependsOn: ['^build'],
      options: { runInBand: true },
    });
  });

  it('should add jest support', async () => {
    await e2eProjectGenerator(tree, {
      pluginName: 'my-plugin',
      pluginOutputPath: `dist/libs/my-plugin`,
      npmPackageName: '@proj/my-plugin',
    });

    const project = readProjectConfiguration(tree, 'my-plugin-e2e');

    expect(project.targets.e2e).toMatchObject({
      options: expect.objectContaining({ runInBand: true }),
    });

    expect(tree.exists('my-plugin-e2e/tsconfig.spec.json')).toBeTruthy();
    expect(tree.exists('my-plugin-e2e/jest.config.cts')).toBeTruthy();
    expect(tree.read('my-plugin-e2e/jest.config.cts', 'utf-8'))
      .toMatchInlineSnapshot(`
      "module.exports = {
        displayName: 'my-plugin-e2e',
        preset: '../jest.preset.js',
        transform: {
          '^.+\\\\.[tj]s$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.spec.json' }],
        },
        moduleFileExtensions: ['ts', 'js', 'html'],
        coverageDirectory: '../coverage/my-plugin-e2e',
        globalSetup: '../tools/scripts/start-local-registry.ts',
        globalTeardown: '../tools/scripts/stop-local-registry.ts',
      };
      "
    `);
    expect(tree.exists('my-plugin-e2e/.spec.swcrc')).toBeFalsy();
  });

  it('should add vitest support', async () => {
    await e2eProjectGenerator(tree, {
      pluginName: 'my-plugin',
      pluginOutputPath: `dist/libs/my-plugin`,
      npmPackageName: '@proj/my-plugin',
      testRunner: 'vitest',
    });

    const project = readProjectConfiguration(tree, 'my-plugin-e2e');

    // The suites share a tmp/test-project directory, so they must not run in
    // parallel. These have to stay scalar: vitest 4 removed `poolOptions`, and
    // the executor serializes nested options into a string vitest cannot read.
    expect(project.targets.e2e).toMatchObject({
      dependsOn: ['^build'],
      options: expect.objectContaining({
        maxWorkers: 1,
        isolate: false,
      }),
    });
    expect(readJson(tree, 'nx.json').plugins).toContainEqual(
      expect.objectContaining({
        plugin: '@nx/vitest',
        include: ['my-plugin-e2e/**/*'],
        options: expect.objectContaining({ testTargetName: 'e2e' }),
      })
    );

    expect(tree.exists('my-plugin-e2e/tsconfig.spec.json')).toBeTruthy();
    const vitestConfigExists =
      tree.exists('my-plugin-e2e/vitest.config.ts') ||
      tree.exists('my-plugin-e2e/vitest.config.mts');
    expect(vitestConfigExists).toBeTruthy();

    const vitestConfigPath = tree.exists('my-plugin-e2e/vitest.config.ts')
      ? 'my-plugin-e2e/vitest.config.ts'
      : 'my-plugin-e2e/vitest.config.mts';
    const vitestConfig = tree.read(vitestConfigPath, 'utf-8');
    expect(vitestConfig).toContain(
      "globalSetup: '../tools/scripts/vitest-global-setup.ts'"
    );
    // vitest has no globalTeardown option; teardown is exported from the
    // globalSetup file instead
    expect(vitestConfig).not.toContain('globalTeardown');

    const globalSetup = tree.read(
      'tools/scripts/vitest-global-setup.ts',
      'utf-8'
    );
    expect(globalSetup).toContain(
      "export { default as setup } from './start-local-registry'"
    );
    expect(globalSetup).toContain(
      "export { default as teardown } from './stop-local-registry'"
    );
  });

  it('should add a vitest e2e target when the inferred plugin is registered', async () => {
    await e2eProjectGenerator(tree, {
      pluginName: 'my-plugin',
      pluginOutputPath: `dist/libs/my-plugin`,
      npmPackageName: '@proj/my-plugin',
      testRunner: 'vitest',
    });

    // `@nx/vitest` only infers `test`, so without an explicit target `nx e2e`
    // does not exist and `^build` never runs before the local registry
    // publishes the plugin.
    const project = readProjectConfiguration(tree, 'my-plugin-e2e');

    expect(project.targets.e2e).toMatchObject({
      dependsOn: ['^build'],
      options: expect.objectContaining({
        maxWorkers: 1,
        isolate: false,
      }),
    });
  });

  it('should setup the eslint builder', async () => {
    await e2eProjectGenerator(tree, {
      linter: 'eslint',
      pluginName: 'my-plugin',
      pluginOutputPath: `dist/libs/my-plugin`,
      npmPackageName: '@proj/my-plugin',
    });

    expect(tree.exists('my-plugin-e2e/eslint.config.mjs')).toBeTruthy();
    expect(tree.read('my-plugin-e2e/eslint.config.mjs', 'utf-8'))
      .toMatchInlineSnapshot(`
      "import baseConfig from '../eslint.config.mjs';

      const eslintConfig = [...baseConfig];

      export default eslintConfig;
      "
    `);
  });

  describe('TS solution setup', () => {
    beforeEach(() => {
      tree = createTreeWithEmptyWorkspace();
      updateJson(tree, 'package.json', (json) => {
        json.workspaces = ['packages/*'];
        return json;
      });
      writeJson(tree, 'tsconfig.base.json', {
        compilerOptions: {
          composite: true,
          declaration: true,
        },
      });
      writeJson(tree, 'tsconfig.json', {
        extends: './tsconfig.base.json',
        files: [],
        references: [],
      });

      // add a plugin project to the workspace for validations
      addProjectConfiguration(tree, 'my-plugin', {
        root: 'packages/my-plugin',
      });
      writeJson(tree, 'packages/my-plugin/package.json', {
        name: 'my-plugin',
      });
    });

    it('should add jest support', async () => {
      await e2eProjectGenerator(tree, {
        pluginName: 'my-plugin',
        npmPackageName: '@proj/my-plugin',
        projectDirectory: 'packages/my-plugin',
        pluginOutputPath: `dist/packages/my-plugin`,
      });

      const project = readProjectConfiguration(tree, 'my-plugin-e2e');

      expect(project.targets.e2e).toMatchObject({
        options: expect.objectContaining({ runInBand: true }),
      });

      expect(
        tree.exists('packages/my-plugin-e2e/tsconfig.spec.json')
      ).toBeTruthy();
      expect(
        tree.exists('packages/my-plugin-e2e/jest.config.cts')
      ).toBeTruthy();
      expect(tree.read('packages/my-plugin-e2e/jest.config.cts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "/* eslint-disable */
        const { readFileSync } = require('fs');

        // Reading the SWC compilation config for the spec files
        const swcJestConfig = JSON.parse(readFileSync(\`\${__dirname}/.spec.swcrc\`, 'utf-8'));

        // Disable .swcrc look-up by SWC core because we're passing in swcJestConfig ourselves
        swcJestConfig.swcrc = false;

        module.exports = {
          displayName: 'my-plugin-e2e',
          preset: '../../jest.preset.js',
          transform: {
            '^.+\\\\.[tj]s$': ['@swc/jest', swcJestConfig],
          },
          moduleFileExtensions: ['ts', 'js', 'html'],
          coverageDirectory: 'test-output/jest/coverage',
          globalSetup: '../../tools/scripts/start-local-registry.ts',
          globalTeardown: '../../tools/scripts/stop-local-registry.ts',
        };
        "
      `);
      expect(tree.exists('packages/my-plugin-e2e/.spec.swcrc')).toBeTruthy();
      expect(tree.read('packages/my-plugin-e2e/.spec.swcrc', 'utf-8'))
        .toMatchInlineSnapshot(`
        "{
          "jsc": {
            "target": "es2017",
            "parser": {
              "syntax": "typescript",
              "decorators": true,
              "dynamicImport": true
            },
            "transform": {
              "decoratorMetadata": true,
              "legacyDecorator": true
            },
            "keepClassNames": true,
            "externalHelpers": true,
            "loose": true
          },
          "module": {
            "type": "es6"
          },
          "sourceMaps": true,
          "exclude": []
        }
        "
      `);
    });
  });
});
