import * as devkit from '@nx/devkit/generators';
import type { MockInstance } from 'vitest';
import {
  getProjects,
  readJson,
  readProjectConfiguration,
  updateJson,
  writeJson,
  type Tree,
} from '@nx/devkit/generators';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { libraryGenerator } from './library';

const realNodeVersion = process.versions.node;
const setNodeVersion = (version: string) =>
  Object.defineProperty(process.versions, 'node', {
    value: version,
    configurable: true,
  });

describe('lib', () => {
  let tree: Tree;

  // the generated jest setup can't load @nestjs/testing 12, so jest needs Nest <= 11
  const useNest11 = () =>
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = { ...json.dependencies, '@nestjs/core': '^11.0.0' };
      return json;
    });
  let envBackup: string | undefined;

  beforeEach(() => {
    envBackup = process.env.ESLINT_USE_FLAT_CONFIG;
    delete process.env.ESLINT_USE_FLAT_CONFIG;
    tree = createTreeWithEmptyWorkspace();
    vi.clearAllMocks();
  });

  afterEach(() => {
    if (envBackup === undefined) {
      delete process.env.ESLINT_USE_FLAT_CONFIG;
    } else {
      process.env.ESLINT_USE_FLAT_CONFIG = envBackup;
    }
  });

  describe('not nested', () => {
    it('should update project configuration', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
      });

      const config = readProjectConfiguration(tree, 'my-lib');
      expect(config).toMatchInlineSnapshot(`
        {
          "$schema": "../node_modules/nx/schemas/project-schema.json",
          "name": "my-lib",
          "projectType": "library",
          "root": "my-lib",
          "sourceRoot": "my-lib/src",
          "tags": [],
          "targets": {},
        }
      `);
    });

    it('should include a controller', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
        controller: true,
      });

      expect(tree.exists(`my-lib/src/lib/my-lib.controller.ts`)).toBeTruthy();
    });

    it('should include a service', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
        service: true,
      });

      expect(tree.exists(`my-lib/src/lib/my-lib.service.ts`)).toBeTruthy();
    });

    it('should add the @Global decorator', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
        global: true,
      });

      expect(
        tree.read(`my-lib/src/lib/my-lib.module.ts`, 'utf-8')
      ).toMatchSnapshot();
    });

    it('should remove the default file from @nx/node:lib', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
        global: true,
      });

      expect(tree.exists(`my-lib/src/lib/my-lib.spec.ts`)).toBeFalsy();
      expect(tree.exists(`my-lib/src/lib/my-lib.ts`)).toBeFalsy();
    });

    it('should provide the controller and service', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
        controller: true,
        service: true,
      });

      expect(
        tree.read(`my-lib/src/lib/my-lib.module.ts`, 'utf-8')
      ).toMatchSnapshot();
      expect(
        tree.read(`my-lib/src/lib/my-lib.controller.ts`, 'utf-8')
      ).toMatchSnapshot();
      expect(tree.read(`my-lib/src/index.ts`, 'utf-8')).toMatchSnapshot();
    });

    it('should update tags', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
        tags: 'one,two',
      });

      const projects = Object.fromEntries(getProjects(tree));
      expect(projects).toEqual({
        ['my-lib']: expect.objectContaining({
          tags: ['one', 'two'],
        }),
      });
    });

    it('should update root tsconfig.json', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
      });

      const tsconfigJson = readJson(tree, '/tsconfig.base.json');
      expect(tsconfigJson.compilerOptions.paths[`@proj/my-lib`]).toEqual([
        `./my-lib/src/index.ts`,
      ]);
    });

    it('should create a local tsconfig.json', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
      });

      const tsconfigJson = readJson(tree, `my-lib/tsconfig.json`);
      expect(tsconfigJson).toMatchSnapshot();
    });

    it('should extend the local tsconfig.json with tsconfig.spec.json', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
      });

      const tsconfigJson = readJson(tree, `my-lib/tsconfig.spec.json`);
      expect(tsconfigJson.extends).toEqual('./tsconfig.json');
    });

    it('should extend the local tsconfig.json with tsconfig.lib.json', async () => {
      useNest11();
      await libraryGenerator(tree, {
        directory: 'my-lib',
      });

      const tsconfigJson = readJson(tree, `my-lib/tsconfig.lib.json`);
      expect(tsconfigJson.extends).toEqual('./tsconfig.json');
      expect(tsconfigJson.exclude).toEqual([
        'jest.config.ts',
        'jest.config.cts',
        'src/**/*.spec.ts',
        'src/**/*.test.ts',
      ]);
    });

    it('should generate files', async () => {
      useNest11();
      await libraryGenerator(tree, {
        linter: 'eslint',
        directory: 'my-lib',
      });

      expect(tree.exists(`my-lib/jest.config.cts`)).toBeTruthy();
      expect(tree.exists(`my-lib/src/index.ts`)).toBeTruthy();
      expect(tree.exists(`my-lib/src/lib/my-lib.spec.ts`)).toBeFalsy();
      expect(tree.exists(`my-lib/eslint.config.mjs`)).toBeTruthy();
    });

    it('should generate the .eslintrc.json file (eslintrc)', async () => {
      useNest11();
      process.env.ESLINT_USE_FLAT_CONFIG = 'false';
      await libraryGenerator(tree, {
        linter: 'eslint',
        directory: 'my-lib',
      });

      expect(readJson(tree, `my-lib/.eslintrc.json`)).toMatchSnapshot();
    });
  });

  describe('nested', () => {
    it('should update tags', async () => {
      await libraryGenerator(tree, {
        directory: 'my-dir/my-lib',
        tags: 'one,two',
      });

      const projects = Object.fromEntries(getProjects(tree));
      expect(projects).toEqual({
        [`my-lib`]: expect.objectContaining({
          tags: ['one', 'two'],
        }),
      });
    });

    it('should generate files', async () => {
      useNest11();
      await libraryGenerator(tree, {
        linter: 'eslint',
        directory: 'my-dir/my-lib',
      });

      expect(tree.exists(`my-dir/my-lib/jest.config.cts`)).toBeTruthy();
      expect(tree.exists(`my-dir/my-lib/src/index.ts`)).toBeTruthy();
      expect(tree.exists(`my-dir/my-lib/src/lib/my-lib.spec.ts`)).toBeFalsy();
    });

    it('should update tsconfig.json', async () => {
      await libraryGenerator(tree, {
        directory: 'my-dir/my-lib',
      });

      const tsconfigJson = readJson(tree, '/tsconfig.base.json');
      expect(tsconfigJson.compilerOptions.paths[`@proj/my-lib`]).toEqual([
        `./my-dir/my-lib/src/index.ts`,
      ]);
      expect(tsconfigJson.compilerOptions.paths[`my-lib/*`]).toBeUndefined();
    });

    it('should create a local tsconfig.json', async () => {
      await libraryGenerator(tree, {
        directory: 'my-dir/my-lib',
      });

      expect(readJson(tree, `my-dir/my-lib/tsconfig.json`)).toMatchSnapshot();
    });
  });

  describe('--strict', () => {
    it('should update the projects tsconfig with strict true', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
        strict: true,
      });

      const tsConfig = readJson(tree, `/my-lib/tsconfig.lib.json`);
      expect(tsConfig.compilerOptions.strictNullChecks).toBeTruthy();
      expect(tsConfig.compilerOptions.noImplicitAny).toBeTruthy();
      expect(tsConfig.compilerOptions.strictBindCallApply).toBeTruthy();
      expect(
        tsConfig.compilerOptions.forceConsistentCasingInFileNames
      ).toBeTruthy();
      expect(tsConfig.compilerOptions.noFallthroughCasesInSwitch).toBeTruthy();
    });
  });

  describe('--unit-test-runner none', () => {
    it('should not generate test configuration', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
        unitTestRunner: 'none',
      });

      expect(tree.exists(`my-lib/tsconfig.spec.json`)).toBeFalsy();
      expect(tree.exists(`my-lib/jest.config.cts`)).toBeFalsy();
      expect(tree.exists(`my-lib/lib/my-lib.spec.ts`)).toBeFalsy();
      expect(readJson(tree, `my-lib/tsconfig.json`)).toMatchSnapshot();
    });
  });

  describe('--unit-test-runner vitest', () => {
    it('should generate a vitest configuration', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
        unitTestRunner: 'vitest',
      });

      expect(tree.exists('my-lib/vitest.config.mts')).toBeTruthy();
      expect(tree.exists('my-lib/jest.config.cts')).toBeFalsy();
      expect(
        readJson(tree, 'my-lib/tsconfig.spec.json').compilerOptions.types
      ).toContain('vitest/globals');
    });

    // A library without a controller or service has no spec at all, since
    // `deleteFiles` drops the one @nx/js:library generates.
    it('should pass with no tests', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
        unitTestRunner: 'vitest',
      });

      expect(tree.read('my-lib/vitest.config.mts', 'utf-8')).toContain(
        'passWithNoTests: true'
      );
    });

    it('should generate controller and service specs', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
        unitTestRunner: 'vitest',
        controller: true,
        service: true,
      });

      expect(
        tree.exists('my-lib/src/lib/my-lib.controller.spec.ts')
      ).toBeTruthy();
      expect(tree.exists('my-lib/src/lib/my-lib.service.spec.ts')).toBeTruthy();
    });
  });

  describe('publishable package', () => {
    it('should update package.json', async () => {
      const importPath = `@proj/myLib`;

      await libraryGenerator(tree, {
        directory: 'my-lib',
        publishable: true,
        importPath,
      });

      const packageJson = readJson(tree, `my-lib/package.json`);
      expect(packageJson.name).toEqual(importPath);
    });
  });

  describe('compiler options target', () => {
    it('should set target to es6 in tsconfig.lib.json by default', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
      });

      const tsconfigJson = readJson(tree, `my-lib/tsconfig.lib.json`);
      expect(tsconfigJson.compilerOptions.target).toEqual('es6');
    });

    it('should set target to es2021 in tsconfig.lib.json', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
        target: 'es2021',
      });

      const tsconfigJson = readJson(tree, `my-lib/tsconfig.lib.json`);
      expect(tsconfigJson.compilerOptions.target).toEqual('es2021');
    });

    it('should enable decorators in tsconfig.lib.json for NestJS support', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
      });

      const tsconfigJson = readJson(tree, `my-lib/tsconfig.lib.json`);
      expect(tsconfigJson.compilerOptions.experimentalDecorators).toBe(true);
      expect(tsconfigJson.compilerOptions.emitDecoratorMetadata).toBe(true);
    });
  });

  describe('--skipFormat', () => {
    let formatFilesSpy: MockInstance;

    beforeEach(() => {
      formatFilesSpy = vi
        .spyOn(devkit, 'formatFiles')
        .mockImplementation(() => Promise.resolve());
    });

    afterAll(() => {
      vi.restoreAllMocks();
    });

    it('should format files by default', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
      });

      expect(formatFilesSpy).toHaveBeenCalled();
    });

    it('should not format files when --skipFormat=true', async () => {
      await libraryGenerator(tree, {
        directory: 'my-lib',
        skipFormat: true,
      });

      expect(formatFilesSpy).not.toHaveBeenCalled();
    });
  });

  describe('unit test runner', () => {
    it('should default to vitest on Nest 12', async () => {
      await libraryGenerator(tree, { directory: 'my-lib' });

      expect(tree.exists(`${'my-lib'}/vitest.config.mts`)).toBeTruthy();
      expect(tree.exists(`${'my-lib'}/jest.config.cts`)).toBeFalsy();
    });

    afterEach(() => setNodeVersion(realNodeVersion));

    it('should throw for jest on Nest 12 below Node 24.9', async () => {
      setNodeVersion('22.12.0');

      await expect(
        libraryGenerator(tree, { directory: 'my-lib', unitTestRunner: 'jest' })
      ).rejects.toThrow(/requires Node\.js 24\.9\.0 or later/);
    });

    it('should set up jest for Nest 12 on Node 24.9+', async () => {
      setNodeVersion('24.9.0');

      await libraryGenerator(tree, {
        directory: 'my-lib',
        unitTestRunner: 'jest',
      });

      expect(tree.exists('my-lib/jest.config.cts')).toBeTruthy();
      expect(
        readProjectConfiguration(tree, 'my-lib').targets.test.options.env
      ).toEqual({ '...': true, NODE_OPTIONS: '--experimental-vm-modules' });
    });

    it('should default to jest on Nest 11', async () => {
      useNest11();

      await libraryGenerator(tree, { directory: 'my-lib' });

      expect(tree.exists(`${'my-lib'}/jest.config.cts`)).toBeTruthy();
      expect(tree.exists(`${'my-lib'}/vitest.config.mts`)).toBeFalsy();
    });
  });

  describe('--testEnvironment', () => {
    it('should set target jest testEnvironment to node by default', async () => {
      useNest11();
      await libraryGenerator(tree, {
        directory: 'my-lib',
      });

      expect(tree.read(`my-lib/jest.config.cts`, 'utf-8')).toMatchSnapshot();
    });

    it('should set target jest testEnvironment to jsdom', async () => {
      useNest11();
      await libraryGenerator(tree, {
        directory: 'my-lib',
        testEnvironment: 'jsdom',
      });

      expect(tree.read(`my-lib/jest.config.cts`, 'utf-8')).toMatchSnapshot();
    });
  });

  describe('TS solution setup', () => {
    beforeEach(() => {
      tree = createTreeWithEmptyWorkspace();
      updateJson(tree, 'package.json', (json) => {
        json.workspaces = ['packages/*', 'apps/*'];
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

    it('should add project references when using TS solution', async () => {
      await libraryGenerator(tree, {
        linter: 'eslint',
        directory: 'mylib',
        useProjectJson: false,
      });

      expect(readJson(tree, 'tsconfig.json').references).toMatchInlineSnapshot(`
        [
          {
            "path": "./mylib",
          },
        ]
      `);
      expect(readJson(tree, 'mylib/package.json')).toMatchInlineSnapshot(`
        {
          "dependencies": {},
          "exports": {
            ".": {
              "default": "./src/index.ts",
              "import": "./src/index.ts",
              "types": "./src/index.ts",
            },
            "./package.json": "./package.json",
          },
          "main": "./src/index.ts",
          "name": "@proj/mylib",
          "private": true,
          "types": "./src/index.ts",
          "version": "0.0.1",
        }
      `);
      expect(readJson(tree, 'mylib/tsconfig.json')).toMatchInlineSnapshot(`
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
      expect(readJson(tree, 'mylib/tsconfig.lib.json')).toMatchInlineSnapshot(`
        {
          "compilerOptions": {
            "emitDeclarationOnly": true,
            "emitDecoratorMetadata": true,
            "experimentalDecorators": true,
            "forceConsistentCasingInFileNames": true,
            "importHelpers": true,
            "module": "nodenext",
            "moduleResolution": "nodenext",
            "noFallthroughCasesInSwitch": true,
            "noImplicitAny": true,
            "noImplicitOverride": true,
            "noImplicitReturns": true,
            "outDir": "dist",
            "rootDir": "src",
            "strict": true,
            "strictBindCallApply": true,
            "strictNullChecks": true,
            "target": "es6",
            "tsBuildInfoFile": "dist/tsconfig.lib.tsbuildinfo",
            "types": [
              "node",
            ],
          },
          "exclude": [
            "vite.config.ts",
            "vite.config.mts",
            "vitest.config.ts",
            "vitest.config.mts",
            "src/**/*.test.ts",
            "src/**/*.spec.ts",
            "src/**/*.test.tsx",
            "src/**/*.spec.tsx",
            "src/**/*.test.js",
            "src/**/*.spec.js",
            "src/**/*.test.jsx",
            "src/**/*.spec.jsx",
          ],
          "extends": "../tsconfig.base.json",
          "include": [
            "src/**/*.ts",
          ],
          "references": [],
        }
      `);
      expect(readJson(tree, 'mylib/tsconfig.spec.json')).toMatchInlineSnapshot(`
        {
          "compilerOptions": {
            "forceConsistentCasingInFileNames": true,
            "importHelpers": true,
            "module": "nodenext",
            "moduleResolution": "nodenext",
            "noFallthroughCasesInSwitch": true,
            "noImplicitOverride": true,
            "noImplicitReturns": true,
            "outDir": "./out-tsc/vitest",
            "strict": true,
            "types": [
              "vitest/globals",
              "vitest/importMeta",
              "vite/client",
              "node",
              "vitest",
            ],
          },
          "extends": "../tsconfig.base.json",
          "include": [
            "vite.config.ts",
            "vite.config.mts",
            "vitest.config.ts",
            "vitest.config.mts",
            "src/**/*.test.ts",
            "src/**/*.spec.ts",
            "src/**/*.test.tsx",
            "src/**/*.spec.tsx",
            "src/**/*.test.js",
            "src/**/*.spec.js",
            "src/**/*.test.jsx",
            "src/**/*.spec.jsx",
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

    it('should create a correct package.json for buildable libraries', async () => {
      await libraryGenerator(tree, {
        linter: 'eslint',
        directory: 'mylib',
        useProjectJson: false,
        buildable: true,
        skipFormat: true,
      });

      expect(tree.read('mylib/package.json', 'utf-8')).toMatchInlineSnapshot(`
        "{
          "name": "@proj/mylib",
          "version": "0.0.1",
          "private": true,
          "main": "./dist/index.js",
          "module": "./dist/index.js",
          "types": "./dist/index.d.ts",
          "exports": {
            "./package.json": "./package.json",
            ".": {
              "@proj/source": "./src/index.ts",
              "types": "./dist/index.d.ts",
              "import": "./dist/index.js",
              "default": "./dist/index.js"
            }
          },
          "dependencies": {
            "tslib": "^2.3.0"
          }
        }
        "
      `);
    });

    it('should not set the custom condition in exports when it does not exist in tsconfig.base.json', async () => {
      updateJson(tree, 'tsconfig.base.json', (json) => {
        delete json.compilerOptions.customConditions;
        return json;
      });

      await libraryGenerator(tree, {
        directory: 'mylib',
        useProjectJson: false,
        buildable: true,
        skipFormat: true,
      });

      expect(
        readJson(tree, 'mylib/package.json').exports['.']
      ).not.toHaveProperty('development');
    });

    it('should set "nx.name" in package.json when the user provides a name that is different than the package name', async () => {
      await libraryGenerator(tree, {
        directory: 'mylib',
        name: 'my-lib', // import path contains the npm scope, so it would be different
        linter: 'none',
        unitTestRunner: 'none',
        useProjectJson: false,
        skipFormat: true,
      });

      expect(readJson(tree, 'mylib/package.json').nx).toStrictEqual({
        name: 'my-lib',
      });
    });

    it('should not set "nx.name" in package.json when the provided name matches the package name', async () => {
      await libraryGenerator(tree, {
        directory: 'mylib',
        name: '@proj/my-lib',
        linter: 'none',
        unitTestRunner: 'none',
        useProjectJson: false,
        skipFormat: true,
      });

      expect(readJson(tree, 'mylib/package.json').nx).toBeUndefined();
    });

    it('should not set "nx.name" in package.json when the user does not provide a name', async () => {
      await libraryGenerator(tree, {
        directory: 'mylib',
        linter: 'none',
        unitTestRunner: 'none',
        useProjectJson: false,
        skipFormat: true,
      });

      expect(readJson(tree, 'mylib/package.json').nx).toBeUndefined();
    });

    it('should generate project.json if useProjectJson is true', async () => {
      await libraryGenerator(tree, {
        linter: 'eslint',
        directory: 'mylib',
        useProjectJson: true,
        skipFormat: true,
      });

      expect(tree.exists('mylib/project.json')).toBeTruthy();
      expect(readProjectConfiguration(tree, '@proj/mylib'))
        .toMatchInlineSnapshot(`
        {
          "$schema": "../node_modules/nx/schemas/project-schema.json",
          "name": "@proj/mylib",
          "projectType": "library",
          "root": "mylib",
          "sourceRoot": "mylib/src",
          "tags": [],
          "targets": {},
        }
      `);
      expect(readJson(tree, 'mylib/package.json').nx).toBeUndefined();
    });
  });

  describe('non-TS solution setup', () => {
    beforeEach(() => {
      // Create a workspace without TS solution setup
      tree = createTreeWithEmptyWorkspace();
      // Remove workspaces to disable package manager workspaces
      updateJson(tree, 'package.json', (json) => {
        delete json.workspaces;
        return json;
      });
      // Remove tsconfig.json to prevent TS solution detection
      tree.delete('tsconfig.json');
      // Create tsconfig.base.json without composite (non-TS solution)
      writeJson(tree, 'tsconfig.base.json', {
        compilerOptions: {
          target: 'es2015',
          module: 'commonjs',
        },
      });
    });

    it('should add build target with correct output path for buildable libraries', async () => {
      await libraryGenerator(tree, {
        directory: 'mylib',
        buildable: true,
        unitTestRunner: 'none',
        linter: 'none',
        skipFormat: true,
      });

      const project = readProjectConfiguration(tree, 'mylib');
      expect(project.targets?.build).toBeDefined();
      expect(project.targets?.build?.executor).toBe('@nx/js:tsc');
      expect(project.targets?.build?.options?.outputPath).toBe('dist/mylib');
    });

    it('should add build target with correct output path for publishable libraries', async () => {
      await libraryGenerator(tree, {
        directory: 'mylib',
        publishable: true,
        importPath: '@proj/mylib',
        unitTestRunner: 'none',
        linter: 'none',
        skipFormat: true,
      });

      const project = readProjectConfiguration(tree, 'mylib');
      expect(project.targets?.build).toBeDefined();
      expect(project.targets?.build?.executor).toBe('@nx/js:tsc');
      expect(project.targets?.build?.options?.outputPath).toBe('dist/mylib');
    });
  });
});
