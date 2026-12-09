import '@nx/devkit/internal-testing-utils/mock-project-graph';

import {
  getProjects,
  readJson,
  readProjectConfiguration,
  Tree,
  updateJson,
  writeJson,
} from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';
import { withPnpm } from '@nx/devkit/internal-testing-utils';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { pluginGenerator } from './plugin';
import { Schema } from './schema';
import { PackageJson } from '@nx/devkit/internals/utils';

const getSchema: (overrides?: Partial<Schema>) => Schema = (
  overrides = {}
) => ({
  directory: 'my-plugin',
  compiler: 'tsc',
  skipTsConfig: false,
  skipFormat: false,
  skipLintChecks: false,
  linter: 'eslint',
  unitTestRunner: 'jest',
  ...overrides,
});

describe('NxPlugin Plugin Generator', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
  });

  it('should deny the build scripts pulled in by @nx/jest', async () => {
    await withPnpm(tree, '11.2.2', () =>
      pluginGenerator(
        tree,
        getSchema({
          skipFormat: true,
          linter: 'none',
          unitTestRunner: 'none',
          e2eTestRunner: 'none',
        })
      )
    );

    const pnpmWorkspace = tree.read('pnpm-workspace.yaml', 'utf-8');
    expect(pnpmWorkspace).toMatch(/['"]?@parcel\/watcher['"]?: false/);
    expect(pnpmWorkspace).toMatch(/['"]?unrs-resolver['"]?: false/);
  });

  it('should update the project configuration', async () => {
    await pluginGenerator(tree, getSchema());
    const project = readProjectConfiguration(tree, 'my-plugin');
    expect(project.root).toEqual('my-plugin');
    expect(project.targets.build).toEqual({
      executor: '@nx/js:tsc',
      outputs: ['{options.outputPath}'],
      options: {
        outputPath: 'dist/my-plugin',
        tsConfig: 'my-plugin/tsconfig.lib.json',
        main: 'my-plugin/src/index.ts',
        assets: [
          'my-plugin/*.md',
          {
            input: './my-plugin/src',
            glob: '**/!(*.ts)',
            output: './src',
          },
          {
            input: './my-plugin/src',
            glob: '**/*.d.ts',
            output: './src',
          },
          {
            input: './my-plugin',
            glob: 'generators.json',
            output: '.',
          },
          {
            input: './my-plugin',
            glob: 'executors.json',
            output: '.',
          },
        ],
      },
    });
  });

  it('should place the plugin in a directory', async () => {
    await pluginGenerator(
      tree,
      getSchema({
        name: 'my-plugin',
        directory: 'plugins/my-plugin',
      })
    );
    const project = readProjectConfiguration(tree, 'my-plugin');
    const projectE2e = readProjectConfiguration(tree, 'my-plugin-e2e');
    expect(project.root).toEqual('plugins/my-plugin');
    expect(projectE2e.root).toEqual('plugins/my-plugin-e2e');
  });

  it('should place the e2e project in the specified directory', async () => {
    await pluginGenerator(
      tree,
      getSchema({
        name: 'my-plugin',
        directory: 'packages/my-plugin',
        e2eTestRunner: 'jest',
        e2eProjectDirectory: 'my-plugin',
      })
    );
    const project = readProjectConfiguration(tree, 'my-plugin');
    const projectE2e = readProjectConfiguration(tree, 'my-plugin-e2e');
    expect(project.root).toEqual('packages/my-plugin');
    expect(projectE2e.root).toEqual('my-plugin-e2e');
  });

  describe('asset paths', () => {
    it('should generate normalized asset paths for plugin in monorepo', async () => {
      await pluginGenerator(
        tree,
        getSchema({
          directory: 'my-plugin',
        })
      );
      const project = readProjectConfiguration(tree, 'my-plugin');
      const assets = project.targets.build.options.assets;
      expect(assets).toEqual([
        'my-plugin/*.md',
        {
          input: './my-plugin/src',
          glob: '**/!(*.ts)',
          output: './src',
        },
        {
          input: './my-plugin/src',
          glob: '**/*.d.ts',
          output: './src',
        },
        {
          input: './my-plugin',
          glob: 'generators.json',
          output: '.',
        },
        {
          input: './my-plugin',
          glob: 'executors.json',
          output: '.',
        },
      ]);
    });

    it('should generate normalized asset paths for plugin in standalone workspace', async () => {
      await pluginGenerator(
        tree,
        getSchema({
          name: 'my-plugin',
          directory: '.',
        })
      );
      const project = readProjectConfiguration(tree, 'my-plugin');
      const assets = project.targets.build.options.assets;
      expect(assets).toEqual([
        '*.md',
        {
          input: './src',
          glob: '**/!(*.ts)',
          output: './src',
        },
        {
          input: './src',
          glob: '**/*.d.ts',
          output: './src',
        },
        {
          input: '.',
          glob: 'generators.json',
          output: '.',
        },
        {
          input: '.',
          glob: 'executors.json',
          output: '.',
        },
      ]);
    });
  });

  describe('--unitTestRunner', () => {
    describe('none', () => {
      it('should not generate test files', async () => {
        await pluginGenerator(
          tree,
          getSchema({
            directory: 'my-plugin',
            unitTestRunner: 'none',
          })
        );

        ['my-plugin/jest.config.cts'].forEach((path) =>
          expect(tree.exists(path)).toBeFalsy()
        );

        ['my-plugin/vite.config.ts'].forEach((path) =>
          expect(tree.exists(path)).toBeFalsy()
        );

        expect(
          readProjectConfiguration(tree, 'my-plugin').targets.test
        ).not.toBeDefined();
      });
    });

    describe('jest', () => {
      it('should generate test files with jest.config.cts', async () => {
        await pluginGenerator(
          tree,
          getSchema({
            directory: 'my-plugin',
            unitTestRunner: 'jest',
          })
        );

        expect(tree.exists('my-plugin/jest.config.cts')).toBeTruthy();
        expect(tree.read('my-plugin/jest.config.cts', 'utf-8'))
          .toMatchInlineSnapshot(`
          "module.exports = {
            displayName: 'my-plugin',
            preset: '../jest.preset.js',
            testEnvironment: 'node',
            transform: {
              '^.+\\\\.[tj]s$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.spec.json' }],
            },
            moduleFileExtensions: ['ts', 'js', 'html'],
            coverageDirectory: '../coverage/my-plugin',
            passWithNoTests: true,
          };
          "
        `);
        expect(tree.exists('my-plugin/.spec.swcrc')).toBeFalsy();

        // The test target comes from the inferred `@nx/jest/plugin`.
        const projectTargets = readProjectConfiguration(
          tree,
          'my-plugin'
        ).targets;

        expect(projectTargets.test).toBeUndefined();
        expect(
          readJson(tree, 'nx.json').plugins.map((p) => p.plugin ?? p)
        ).toContain('@nx/jest/plugin');
      });
    });

    describe('vitest', () => {
      it('should generate test files with vitest.config.mts', async () => {
        await pluginGenerator(
          tree,
          getSchema({
            directory: 'my-plugin',
            unitTestRunner: 'vitest',
          })
        );

        expect(tree.exists('my-plugin/vite.config.ts')).toBeFalsy();
        ['my-plugin/vitest.config.mts'].forEach((path) =>
          expect(tree.exists(path)).toBeTruthy()
        );

        // The test target comes from the inferred `@nx/vitest` plugin.
        const projectTargets = readProjectConfiguration(
          tree,
          'my-plugin'
        ).targets;

        expect(projectTargets.test).toBeUndefined();
        expect(
          readJson(tree, 'nx.json').plugins.map((p) => p.plugin ?? p)
        ).toContain('@nx/vitest');
      });
    });
  });

  describe('--compiler', () => {
    it('should specify tsc as compiler', async () => {
      await pluginGenerator(
        tree,
        getSchema({
          compiler: 'tsc',
        })
      );

      const { build } = readProjectConfiguration(tree, 'my-plugin').targets;

      expect(build.executor).toEqual('@nx/js:tsc');
    });

    it('should specify swc as compiler', async () => {
      await pluginGenerator(
        tree,
        getSchema({
          compiler: 'swc',
        })
      );

      const { build } = readProjectConfiguration(tree, 'my-plugin').targets;

      expect(build.executor).toEqual('@nx/js:swc');
    });
  });

  describe('--importPath', () => {
    it('should use the workspace npmScope by default for the package.json', async () => {
      await pluginGenerator(tree, getSchema());

      const { root } = readProjectConfiguration(tree, 'my-plugin');
      const { name } = readJson<PackageJson>(
        tree,
        joinPathFragments(root, 'package.json')
      );

      expect(name).toEqual('@proj/my-plugin');
    });

    it('should correctly setup npmScope less workspaces', async () => {
      updateJson(tree, 'package.json', (j) => {
        j.name = 'source';
        return j;
      });

      await pluginGenerator(tree, getSchema());

      const { root } = readProjectConfiguration(tree, 'my-plugin');
      const { name } = readJson<PackageJson>(
        tree,
        joinPathFragments(root, 'package.json')
      );

      expect(name).toEqual('my-plugin');
    });

    it('should use importPath as the package.json name', async () => {
      await pluginGenerator(
        tree,
        getSchema({ importPath: '@my-company/my-plugin' })
      );

      const { root } = readProjectConfiguration(tree, 'my-plugin');
      const { name } = readJson<PackageJson>(
        tree,
        joinPathFragments(root, 'package.json')
      );

      expect(name).toEqual('@my-company/my-plugin');
    });
  });

  describe('--e2eTestRunner', () => {
    it('should allow the e2e project to be skipped', async () => {
      await pluginGenerator(tree, getSchema({ e2eTestRunner: 'none' }));
      const projects = getProjects(tree);
      expect(projects.has('my-plugin-e2e')).toBe(false);
    });

    it('should generate e2e project with jest', async () => {
      await pluginGenerator(tree, getSchema({ e2eTestRunner: 'jest' }));
      const projects = getProjects(tree);
      expect(projects.has('my-plugin-e2e')).toBe(true);
      const e2eProject = projects.get('my-plugin-e2e');
      expect(e2eProject.targets.e2e).toMatchObject({ dependsOn: ['^build'] });
    });

    it('should generate e2e project with vitest', async () => {
      await pluginGenerator(tree, getSchema({ e2eTestRunner: 'vitest' }));
      const projects = getProjects(tree);
      expect(projects.has('my-plugin-e2e')).toBe(true);
      const e2eProject = projects.get('my-plugin-e2e');
      expect(e2eProject.targets.e2e).toMatchObject({ dependsOn: ['^build'] });
    });
  });

  describe('TS solution setup', () => {
    beforeEach(() => {
      tree = createTreeWithEmptyWorkspace();
      tree.write('.gitignore', '');
      updateJson(tree, 'package.json', (json) => {
        json.workspaces = ['packages/*'];
        return json;
      });
      writeJson(tree, 'tsconfig.base.json', {
        compilerOptions: {
          composite: true,
          declaration: true,
          customConditions: ['@proj/source'],
        },
      });
      writeJson(tree, 'tsconfig.json', {
        extends: './tsconfig.base.json',
        files: [],
        references: [],
      });
    });

    it('should generate test files with jest.config.cts', async () => {
      await pluginGenerator(
        tree,
        getSchema({
          directory: 'my-plugin',
          unitTestRunner: 'jest',
          useProjectJson: false,
        })
      );

      expect(tree.exists('my-plugin/jest.config.cts')).toBeTruthy();
      expect(tree.read('my-plugin/jest.config.cts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "/* eslint-disable */
        const { readFileSync } = require('fs');

        // Reading the SWC compilation config for the spec files
        const swcJestConfig = JSON.parse(readFileSync(\`\${__dirname}/.spec.swcrc\`, 'utf-8'));

        // Disable .swcrc look-up by SWC core because we're passing in swcJestConfig ourselves
        swcJestConfig.swcrc = false;

        module.exports = {
          displayName: '@proj/my-plugin',
          preset: '../jest.preset.js',
          testEnvironment: 'node',
          transform: {
            '^.+\\\\.[tj]s$': ['@swc/jest', swcJestConfig],
          },
          moduleFileExtensions: ['ts', 'js', 'html'],
          coverageDirectory: 'test-output/jest/coverage',
          passWithNoTests: true,
        };
        "
      `);
      expect(tree.exists('my-plugin/.spec.swcrc')).toBeTruthy();
      expect(tree.read('my-plugin/.spec.swcrc', 'utf-8'))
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

      // The test target comes from the inferred `@nx/jest/plugin`.
      const projectTargets = readProjectConfiguration(
        tree,
        '@proj/my-plugin'
      ).targets;

      expect(projectTargets.test).toBeUndefined();
      expect(
        readJson(tree, 'nx.json').plugins.map((p) => p.plugin ?? p)
      ).toContain('@nx/jest/plugin');
    });

    it('should add project references when using TS solution', async () => {
      await pluginGenerator(
        tree,
        getSchema({
          e2eTestRunner: 'jest',
        })
      );

      expect(readJson(tree, 'tsconfig.json').references).toMatchInlineSnapshot(`
        [
          {
            "path": "./my-plugin",
          },
          {
            "path": "./my-plugin-e2e",
          },
        ]
      `);
      expect(readJson(tree, 'my-plugin/package.json')).toMatchInlineSnapshot(`
        {
          "dependencies": {
            "tslib": "^2.3.0",
          },
          "exports": {
            ".": {
              "@proj/source": "./src/index.ts",
              "default": "./dist/index.js",
              "import": "./dist/index.js",
              "types": "./dist/index.d.ts",
            },
            "./package.json": "./package.json",
          },
          "main": "./dist/index.js",
          "module": "./dist/index.js",
          "name": "@proj/my-plugin",
          "type": "commonjs",
          "types": "./dist/index.d.ts",
          "version": "0.0.1",
        }
      `);
      expect(readJson(tree, 'my-plugin/tsconfig.json')).toMatchInlineSnapshot(`
        {
          "extends": "../tsconfig.base.json",
          "files": [],
          "include": [],
          "references": [
            {
              "path": "./tsconfig.lib.json",
            },
            {
              "path": "./tsconfig.spec.json",
            },
          ],
        }
      `);
      expect(readJson(tree, 'my-plugin/tsconfig.lib.json'))
        .toMatchInlineSnapshot(`
        {
          "compilerOptions": {
            "emitDeclarationOnly": false,
            "module": "nodenext",
            "moduleResolution": "nodenext",
            "outDir": "dist",
            "rootDir": "src",
            "tsBuildInfoFile": "dist/tsconfig.lib.tsbuildinfo",
            "types": [
              "node",
            ],
          },
          "exclude": [
            "jest.config.ts",
            "jest.config.cts",
            "src/**/*.spec.ts",
            "src/**/*.test.ts",
          ],
          "extends": "../tsconfig.base.json",
          "include": [
            "src/**/*.ts",
          ],
          "references": [],
        }
      `);
      expect(readJson(tree, 'my-plugin/tsconfig.spec.json'))
        .toMatchInlineSnapshot(`
        {
          "compilerOptions": {
            "module": "nodenext",
            "moduleResolution": "nodenext",
            "outDir": "./out-tsc/jest",
            "types": [
              "jest",
              "node",
            ],
          },
          "extends": "../tsconfig.base.json",
          "include": [
            "jest.config.ts",
            "jest.config.cts",
            "src/**/*.test.ts",
            "src/**/*.spec.ts",
            "src/**/*.d.ts",
          ],
          "references": [
            {
              "path": "./tsconfig.lib.json",
            },
          ],
        }
      `);
    });

    it('should not set the custom condition in exports when it does not exist in tsconfig.base.json', async () => {
      updateJson(tree, 'tsconfig.base.json', (json) => {
        delete json.compilerOptions.customConditions;
        return json;
      });

      await pluginGenerator(
        tree,
        getSchema({
          e2eTestRunner: 'jest',
          skipFormat: true,
        })
      );

      expect(
        readJson(tree, 'my-plugin/package.json').exports['.']
      ).not.toHaveProperty('development');
    });

    it('should set "nx.name" in package.json when the user provides a name that is different than the package name and "useProjectJson" is "false"', async () => {
      await pluginGenerator(tree, {
        directory: 'my-plugin',
        name: 'my-plugin', // import path contains the npm scope, so it would be different
        useProjectJson: false,
        skipFormat: true,
      });

      expect(readJson(tree, 'my-plugin/package.json').nx.name).toBe(
        'my-plugin'
      );
    });

    it('should not set "nx.name" in package.json when the provided name matches the package name', async () => {
      await pluginGenerator(tree, {
        directory: 'my-plugin',
        name: '@proj/my-plugin',
        useProjectJson: false,
        skipFormat: true,
      });

      expect(readJson(tree, 'my-plugin/package.json').nx.name).toBeUndefined();
    });

    it('should not set "nx" in package.json when "useProjectJson" is "true"', async () => {
      await pluginGenerator(tree, {
        directory: 'my-plugin',
        name: '@proj/my-plugin',
        useProjectJson: true,
        skipFormat: true,
      });

      expect(readJson(tree, 'my-plugin/package.json').nx).toBeUndefined();
    });

    it('should not set "nx.name" in package.json when the user does not provide a name', async () => {
      await pluginGenerator(tree, {
        directory: 'my-plugin',
        useProjectJson: false,
        skipFormat: true,
      });

      expect(readJson(tree, 'my-plugin/package.json').nx.name).toBeUndefined();
    });
  });
});
