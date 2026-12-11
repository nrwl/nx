import '@nx/devkit/internal-testing-utils/mock-project-graph';

import {
  getProjects,
  NxJsonConfiguration,
  ProjectGraph,
  readJson,
  readNxJson,
  readProjectConfiguration,
  Tree,
  updateJson,
  updateNxJson,
  writeJson,
} from '@nx/devkit';
import { withPnpm } from '@nx/devkit/internal-testing-utils';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { backwardCompatibleVersions } from '../../utils/backward-compatible-versions';
import { createApp } from '../../utils/nx-devkit/testing';
import { UnitTestRunner } from '../../utils/test-runners';
import {
  angularDevkitVersion,
  angularVersion,
  lessVersion,
} from '../../utils/versions';
import { generateTestApplication, generateTestLibrary } from '../utils/testing';
import { Schema } from './schema';

let projectGraph: ProjectGraph;
vi.mock('@nx/devkit', async () => {
  return {
    ...(await vi.importActual<any>('@nx/devkit')),
    createProjectGraphAsync: vi.fn().mockImplementation(() => projectGraph),
  };
});

function readTargets(tree: Tree, projectName: string) {
  const { targets } = readProjectConfiguration(tree, projectName);
  if (!targets) {
    throw new Error(`Project "${projectName}" has no targets.`);
  }
  return targets;
}

function readGenerators(tree: Tree) {
  const { generators } = readJson<NxJsonConfiguration>(tree, 'nx.json');
  if (!generators) {
    throw new Error('nx.json has no generators.');
  }
  return generators;
}

type CheckedJson = {
  compilerOptions: { paths: Record<string, string[]>; outDir: string };
  dest: string;
  targets: { build: { outputs: string[] } };
};

type JsonValueCheck = {
  path: string;
  lookupFn: (json: CheckedJson) => unknown;
  expectedValue: unknown;
};

describe('lib', () => {
  let tree: Tree;
  let envBackup: string | undefined;

  async function runLibraryGeneratorWithOpts(opts: Partial<Schema> = {}) {
    await generateTestLibrary(tree, {
      directory: 'my-lib',
      publishable: false,
      buildable: false,
      linter: 'eslint',
      skipFormat: true,
      unitTestRunner: UnitTestRunner.Jest,
      strict: true,
      standalone: false,
      ...opts,
    });
  }

  // Buildable libraries use ng-packagr below Angular 22.3.
  function setAngularCoreVersion(version: string) {
    updateJson(tree, 'package.json', (json) => ({
      ...json,
      dependencies: { ...json.dependencies, '@angular/core': version },
    }));
  }

  beforeEach(() => {
    envBackup = process.env.ESLINT_USE_FLAT_CONFIG;
    delete process.env.ESLINT_USE_FLAT_CONFIG;
    tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });

    projectGraph = {
      dependencies: {},
      nodes: {},
    };
  });

  afterEach(() => {
    if (envBackup === undefined) {
      delete process.env.ESLINT_USE_FLAT_CONFIG;
    } else {
      process.env.ESLINT_USE_FLAT_CONFIG = envBackup;
    }
  });

  describe('pnpm 11 build scripts', () => {
    it('should record the decisions @angular/build pulls in for a buildable library', async () => {
      await withPnpm(tree, '11.2.2', () =>
        runLibraryGeneratorWithOpts({
          buildable: true,
          unitTestRunner: UnitTestRunner.None,
          linter: 'none',
        })
      );

      const pnpmWorkspace = tree.read('pnpm-workspace.yaml', 'utf-8');
      expect(pnpmWorkspace).toMatch(/['"]?esbuild['"]?: false/);
      expect(pnpmWorkspace).toMatch(/['"]@parcel\/watcher['"]: false/);
    });

    it('should record the decisions @angular/build pulls in for a vitest library', async () => {
      await withPnpm(tree, '11.2.2', () =>
        runLibraryGeneratorWithOpts({
          unitTestRunner: UnitTestRunner.VitestAnalog,
          linter: 'none',
        })
      );

      const pnpmWorkspace = tree.read('pnpm-workspace.yaml', 'utf-8');
      expect(pnpmWorkspace).toMatch(/['"]?esbuild['"]?: false/);
      expect(pnpmWorkspace).toMatch(/['"]?lmdb['"]?: false/);
      expect(pnpmWorkspace).toMatch(/['"]?msgpackr-extract['"]?: false/);
      expect(pnpmWorkspace).toMatch(/['"]@parcel\/watcher['"]: false/);
    });
  });

  it('should run the library generator without erroring if the directory has a trailing slash', async () => {
    // ACT & ASSERT
    await expect(
      runLibraryGeneratorWithOpts({
        directory: 'mylib/shared/',
        name: 'my-lib',
      })
    ).resolves.not.toThrow();
  });

  it('should add angular dependencies', async () => {
    // ACT
    await runLibraryGeneratorWithOpts();

    // ASSERT
    const { dependencies, devDependencies } = readJson(tree, 'package.json');

    expect(dependencies['@angular/common']).toBe(angularVersion);
    expect(dependencies['@angular/compiler']).toBe(angularVersion);
    expect(dependencies['@angular/core']).toBe(angularVersion);
    expect(dependencies['@angular/platform-browser']).toBe(angularVersion);
    expect(dependencies['@angular/router']).toBe(angularVersion);
    expect(dependencies['rxjs']).toBeDefined();
    expect(dependencies['tslib']).toBeDefined();
    expect(devDependencies['@angular/cli']).toBe(angularDevkitVersion);
    expect(devDependencies['@angular/compiler-cli']).toBe(angularVersion);
    expect(devDependencies['@angular/language-service']).toBe(angularVersion);

    // @angular/build should no be installed unless using vitest, as no other
    // task requires it
    expect(devDependencies['@angular/build']).toBeUndefined();
    // codelyzer should no longer be there by default
    expect(devDependencies['codelyzer']).toBeUndefined();
    // zone.js should not be installed by default
    expect(dependencies['zone.js']).toBeUndefined();
  });

  it('should add @angular/build when using vitest-angular', async () => {
    await runLibraryGeneratorWithOpts({
      unitTestRunner: UnitTestRunner.VitestAngular,
      buildable: true,
    });

    const { devDependencies } = readJson(tree, 'package.json');
    expect(devDependencies['@angular/build']).toBe(angularDevkitVersion);
  });

  it('should setup vitest-angular test target with watch mode disabled', async () => {
    await runLibraryGeneratorWithOpts({
      unitTestRunner: UnitTestRunner.VitestAngular,
      buildable: true,
    });

    const project = readProjectConfiguration(tree, 'my-lib');
    expect(project.targets?.test).toStrictEqual({
      executor: '@nx/angular:unit-test',
      options: {
        watch: false,
      },
    });
  });

  it('should not touch the package.json when run with `--skipPackageJson`', async () => {
    let initialPackageJson;
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {};
      json.devDependencies = {};
      initialPackageJson = json;

      return json;
    });

    await runLibraryGeneratorWithOpts({ skipPackageJson: true });

    const packageJson = readJson(tree, 'package.json');
    expect(packageJson).toEqual(initialPackageJson);
  });

  describe('not nested', () => {
    it('should update ng-package.json', async () => {
      setAngularCoreVersion('~22.2.0');

      // ACT
      await runLibraryGeneratorWithOpts({
        publishable: true,
        importPath: '@myorg/lib',
      });

      // ASSERT
      let ngPackage = readJson(tree, 'my-lib/ng-package.json');

      expect(ngPackage.dest).toEqual('../dist/my-lib');
    });

    it('should update ng-package.json $schema to the correct folder', async () => {
      setAngularCoreVersion('~22.2.0');

      // ACT
      await runLibraryGeneratorWithOpts({
        publishable: true,
        importPath: '@myorg/lib',
      });

      // ASSERT
      let ngPackage = readJson(tree, 'my-lib/ng-package.json');

      expect(ngPackage.$schema).toEqual(
        '../node_modules/ng-packagr/ng-package.schema.json'
      );
    });

    it('should not update package.json by default', async () => {
      // ACT
      await runLibraryGeneratorWithOpts();

      // ASSERT
      const packageJson = readJson(tree, '/package.json');
      expect(packageJson.devDependencies['ng-packagr']).toBeUndefined();
      expect(packageJson.devDependencies['postcss']).toBeUndefined();
      expect(packageJson.devDependencies['autoprefixer']).toBeUndefined();
    });

    it('should update package.json when publishable', async () => {
      setAngularCoreVersion('~22.2.0');

      // ACT
      await runLibraryGeneratorWithOpts({
        publishable: true,
        importPath: '@myorg/lib',
      });

      // ASSERT
      const packageJson = readJson(tree, '/package.json');
      expect(packageJson.devDependencies['ng-packagr']).toBeDefined();
      expect(packageJson.devDependencies['postcss']).toBeDefined();
      expect(packageJson.devDependencies['autoprefixer']).toBeDefined();

      const libPackageJson = readJson(tree, 'my-lib/package.json');
      expect(libPackageJson.private).toBeUndefined();
    });

    it('should update package.json when buildable', async () => {
      setAngularCoreVersion('~22.2.0');

      // ACT
      await runLibraryGeneratorWithOpts({ buildable: true });

      // ASSERT
      const packageJson = readJson(tree, '/package.json');
      expect(packageJson.devDependencies['ng-packagr']).toBeDefined();
      expect(packageJson.devDependencies['postcss']).toBeDefined();
      expect(packageJson.devDependencies['autoprefixer']).toBeDefined();

      const libPackageJson = readJson(tree, 'my-lib/package.json');
      expect(libPackageJson.dependencies?.['tslib']).toBeFalsy();
      expect(libPackageJson.private).toBe(true);
    });

    // The CLI passes the schema default `skipModule: false` to standalone libraries too.
    it.each([
      {
        scenario: 'a standalone library',
        opts: { standalone: true, skipModule: false },
        peers: ['@angular/core'],
      },
      {
        scenario: 'a standalone library with routing',
        opts: { standalone: true, skipModule: false, routing: true },
        peers: ['@angular/core', '@angular/router'],
      },
      {
        scenario: 'an NgModule library',
        opts: { standalone: false },
        peers: ['@angular/common', '@angular/core'],
      },
      {
        scenario: 'an NgModule library without the module',
        opts: { standalone: false, skipModule: true },
        peers: ['@angular/core'],
      },
    ])(
      'should declare the Angular packages $scenario imports as peer dependencies',
      async ({ opts, peers }) => {
        await runLibraryGeneratorWithOpts({ buildable: true, ...opts });

        const { peerDependencies } = readJson(tree, 'my-lib/package.json');
        expect(Object.keys(peerDependencies).sort()).toEqual(peers);
      }
    );

    it('should build a buildable library with the library builder', async () => {
      await runLibraryGeneratorWithOpts({
        directory: 'my-dir/my-lib',
        buildable: true,
      });

      expect(readTargets(tree, 'my-lib').build).toStrictEqual({
        executor: '@nx/angular:library',
        outputs: ['{options.outputPath}'],
        options: {
          tsConfig: 'my-dir/my-lib/tsconfig.lib.json',
          outputPath: 'dist/my-dir/my-lib',
          compilationMode: 'full',
        },
        configurations: {
          production: {},
          development: { compilationMode: 'full', declarationMap: true },
        },
        defaultConfiguration: 'production',
      });
      const libPackageJson = readJson(tree, 'my-dir/my-lib/package.json');
      expect(libPackageJson.private).toBe(true);
      expect(libPackageJson.exports).toStrictEqual({ '.': './src/index.ts' });
      expect(
        readJson(tree, 'my-dir/my-lib/tsconfig.lib.json').compilerOptions
          .declarationMap
      ).toBeUndefined();
      expect(tree.exists('my-dir/my-lib/ng-package.json')).toBe(false);
      expect(tree.exists('my-dir/my-lib/tsconfig.lib.prod.json')).toBe(false);
      const { devDependencies } = readJson(tree, 'package.json');
      expect(devDependencies['@angular/build']).toBe(angularDevkitVersion);
      expect(devDependencies['ng-packagr']).toBeUndefined();
      expect(devDependencies['postcss']).toBeUndefined();
      expect(devDependencies['autoprefixer']).toBeUndefined();
      expect(devDependencies['less']).toBeUndefined();
    });

    it('should build a publishable library with the library builder in partial compilation mode', async () => {
      await runLibraryGeneratorWithOpts({
        publishable: true,
        importPath: '@myorg/lib',
      });

      const { build } = readTargets(tree, 'my-lib');
      expect(build.executor).toBe('@nx/angular:library');
      expect(build.options).toStrictEqual({
        tsConfig: 'my-lib/tsconfig.lib.json',
        outputPath: 'dist/my-lib',
        compilationMode: 'partial',
      });
      const libPackageJson = readJson(tree, 'my-lib/package.json');
      expect(libPackageJson.private).toBeUndefined();
      expect(libPackageJson.exports).toStrictEqual({ '.': './src/index.ts' });
    });

    it.each([
      {
        scenario: '@angular/build is declared below 22.3',
        devDependencies: { '@angular/build': '22.2.3' },
      },
      {
        scenario:
          'the declared @angular/build range allows versions below 22.3',
        devDependencies: { '@angular/build': '^22.3.0 || ~22.2.3' },
        installedAngularBuild: '22.2.3',
      },
      {
        scenario:
          'it would add @angular/build below 22.3, even with 22.3 installed',
        devDependencies: { '@angular-devkit/build-angular': '22.2.3' },
        installedAngularBuild: '22.3.0',
      },
    ])(
      'should build a buildable library with ng-packagr when $scenario',
      async ({ devDependencies, installedAngularBuild }) => {
        updateJson(tree, 'package.json', (json) => ({
          ...json,
          devDependencies: { ...json.devDependencies, ...devDependencies },
        }));
        if (installedAngularBuild) {
          writeJson(tree, 'node_modules/@angular/build/package.json', {
            name: '@angular/build',
            version: installedAngularBuild,
          });
        }

        await runLibraryGeneratorWithOpts({ buildable: true });

        expect(readTargets(tree, 'my-lib').build.executor).toBe(
          '@nx/angular:ng-packagr-lite'
        );
      }
    );

    it.each([
      {
        scenario: '@angular/build is not declared',
        angularBuild: undefined,
        executor: '@nx/angular:ng-packagr-lite',
      },
      {
        scenario: '@angular/build 22.3 is declared',
        angularBuild: '~22.3.0',
        executor: '@nx/angular:library',
      },
    ])(
      'should use $executor with --skipPackageJson when $scenario',
      async ({ angularBuild, executor }) => {
        if (angularBuild) {
          updateJson(tree, 'package.json', (json) => ({
            ...json,
            devDependencies: {
              ...json.devDependencies,
              '@angular/build': angularBuild,
            },
          }));
        }

        await runLibraryGeneratorWithOpts({
          buildable: true,
          skipPackageJson: true,
        });

        expect(readTargets(tree, 'my-lib').build.executor).toBe(executor);
      }
    );

    it('should build a buildable library with the library builder when the installed @angular/build satisfies its declared range', async () => {
      updateJson(tree, 'package.json', (json) => ({
        ...json,
        devDependencies: {
          ...json.devDependencies,
          '@angular/build': '^22.0.0',
        },
      }));
      writeJson(tree, 'node_modules/@angular/build/package.json', {
        name: '@angular/build',
        version: '22.3.0',
      });

      await runLibraryGeneratorWithOpts({ buildable: true });

      expect(readTargets(tree, 'my-lib').build.executor).toBe(
        '@nx/angular:library'
      );
    });

    it('should add less for a library builder library styled with it', async () => {
      await withPnpm(tree, '11.2.2', () =>
        runLibraryGeneratorWithOpts({ buildable: true, style: 'less' })
      );

      expect(readJson(tree, 'package.json').devDependencies['less']).toBe(
        lessVersion
      );
      expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toMatch(
        /['"]?less['"]?: false/
      );
    });

    it('should create project configuration', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({
        publishable: true,
        importPath: '@myorg/lib',
      });

      // ASSERT
      const json = readProjectConfiguration(tree, 'my-lib');
      expect(json.root).toEqual('my-lib');
      expect(json.targets?.build).toBeDefined();
      // The test target comes from the inferred `@nx/jest/plugin`.
      expect(readTargets(tree, 'my-lib').test).toBeUndefined();
      expect(
        readNxJson(tree)?.plugins?.map((p) =>
          typeof p === 'string' ? p : p.plugin
        )
      ).toContain('@nx/jest/plugin');
    });

    it('should not generate a module file and index.ts should be empty', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({
        skipModule: true,
      });

      // ASSERT
      const moduleFileExists = tree.exists('my-lib/src/lib/my-lib-module.ts');
      expect(moduleFileExists).toBeFalsy();
      const indexApi = tree.read('my-lib/src/index.ts', 'utf-8');
      expect(indexApi).toMatchInlineSnapshot(`
        "
        "
      `);
    });

    it('should remove "build" target from project.json when a library is not publishable', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({
        publishable: false,
      });

      // ASSERT
      expect(readTargets(tree, 'my-lib').build).not.toBeDefined();
    });

    it('should have a "build" target when a library is buildable', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({
        buildable: true,
        publishable: false,
      });

      // ASSERT
      expect(
        readProjectConfiguration(tree, 'my-lib').targets?.build
      ).toBeDefined();
    });

    it('should remove .browserslistrc when library is not buildable or publishable', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({
        publishable: false,
        buildable: false,
      });

      // ASSERT
      expect(tree.read('my-lib/.browserslistrc')).toBeFalsy();
    });

    it('should remove tsconfib.lib.prod.json when library is not buildable or publishable', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({
        publishable: false,
        buildable: false,
      });

      // ASSERT
      expect(tree.exists('my-lib/tsconfig.lib.prod.json')).toBeFalsy();
    });

    it('should update tags', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({
        publishable: false,
        buildable: false,
        tags: 'one,two',
      });

      // ASSERT
      const projects = Object.fromEntries(getProjects(tree));
      expect(projects).toEqual({
        'my-lib': expect.objectContaining({
          tags: ['one', 'two'],
        }),
      });
    });

    it('should update root tsconfig.json', async () => {
      // ACT
      await runLibraryGeneratorWithOpts();

      // ASSERT
      const tsconfigJson = readJson(tree, '/tsconfig.base.json');
      expect(tsconfigJson.compilerOptions.paths['@proj/my-lib']).toEqual([
        './my-lib/src/index.ts',
      ]);
    });

    it('should create a local tsconfig.json', async () => {
      // ACT
      await runLibraryGeneratorWithOpts();

      // ASSERT
      const tsconfigJson = readJson(tree, 'my-lib/tsconfig.json');
      expect(tsconfigJson).toEqual({
        extends: '../tsconfig.base.json',
        angularCompilerOptions: {
          enableI18nLegacyMessageIdFormat: false,
          strictInjectionParameters: true,
          strictInputAccessModifiers: true,
          strictTemplates: true,
        },
        compilerOptions: {
          experimentalDecorators: true,
          importHelpers: true,
          isolatedModules: true,
          module: 'preserve',
          moduleResolution: 'bundler',
          skipLibCheck: true,
          noFallthroughCasesInSwitch: true,
          noPropertyAccessFromIndexSignature: true,
          noImplicitOverride: true,
          noImplicitReturns: true,
          strict: true,
          target: 'es2022',
        },
        files: [],
        include: [],
        references: [
          {
            path: './tsconfig.lib.json',
          },
          {
            path: './tsconfig.spec.json',
          },
        ],
      });
    });

    it('should create tsconfig.base.json when it is missing', async () => {
      tree.rename('tsconfig.base.json', 'tsconfig.json');

      await runLibraryGeneratorWithOpts();

      const appTsConfig = readJson(tree, 'my-lib/tsconfig.json');
      expect(appTsConfig.extends).toBe('../tsconfig.base.json');
    });

    it('should check for existence of spec files before deleting them', async () => {
      // ARRANGE
      updateJson<NxJsonConfiguration, NxJsonConfiguration>(
        tree,
        '/nx.json',
        (nxJson) => {
          nxJson.generators = {
            '@schematics/angular:service': {
              skipTests: true,
            },
            '@schematics/angular:component': {
              skipTests: true,
            },
          };

          return nxJson;
        }
      );

      // ACT
      await runLibraryGeneratorWithOpts();

      // ASSERT
      expect(tree.read('my-lib/src/lib/my-lib.spec.ts')).toBeFalsy();
      expect(tree.read('my-lib/src/lib/my-lib.service.spec.ts')).toBeFalsy();
    });

    it('should extend the local tsconfig.json with tsconfig.spec.json', async () => {
      // ACT
      await runLibraryGeneratorWithOpts();

      // ASSERT
      const tsconfigJson = readJson(tree, 'my-lib/tsconfig.spec.json');
      expect(tsconfigJson.extends).toEqual('./tsconfig.json');
    });

    it('should not override tsconfig.spec.json with legacy commonjs/node10 module settings', async () => {
      // ACT
      await runLibraryGeneratorWithOpts();

      // ASSERT
      const { compilerOptions: libCompilerOptions } = readJson(
        tree,
        'my-lib/tsconfig.json'
      );
      expect(libCompilerOptions.module).toEqual('preserve');
      expect(libCompilerOptions.moduleResolution).toEqual('bundler');

      // tsconfig.spec.json extends tsconfig.json, so it should not repeat
      // matching values, and it should never fall back to the legacy
      // commonjs/node10 pair (https://github.com/nrwl/nx/issues/34653)
      const { compilerOptions: specCompilerOptions } = readJson(
        tree,
        'my-lib/tsconfig.spec.json'
      );
      expect(specCompilerOptions.module).toBeUndefined();
      expect(specCompilerOptions.moduleResolution).toBeUndefined();
    });

    describe('when creating the tsconfig.lib.json', () => {
      it('should extend the local tsconfig.json', async () => {
        // ACT
        await runLibraryGeneratorWithOpts();

        // ASSERT
        const tsconfigJson = readJson(tree, 'my-lib/tsconfig.lib.json');
        expect(tsconfigJson.extends).toEqual('./tsconfig.json');
      });

      it('should contain includes', async () => {
        // ACT
        await runLibraryGeneratorWithOpts();

        // ASSERT
        const tsConfigJson = readJson(tree, 'my-lib/tsconfig.lib.json');
        expect(tsConfigJson.include).toEqual(['src/**/*.ts']);
      });

      it('should exclude the test setup file when unitTestRunner is jest', async () => {
        // ACT
        await runLibraryGeneratorWithOpts();

        // ASSERT
        const tsconfigJson = readJson(tree, 'my-lib/tsconfig.lib.json');
        expect(tsconfigJson.exclude).toEqual([
          'src/**/*.spec.ts',
          'src/**/*.test.ts',
          'jest.config.ts',
          'jest.config.cts',
          'src/test-setup.ts',
        ]);
      });

      it('should remove the excludes when unitTestRunner is none', async () => {
        // ACT
        await runLibraryGeneratorWithOpts({
          unitTestRunner: UnitTestRunner.None,
        });

        // ASSERT
        const tsconfigJson = readJson(tree, 'my-lib/tsconfig.lib.json');
        expect(tsconfigJson.exclude).toEqual([
          'src/**/*.spec.ts',
          'src/**/*.test.ts',
        ]);
      });
    });

    it('should generate files', async () => {
      // ACT
      await runLibraryGeneratorWithOpts();
      await runLibraryGeneratorWithOpts({ directory: 'my-lib2' });

      // ASSERT
      expect(tree.exists(`my-lib/jest.config.cts`)).toBeTruthy();
      expect(tree.exists('my-lib/src/index.ts')).toBeTruthy();
      expect(tree.exists('my-lib/src/lib/my-lib-module.ts')).toBeTruthy();

      expect(tree.exists('my-lib/src/lib/my-lib.ts')).toBeFalsy();
      expect(tree.exists('my-lib/src/lib/my-lib.spec.ts')).toBeFalsy();
      expect(tree.exists('my-lib/src/lib/my-lib.service.ts')).toBeFalsy();
      expect(tree.exists('my-lib/src/lib/my-lib.service.spec.ts')).toBeFalsy();

      expect(tree.exists(`my-lib2/jest.config.cts`)).toBeTruthy();
      expect(tree.exists('my-lib2/src/index.ts')).toBeTruthy();
      expect(tree.exists('my-lib2/src/lib/my-lib2-module.ts')).toBeTruthy();

      expect(tree.exists('my-lib2/src/lib/my-lib2.ts')).toBeFalsy();
      expect(tree.exists('my-lib2/src/lib/my-lib2.spec.ts')).toBeFalsy();
      expect(tree.exists('my-lib2/src/lib/my-lib2.service.ts')).toBeFalsy();
      expect(
        tree.exists('my-lib2/src/lib/my-lib2.service.spec.ts')
      ).toBeFalsy();
    });

    it('should generate the module file respecting the "typeSeparator" generator default', async () => {
      const nxJson = readJson<NxJsonConfiguration>(tree, 'nx.json');
      nxJson.generators = {
        ...nxJson.generators,
        '@nx/angular:module': {
          typeSeparator: '.',
        },
      };
      updateNxJson(tree, nxJson);

      await runLibraryGeneratorWithOpts();

      expect(tree.exists('my-lib/src/lib/my-lib.module.ts')).toBeTruthy();
    });

    it('should not install any e2e test runners', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({
        publishable: true,
        importPath: '@myorg/lib',
      });

      // ASSERT
      let { dependencies, devDependencies } = readJson(tree, 'package.json');
      expect(dependencies.cypress).toBeUndefined();
      expect(devDependencies.cypress).toBeUndefined();
      expect(dependencies.protractor).toBeUndefined();
      expect(devDependencies.protractor).toBeUndefined();
    });
  });

  describe('nested', () => {
    it('should update tags', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({
        tags: 'one',
        directory: 'my-dir/my-lib',
      });
      await runLibraryGeneratorWithOpts({
        name: 'my-lib2',
        directory: 'my-dir/my-lib2',
        tags: 'one,two',
      });

      // ASSERT
      const projects = Object.fromEntries(getProjects(tree));

      expect(projects).toEqual({
        'my-lib': expect.objectContaining({
          tags: ['one'],
        }),
        'my-lib2': expect.objectContaining({
          tags: ['one', 'two'],
        }),
      });
    });

    it('should generate files', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({
        tags: 'one',
        directory: 'my-dir/my-lib',
      });
      await runLibraryGeneratorWithOpts({
        name: 'my-lib2',
        directory: 'my-dir/my-lib2',
      });

      // ASSERT
      expect(tree.exists(`my-dir/my-lib/jest.config.cts`)).toBeTruthy();
      expect(tree.exists('my-dir/my-lib/src/index.ts')).toBeTruthy();
      expect(
        tree.exists('my-dir/my-lib/src/lib/my-lib-module.ts')
      ).toBeTruthy();

      expect(tree.exists('my-dir/my-lib/src/lib/my-lib.ts')).toBeFalsy();
      expect(tree.exists('my-dir/my-lib/src/lib/my-lib.spec.ts')).toBeFalsy();
      expect(
        tree.exists('my-dir/my-lib/src/lib/my-lib.service.ts')
      ).toBeFalsy();
      expect(
        tree.exists('my-dir/my-lib/src/lib/my-lib.service.spec.ts')
      ).toBeFalsy();

      expect(tree.exists(`my-dir/my-lib2/jest.config.cts`)).toBeTruthy();
      expect(tree.exists('my-dir/my-lib2/src/index.ts')).toBeTruthy();
      expect(
        tree.exists('my-dir/my-lib2/src/lib/my-lib2-module.ts')
      ).toBeTruthy();

      expect(tree.exists('my-dir/my-lib2/src/lib/my-lib2.ts')).toBeFalsy();
      expect(tree.exists('my-dir/my-lib2/src/lib/my-lib2.spec.ts')).toBeFalsy();
      expect(
        tree.exists('my-dir/my-lib2/src/lib/my-lib2.service.ts')
      ).toBeFalsy();
      expect(
        tree.exists('my-dir/my-lib2/src/lib/my-lib2.service.spec.ts')
      ).toBeFalsy();
    });

    it('should update ng-package.json', async () => {
      setAngularCoreVersion('~22.2.0');

      // ACT
      await runLibraryGeneratorWithOpts({
        directory: 'my-dir/my-lib',
        publishable: true,
        importPath: '@myorg/lib',
      });

      // ASSERT
      let ngPackage = readJson(tree, 'my-dir/my-lib/ng-package.json');
      expect(ngPackage.dest).toEqual('../../dist/my-dir/my-lib');
    });

    it('should generate project configuration', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({ directory: 'my-dir/my-lib' });

      // ASSERT
      expect(readProjectConfiguration(tree, 'my-lib').root).toEqual(
        'my-dir/my-lib'
      );
    });

    it('should update tsconfig.json', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({ directory: 'my-dir/my-lib' });

      // ASSERT
      const tsconfigJson = readJson(tree, '/tsconfig.base.json');
      expect(tsconfigJson.compilerOptions.paths['@proj/my-lib']).toEqual([
        './my-dir/my-lib/src/index.ts',
      ]);
      expect(tsconfigJson.compilerOptions.paths['my-lib/*']).toBeUndefined();
    });

    it('should update tsconfig.json (no existing path mappings)', async () => {
      // ARRANGE
      updateJson(tree, 'tsconfig.base.json', (json) => {
        json.compilerOptions.paths = undefined;
        return json;
      });

      // ACT
      await runLibraryGeneratorWithOpts({ directory: 'my-dir/my-lib' });

      // ASSERT
      const tsconfigJson = readJson(tree, '/tsconfig.base.json');

      expect(tsconfigJson.compilerOptions.paths['@proj/my-lib']).toEqual([
        './my-dir/my-lib/src/index.ts',
      ]);
      expect(tsconfigJson.compilerOptions.paths['my-lib/*']).toBeUndefined();
    });
  });

  describe('at the root', () => {
    beforeEach(() => {
      tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
      updateJson(tree, 'nx.json', (json) => ({
        ...json,
        workspaceLayout: { libsDir: '' },
      }));
    });

    it('should accept numbers in the path', async () => {
      await runLibraryGeneratorWithOpts({ directory: 'src/1-api/my-lib' });

      expect(readProjectConfiguration(tree, 'my-lib').root).toEqual(
        'src/1-api/my-lib'
      );
    });

    it('should have root relative routes', async () => {
      await runLibraryGeneratorWithOpts({ directory: 'my-dir/my-lib' });
      const projectConfig = readProjectConfiguration(tree, 'my-lib');
      expect(projectConfig.root).toEqual('my-dir/my-lib');
    });

    it('should generate files with correct output paths', async () => {
      const hasJsonValue = ({
        path,
        expectedValue,
        lookupFn,
      }: JsonValueCheck) => {
        const content = readJson<CheckedJson>(tree, path);

        expect(lookupFn(content)).toEqual(expectedValue);
      };
      setAngularCoreVersion('~22.2.0');
      await runLibraryGeneratorWithOpts({
        directory: 'my-dir/my-lib',
        publishable: true,
        importPath: '@myorg/lib',
      });

      const libModulePath = 'my-dir/my-lib/src/lib/my-lib-module.ts';
      expect(tree.read(libModulePath, 'utf-8')).toContain('class MyLibModule');

      // Make sure these exist
      [
        'my-dir/my-lib/jest.config.cts',
        'my-dir/my-lib/ng-package.json',
        'my-dir/my-lib/project.json',
        'my-dir/my-lib/tsconfig.lib.prod.json',
        'my-dir/my-lib/src/index.ts',
        'my-dir/my-lib/src/lib/my-lib-module.ts',
      ].forEach((path) => {
        expect(tree.exists(path)).toBeTruthy();
      });

      expect(tree.exists('my-dir/my-lib/eslint.config.mjs')).toBeTruthy();

      // Make sure these have properties
      (
        [
          {
            path: 'tsconfig.base.json',
            lookupFn: (json) => json.compilerOptions.paths['@myorg/lib'],
            expectedValue: ['./my-dir/my-lib/src/index.ts'],
          },
          {
            path: 'my-dir/my-lib/ng-package.json',
            lookupFn: (json) => json.dest,
            expectedValue: '../../dist/my-dir/my-lib',
          },
          {
            path: 'my-dir/my-lib/project.json',
            lookupFn: (json) => json.targets.build.outputs,
            expectedValue: ['{workspaceRoot}/dist/{projectRoot}'],
          },
          {
            path: 'my-dir/my-lib/tsconfig.lib.json',
            lookupFn: (json) => json.compilerOptions.outDir,
            expectedValue: '../../dist/out-tsc',
          },
        ] satisfies JsonValueCheck[]
      ).forEach(hasJsonValue);
    });
  });

  describe('router', () => {
    it('should error when lazy is set without routing', async () => {
      // ACT & ASSERT
      await expect(runLibraryGeneratorWithOpts({ lazy: true })).rejects.toThrow(
        'To use "--lazy" option, "--routing" must also be set.'
      );
    });

    describe('lazy', () => {
      it('should add RouterModule.forChild', async () => {
        // ACT
        await runLibraryGeneratorWithOpts({
          directory: 'my-dir/my-lib',
          routing: true,
          lazy: true,
        });

        await runLibraryGeneratorWithOpts({
          name: 'my-lib2',
          directory: 'my-dir/my-lib2',
          routing: true,
          lazy: true,
        });

        // ASSERT
        expect(
          tree.exists('my-dir/my-lib/src/lib/my-lib-module.ts')
        ).toBeTruthy();
        expect(
          tree.read('my-dir/my-lib/src/lib/my-lib-module.ts', 'utf-8')
        ).toMatchSnapshot();

        expect(
          tree.exists('my-dir/my-lib2/src/lib/my-lib2-module.ts')
        ).toBeTruthy();
        expect(
          tree.read('my-dir/my-lib2/src/lib/my-lib2-module.ts', 'utf-8')
        ).toMatchSnapshot();
      });

      it('should update the parent module', async () => {
        // ARRANGE
        createApp(tree, 'myapp');

        // ACT
        await runLibraryGeneratorWithOpts({
          directory: 'my-dir/my-lib',
          routing: true,
          lazy: true,
          parent: 'myapp/src/app/app-module.ts',
          skipFormat: false,
        });

        const moduleContents = tree.read(
          'myapp/src/app/app-module.ts',
          'utf-8'
        );
        const tsConfigLibJson = readJson(
          tree,
          'my-dir/my-lib/tsconfig.lib.json'
        );

        await runLibraryGeneratorWithOpts({
          name: 'my-lib2',
          directory: 'my-dir/my-lib2',
          routing: true,
          lazy: true,
          parent: 'myapp/src/app/app-module.ts',
          skipFormat: false,
        });

        const moduleContents2 = tree.read(
          'myapp/src/app/app-module.ts',
          'utf-8'
        );
        const tsConfigLibJson2 = readJson(
          tree,
          'my-dir/my-lib2/tsconfig.lib.json'
        );

        await runLibraryGeneratorWithOpts({
          name: 'my-lib3',
          directory: 'my-dir/my-lib3',
          routing: true,
          lazy: true,
          parent: 'myapp/src/app/app-module.ts',
          skipFormat: false,
        });

        const moduleContents3 = tree.read(
          'myapp/src/app/app-module.ts',
          'utf-8'
        );
        const tsConfigLibJson3 = readJson(
          tree,
          'my-dir/my-lib3/tsconfig.lib.json'
        );

        // ASSERT
        expect(moduleContents).toMatchSnapshot();

        expect(tsConfigLibJson.exclude).toEqual([
          'src/**/*.spec.ts',
          'src/**/*.test.ts',
          'jest.config.ts',
          'jest.config.cts',
          'src/test-setup.ts',
        ]);

        expect(moduleContents2).toMatchInlineSnapshot(`
          "import { NgModule } from '@angular/core';
          import { BrowserModule } from '@angular/platform-browser';
          import { RouterModule } from '@angular/router';
          import { App } from './app';
          @NgModule({
            imports: [
              BrowserModule,
              RouterModule.forRoot([
                { path: 'my-lib', loadChildren: () => import('@proj/my-lib').then((m) => m.MyLibModule) },
                { path: 'my-lib2', loadChildren: () => import('@proj/my-lib2').then((m) => m.MyLib2Module) },
              ]),
            ],
            declarations: [App],
            bootstrap: [App],
          })
          export class AppModule {}
          "
        `);

        expect(tsConfigLibJson2.exclude).toEqual([
          'src/**/*.spec.ts',
          'src/**/*.test.ts',
          'jest.config.ts',
          'jest.config.cts',
          'src/test-setup.ts',
        ]);

        expect(moduleContents3).toMatchSnapshot();

        expect(tsConfigLibJson3.exclude).toEqual([
          'src/**/*.spec.ts',
          'src/**/*.test.ts',
          'jest.config.ts',
          'jest.config.cts',
          'src/test-setup.ts',
        ]);
      });

      it('should update the parent module even if the route is declared outside the .forRoot(...)', async () => {
        // ARRANGE
        createApp(tree, 'myapp');
        tree.write(
          'myapp/src/app/app-module.ts',
          `
          import { NgModule } from '@angular/core';
          import { BrowserModule } from '@angular/platform-browser';
          import { RouterModule } from '@angular/router';
          import { App } from './app';

          const routes = [];

          @NgModule({
            imports: [BrowserModule, RouterModule.forRoot(routes)],
            declarations: [App],
            bootstrap: [App]
          })
          export class AppModule {}
        `
        );

        // ACT
        await runLibraryGeneratorWithOpts({
          directory: 'my-dir/my-lib',
          routing: true,
          lazy: true,
          parent: 'myapp/src/app/app-module.ts',
        });

        // ASSERT
        const moduleContents = tree.read(
          'myapp/src/app/app-module.ts',
          'utf-8'
        );

        expect(moduleContents).toMatchSnapshot();
      });
    });

    describe('eager', () => {
      it('should add RouterModule and define an array of routes', async () => {
        // ACT
        await runLibraryGeneratorWithOpts({
          directory: 'my-dir/my-lib',
          routing: true,
        });

        await runLibraryGeneratorWithOpts({
          name: 'my-lib2',
          directory: 'my-dir/my-lib2',
          routing: true,
        });
        // ASSERT
        expect(
          tree.exists('my-dir/my-lib/src/lib/my-lib-module.ts')
        ).toBeTruthy();
        expect(
          tree.read('my-dir/my-lib/src/lib/my-lib-module.ts', 'utf-8')
        ).toContain('RouterModule');
        expect(
          tree.read('my-dir/my-lib/src/lib/lib.routes.ts', 'utf-8')
        ).toContain('const myLibRoutes: Route[] = ');

        expect(
          tree.exists('my-dir/my-lib2/src/lib/my-lib2-module.ts')
        ).toBeTruthy();
        expect(
          tree.read('my-dir/my-lib2/src/lib/my-lib2-module.ts', 'utf-8')
        ).toContain('RouterModule');
        expect(
          tree.read('my-dir/my-lib2/src/lib/lib.routes.ts', 'utf-8')
        ).toContain('const myLib2Routes: Route[] = ');
      });

      it('should update the parent module', async () => {
        // ARRANGE
        createApp(tree, 'myapp');

        // ACT
        await runLibraryGeneratorWithOpts({
          name: 'my-lib',
          directory: 'my-dir/my-lib',
          routing: true,
          parent: 'myapp/src/app/app-module.ts',
        });

        const moduleContents = tree.read(
          'myapp/src/app/app-module.ts',
          'utf-8'
        );

        await runLibraryGeneratorWithOpts({
          name: 'my-lib2',
          directory: 'my-dir/my-lib2',
          routing: true,
          parent: 'myapp/src/app/app-module.ts',
        });

        const moduleContents2 = tree.read(
          'myapp/src/app/app-module.ts',
          'utf-8'
        );

        await runLibraryGeneratorWithOpts({
          name: 'my-lib3',
          directory: 'my-dir/my-lib3',
          routing: true,
          parent: 'myapp/src/app/app-module.ts',
        });

        const moduleContents3 = tree.read(
          'myapp/src/app/app-module.ts',
          'utf-8'
        );

        // ASSERT
        expect(moduleContents).toContain('MyLibModule');
        expect(moduleContents).toContain('RouterModule.forRoot([');
        expect(moduleContents).toContain(
          "{ path: 'my-lib', children: myLibRoutes }"
        );

        expect(moduleContents2).toContain('MyLib2Module');
        expect(moduleContents2).toContain('RouterModule.forRoot([');
        expect(moduleContents2).toContain(
          "{ path: 'my-lib', children: myLibRoutes }"
        );
        expect(moduleContents2).toContain(
          "{ path: 'my-lib2', children: myLib2Routes }"
        );

        expect(moduleContents3).toContain('MyLib3Module');
        expect(moduleContents3).toContain('RouterModule.forRoot([');
        expect(moduleContents3).toContain(
          "{ path: 'my-lib', children: myLibRoutes }"
        );
        expect(moduleContents3).toContain(
          "{ path: 'my-lib2', children: myLib2Routes }"
        );
        expect(moduleContents3).toContain(
          "{ path: 'my-lib3', children: myLib3Routes }"
        );
      });

      it('should update the parent module even if the route is declared outside the .forRoot(...)', async () => {
        // ARRANGE
        createApp(tree, 'myapp');
        tree.write(
          'myapp/src/app/app-module.ts',
          `
          import { NgModule } from '@angular/core';
          import { BrowserModule } from '@angular/platform-browser';
          import { RouterModule } from '@angular/router';
          import { App } from './app';

          const routes = [];

          @NgModule({
            imports: [BrowserModule, RouterModule.forRoot(routes)],
            declarations: [App],
            bootstrap: [App]
          })
          export class AppModule {}
        `
        );

        // ACT
        await runLibraryGeneratorWithOpts({
          name: 'my-lib',
          directory: 'my-dir/my-lib',
          routing: true,
          parent: 'myapp/src/app/app-module.ts',
        });

        // ASSERT
        const moduleContents = tree.read(
          'myapp/src/app/app-module.ts',
          'utf-8'
        );

        expect(moduleContents).toContain('RouterModule.forRoot(routes)');
        expect(moduleContents).toContain(
          `const routes = [{ path: 'my-lib', children: myLibRoutes }];`
        );
      });
    });
  });

  describe('--unit-test-runner none', () => {
    it('should not generate test configuration', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({
        unitTestRunner: UnitTestRunner.None,
      });

      // ASSERT
      expect(tree.exists('my-lib/src/lib/my-lib-module.spec.ts')).toBeFalsy();
      expect(tree.exists('my-lib/src/test.ts')).toBeFalsy();
      expect(tree.exists('my-lib/src/test.ts')).toBeFalsy();
      expect(tree.exists('my-lib/tsconfig.spec.json')).toBeFalsy();
      expect(tree.exists('my-lib/jest.config.ts')).toBeFalsy();
      expect(tree.exists('my-lib/karma.conf.js')).toBeFalsy();
    });
  });

  describe('--importPath', () => {
    it('should update the package.json & tsconfig with the given import path', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({
        directory: 'my-dir/my-lib',
        publishable: true,
        importPath: '@myorg/lib',
      });

      // ASSERT
      const packageJson = readJson(tree, 'my-dir/my-lib/package.json');
      const tsconfigJson = readJson(tree, '/tsconfig.base.json');

      expect(packageJson.name).toBe('@myorg/lib');
      expect(
        tsconfigJson.compilerOptions.paths[packageJson.name]
      ).toBeDefined();
    });

    it('should fail if the same importPath has already been used', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({
        publishable: true,
        importPath: '@myorg/lib',
      });

      // ACT & ASSERT
      await expect(
        runLibraryGeneratorWithOpts({
          directory: 'my-lib2',
          publishable: true,
          importPath: '@myorg/lib',
        })
      ).rejects.toThrow('You already have a library using the import path');
    });

    it('should fail if no importPath has been used', async () => {
      // ACT && ASSERT
      await expect(
        runLibraryGeneratorWithOpts({
          publishable: true,
        })
      ).rejects.toThrow(
        'For publishable libs you have to provide a proper "--importPath"'
      );
    });
  });

  describe('--strict', () => {
    it('should enable strict type checking', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({
        strict: true,
        publishable: true,
        importPath: '@myorg/lib',
      });

      // ASSERT
      const { compilerOptions, angularCompilerOptions } = readJson(
        tree,
        'my-lib/tsconfig.json'
      );
      const generators = readGenerators(tree);

      // check that the TypeScript compiler options have been updated
      expect(compilerOptions.strict).toBe(true);
      expect(compilerOptions.noImplicitOverride).toBe(true);
      expect(compilerOptions.noPropertyAccessFromIndexSignature).toBe(true);
      expect(compilerOptions.noImplicitReturns).toBe(true);
      expect(compilerOptions.noFallthroughCasesInSwitch).toBe(true);

      // check that the Angular Template options have been updated
      expect(angularCompilerOptions.strictInjectionParameters).toBe(true);
      expect(angularCompilerOptions.strictTemplates).toBe(true);

      // check to see if the workspace configuration has been updated to use strict
      // mode by default in future libraries
      expect(generators['@nx/angular:library'].strict).not.toBeDefined();
    });

    it('should set defaults when --strict=false', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({
        strict: false,
        publishable: true,
        importPath: '@myorg/lib',
      });

      // ASSERT
      // check to see if the workspace configuration has been updated to turn off
      // strict mode by default in future libraries
      const { generators } = readJson<NxJsonConfiguration>(tree, 'nx.json');
      expect(generators?.['@nx/angular:library'].strict).toBe(false);
    });
  });

  describe('--linter', () => {
    // `linter` has neither a schema default nor an in-code default, so leaving
    // it unset follows the workspace instead of hardcoding ESLint.
    describe('workspace detection', () => {
      const installOxlint = () =>
        updateJson(tree, 'package.json', (json) => {
          json.devDependencies = {
            ...json.devDependencies,
            oxlint: '^1.70.0',
          };
          return json;
        });

      // The key must be ABSENT, not `undefined`. `normalizeOptions` spreads the
      // caller's schema over its defaults, so a present-but-undefined `linter`
      // overrides them and silently skips the code path the CLI actually takes.
      const runWithoutLinter = () =>
        generateTestLibrary(tree, {
          directory: 'my-lib',
          publishable: false,
          buildable: false,
          skipFormat: true,
          unitTestRunner: UnitTestRunner.Jest,
          strict: true,
          standalone: false,
        } as Schema);

      it('should set up oxlint when the workspace already uses it', async () => {
        installOxlint();

        await runWithoutLinter();

        expect(tree.exists('my-lib/.oxlintrc.json')).toBe(true);
        expect(
          readJson(tree, 'package.json').devDependencies['@nx/eslint']
        ).toBeUndefined();
      });

      it('should set up eslint when the workspace already uses it', async () => {
        updateJson(tree, 'package.json', (json) => {
          json.devDependencies = { ...json.devDependencies, eslint: '^9.0.0' };
          return json;
        });

        await runWithoutLinter();

        expect(tree.exists('my-lib/.oxlintrc.json')).toBe(false);
        expect(
          readJson(tree, 'package.json').devDependencies['@nx/eslint']
        ).toBeDefined();
      });

      // `detectLinters` comes back empty for a workspace with no linter, so an
      // opt-out is preserved rather than having ESLint inferred for it.
      it('should set up no linter when the workspace has none', async () => {
        await runWithoutLinter();

        expect(tree.exists('my-lib/.oxlintrc.json')).toBe(false);
        const { devDependencies = {} } = readJson(tree, 'package.json');
        expect(devDependencies['@nx/eslint']).toBeUndefined();
      });

      it('should let an explicit linter win over detection', async () => {
        installOxlint();

        await runLibraryGeneratorWithOpts({ linter: 'eslint' });

        expect(tree.exists('my-lib/.oxlintrc.json')).toBe(false);
        expect(
          readJson(tree, 'package.json').devDependencies['@nx/eslint']
        ).toBeDefined();
      });
    });

    describe('eslint', () => {
      it('should add valid eslint JSON configuration which extends from Nx presets (flat config)', async () => {
        tree.write('eslint.config.cjs', '');

        await runLibraryGeneratorWithOpts({ linter: 'eslint' });

        const eslintConfig = tree.read('my-lib/eslint.config.cjs', 'utf-8');
        expect(eslintConfig).toMatchInlineSnapshot(`
          "const nx = require("@nx/eslint-plugin");
          const baseConfig = require("../eslint.config.cjs");

          module.exports = [
              ...nx.configs["flat/angular"],
              ...nx.configs["flat/angular-template"],
              ...baseConfig,
              {
                  files: [
                      "**/*.ts"
                  ],
                  rules: {
                      "@angular-eslint/directive-selector": [
                          "error",
                          {
                              type: "attribute",
                              prefix: "lib",
                              style: "camelCase"
                          }
                      ],
                      "@angular-eslint/component-selector": [
                          "error",
                          {
                              type: "element",
                              prefix: "lib",
                              style: "kebab-case"
                          }
                      ]
                  }
              },
              {
                  files: [
                      "**/*.html"
                  ],
                  // Override or add rules here
                  rules: {}
              }
          ];
          "
        `);
      });

      it('should enable typed linting via projectService (flat config)', async () => {
        tree.write('eslint.config.cjs', '');

        await runLibraryGeneratorWithOpts({
          linter: 'eslint',
          enableTypedLinting: true,
        });

        const eslintConfig = tree.read('my-lib/eslint.config.cjs', 'utf-8');
        expect(eslintConfig).toMatchInlineSnapshot(`
          "const nx = require("@nx/eslint-plugin");
          const baseConfig = require("../eslint.config.cjs");

          module.exports = [
              ...nx.configs["flat/angular"],
              ...nx.configs["flat/angular-template"],
              ...baseConfig,
              {
                  files: [
                      "**/*.ts",
                      "**/*.tsx",
                      "**/*.js",
                      "**/*.jsx"
                  ],
                  languageOptions: {
                      parserOptions: {
                          projectService: true,
                          // \`projectService\` conflicts with a \`parserOptions.project\` set by any config
                          // merged into this one. Remove this once you know none of them set it.
                          project: null,
                          tsconfigRootDir: __dirname
                      }
                  }
              },
              {
                  files: [
                      "**/*.ts"
                  ],
                  rules: {
                      "@angular-eslint/directive-selector": [
                          "error",
                          {
                              type: "attribute",
                              prefix: "lib",
                              style: "camelCase"
                          }
                      ],
                      "@angular-eslint/component-selector": [
                          "error",
                          {
                              type: "element",
                              prefix: "lib",
                              style: "kebab-case"
                          }
                      ]
                  }
              },
              {
                  files: [
                      "**/*.html"
                  ],
                  // Override or add rules here
                  rules: {}
              }
          ];
          "
        `);
      });

      it('should add valid eslint JSON configuration which extends from Nx presets (eslintrc)', async () => {
        // ACT
        process.env.ESLINT_USE_FLAT_CONFIG = 'false';
        await runLibraryGeneratorWithOpts({ linter: 'eslint' });

        // ASSERT

        const eslintConfig = readJson(tree, 'my-lib/.eslintrc.json');
        expect(eslintConfig).toMatchInlineSnapshot(`
          {
            "extends": [
              "../.eslintrc.json",
            ],
            "ignorePatterns": [
              "!**/*",
            ],
            "overrides": [
              {
                "extends": [
                  "plugin:@nx/angular",
                  "plugin:@angular-eslint/template/process-inline-templates",
                ],
                "files": [
                  "*.ts",
                ],
                "rules": {
                  "@angular-eslint/component-selector": [
                    "error",
                    {
                      "prefix": "lib",
                      "style": "kebab-case",
                      "type": "element",
                    },
                  ],
                  "@angular-eslint/directive-selector": [
                    "error",
                    {
                      "prefix": "lib",
                      "style": "camelCase",
                      "type": "attribute",
                    },
                  ],
                },
              },
              {
                "extends": [
                  "plugin:@nx/angular-template",
                ],
                "files": [
                  "*.html",
                ],
                "rules": {},
              },
            ],
          }
        `);
      });

      it('should set parserOptions.project when enabled (eslintrc)', async () => {
        process.env.ESLINT_USE_FLAT_CONFIG = 'false';
        await runLibraryGeneratorWithOpts({
          linter: 'eslint',
          enableTypedLinting: true,
        });

        const eslintConfig = readJson(tree, 'my-lib/.eslintrc.json');
        expect(eslintConfig.overrides[0].parserOptions.project).toEqual([
          'my-lib/tsconfig.*?.json',
        ]);
      });

      it('should add dependency checks to buildable libs', async () => {
        // ACT
        await runLibraryGeneratorWithOpts({
          linter: 'eslint',
          buildable: true,
        });

        // ASSERT

        const eslintConfig = tree.read('my-lib/eslint.config.mjs', 'utf-8');
        expect(eslintConfig).toMatchInlineSnapshot(`
          "import nx from "@nx/eslint-plugin";
          import baseConfig from "../eslint.config.mjs";

          const eslintConfig = [
              ...nx.configs["flat/angular"],
              ...nx.configs["flat/angular-template"],
              ...baseConfig,
              {
                  files: [
                      "**/*.json"
                  ],
                  rules: {
                      "@nx/dependency-checks": [
                          "error",
                          {
                              ignoredFiles: [
                                  "{projectRoot}/eslint.config.{js,cjs,mjs,ts,cts,mts}"
                              ]
                          }
                      ]
                  },
                  languageOptions: {
                      parser: await import("jsonc-eslint-parser")
                  }
              },
              {
                  files: [
                      "**/*.ts"
                  ],
                  rules: {
                      "@angular-eslint/directive-selector": [
                          "error",
                          {
                              type: "attribute",
                              prefix: "lib",
                              style: "camelCase"
                          }
                      ],
                      "@angular-eslint/component-selector": [
                          "error",
                          {
                              type: "element",
                              prefix: "lib",
                              style: "kebab-case"
                          }
                      ]
                  }
              },
              {
                  files: [
                      "**/*.html"
                  ],
                  // Override or add rules here
                  rules: {}
              }
          ];

          export default eslintConfig;
          "
        `);
      });

      it('should ignore the vitest-analog vite config and test setup in dependency checks', async () => {
        await runLibraryGeneratorWithOpts({
          linter: 'eslint',
          buildable: true,
          unitTestRunner: UnitTestRunner.VitestAnalog,
        });

        const ignoredFiles = tree
          .read('my-lib/eslint.config.mjs', 'utf-8')
          ?.match(
            /"@nx\/dependency-checks":[^\]]*?"ignoredFiles": \[([^\]]*)\]/
          )?.[1];
        expect(ignoredFiles?.match(/"[^"]+"/g)?.sort()).toEqual([
          '"{projectRoot}/eslint.config.{js,cjs,mjs,ts,cts,mts}"',
          '"{projectRoot}/src/test-setup.ts"',
          '"{projectRoot}/vite.config.{js,ts,mjs,mts}"',
        ]);
      });
    });

    describe('none', () => {
      it('should not add an architect target for lint', async () => {
        // ACT
        await runLibraryGeneratorWithOpts({ linter: 'none' });

        // ASSERT
        expect(readTargets(tree, 'my-lib').lint).toBeUndefined();
      });
    });
  });

  describe('--standalone', () => {
    beforeEach(() => {
      projectGraph = {
        nodes: {
          'my-lib': {
            name: 'my-lib',
            type: 'lib',
            data: {
              root: 'my-lib',
            } as any,
          },
        },
        dependencies: {},
      };
    });

    it('should generate a library with a standalone component as entry point', async () => {
      await runLibraryGeneratorWithOpts({ standalone: true });

      expect(tree.read('my-lib/src/index.ts', 'utf-8')).toMatchSnapshot();
      expect(
        tree.read('my-lib/src/lib/my-lib/my-lib.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(
        tree.read('my-lib/src/lib/my-lib/my-lib.spec.ts', 'utf-8')
      ).toMatchSnapshot();
    });

    it('should generate a library with a standalone component respecting the "type" option in the component generator defaults', async () => {
      const nxJson = readJson<NxJsonConfiguration>(tree, 'nx.json');
      nxJson.generators = {
        ...nxJson.generators,
        '@nx/angular:component': {
          ...nxJson.generators?.['@nx/angular:component'],
          type: 'component',
        },
      };
      updateNxJson(tree, nxJson);

      await runLibraryGeneratorWithOpts({ standalone: true, skipFormat: true });

      expect(tree.read('my-lib/src/index.ts', 'utf-8')).toMatchInlineSnapshot(
        `"export * from './lib/my-lib/my-lib.component';"`
      );
      expect(tree.read('my-lib/src/lib/my-lib/my-lib.component.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { Component } from '@angular/core';

        @Component({
          selector: 'lib-my-lib',
          imports: [],
          templateUrl: './my-lib.component.html',
          styleUrl: './my-lib.component.css'
        })
        export class MyLibComponent {}
        "
      `);
      expect(
        tree.read('my-lib/src/lib/my-lib/my-lib.component.spec.ts', 'utf-8')
      ).toMatchInlineSnapshot(`
        "import { ComponentFixture, TestBed } from '@angular/core/testing';
        import { MyLibComponent } from './my-lib.component';

        describe('MyLibComponent', () => {
          let component: MyLibComponent;
          let fixture: ComponentFixture<MyLibComponent>;

          beforeEach(async () => {
            await TestBed.configureTestingModule({
              imports: [MyLibComponent]
            }).compileComponents();

            fixture = TestBed.createComponent(MyLibComponent);
            component = fixture.componentInstance;
            await fixture.whenStable();
          });

          it('should create', () => {
            expect(component).toBeTruthy();
          });
        });
        "
      `);
    });

    it('should generate a library with a valid selector for the standalone component when library name has a slash', async () => {
      await runLibraryGeneratorWithOpts({
        standalone: true,
        name: 'auth/common',
      });

      expect(tree.read('my-lib/src/index.ts', 'utf-8')).toMatchSnapshot();
      expect(
        tree.read('my-lib/src/lib/auth/common/auth/common.ts', 'utf-8')
      ).toMatchSnapshot();
    });

    it('should generate a library with a standalone component and have it flat', async () => {
      await runLibraryGeneratorWithOpts({ standalone: true, flat: true });

      expect(tree.read('my-lib/src/index.ts', 'utf-8')).toMatchSnapshot();
      expect(tree.read('my-lib/src/lib/my-lib.ts', 'utf-8')).toMatchSnapshot();
      expect(
        tree.read('my-lib/src/lib/my-lib.spec.ts', 'utf-8')
      ).toMatchSnapshot();
    });

    it('should generate a library with a standalone component in a directory', async () => {
      await runLibraryGeneratorWithOpts({
        standalone: true,
        directory: 'my-dir/my-lib',
      });

      expect(
        tree.read('my-dir/my-lib/src/index.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(
        tree.read('my-dir/my-lib/src/lib/my-lib/my-lib.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(
        tree.read('my-dir/my-lib/src/lib/my-lib/my-lib.spec.ts', 'utf-8')
      ).toMatchSnapshot();
    });

    it('should generate a library with a standalone component in a directory with a simple name', async () => {
      await runLibraryGeneratorWithOpts({
        standalone: true,
        directory: 'my-dir/my-lib',
      });

      expect(
        tree.read('my-dir/my-lib/src/index.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(
        tree.read('my-dir/my-lib/src/lib/my-lib/my-lib.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(
        tree.read('my-dir/my-lib/src/lib/my-lib/my-lib.spec.ts', 'utf-8')
      ).toMatchSnapshot();
    });

    it('should generate a library with a standalone component and have it flat with routing setup', async () => {
      await runLibraryGeneratorWithOpts({
        standalone: true,
        flat: true,
        routing: true,
      });

      expect(tree.read('my-lib/src/index.ts', 'utf-8')).toMatchSnapshot();
      expect(tree.read('my-lib/src/lib/my-lib.ts', 'utf-8')).toMatchSnapshot();
      expect(
        tree.read('my-lib/src/lib/my-lib.spec.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(
        tree.read('my-lib/src/lib/lib.routes.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(tree.children('my-lib/src/lib').sort()).toMatchInlineSnapshot(`
        [
          "lib.routes.ts",
          "my-lib.css",
          "my-lib.html",
          "my-lib.spec.ts",
          "my-lib.ts",
        ]
      `);
      expect(tree.children('my-lib/src').sort()).toMatchInlineSnapshot(`
        [
          "index.ts",
          "lib",
          "test-setup.ts",
        ]
      `);
    });

    it('should generate a library with a standalone component as entry point with routing setup', async () => {
      await runLibraryGeneratorWithOpts({ standalone: true, routing: true });

      expect(tree.read('my-lib/src/index.ts', 'utf-8')).toMatchSnapshot();
      expect(
        tree.read('my-lib/src/lib/lib.routes.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(
        tree.read('my-lib/src/lib/my-lib/my-lib.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(
        tree.read('my-lib/src/lib/my-lib/my-lib.spec.ts', 'utf-8')
      ).toMatchSnapshot();
    });

    it('should generate a library with a standalone component as entry point with routing setup and attach it to parent module as direct child', async () => {
      // ARRANGE
      await generateTestApplication(tree, {
        directory: 'app1',
        routing: true,
        skipFormat: true,
      });

      // ACT
      await runLibraryGeneratorWithOpts({
        standalone: true,
        routing: true,
        parent: 'app1/src/app/app.routes.ts',
      });

      // ASSERT
      expect(tree.read('my-lib/src/index.ts', 'utf-8')).toMatchSnapshot();
      expect(
        tree.read('my-lib/src/lib/lib.routes.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(
        tree.read('app1/src/app/app.routes.ts', 'utf-8')
      ).toMatchSnapshot();
    });

    it('should generate a library with a standalone component as entry point with routing setup and attach it to parent module as a lazy child', async () => {
      // ARRANGE
      await generateTestApplication(tree, {
        directory: 'app1',
        routing: true,
        skipFormat: true,
      });

      // ACT
      await runLibraryGeneratorWithOpts({
        standalone: true,
        routing: true,
        lazy: true,
        parent: 'app1/src/app/app.routes.ts',
      });

      // ASSERT
      expect(tree.read('my-lib/src/index.ts', 'utf-8')).toMatchSnapshot();
      expect(
        tree.read('my-lib/src/lib/lib.routes.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(
        tree.read('app1/src/app/app.routes.ts', 'utf-8')
      ).toMatchSnapshot();
    });

    it('should generate a library with a standalone component as entry point with routing setup and attach it to standalone parent module as direct child', async () => {
      // ARRANGE
      await generateTestApplication(tree, {
        directory: 'app1',
        routing: true,
        standalone: true,
        skipFormat: true,
      });

      // ACT
      await runLibraryGeneratorWithOpts({
        standalone: true,
        routing: true,
        parent: 'app1/src/app/app.routes.ts',
      });

      // ASSERT
      expect(tree.read('app1/src/app/app.routes.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { Route } from '@angular/router';
        import { myLibRoutes } from '@proj/my-lib';

        export const appRoutes: Route[] = [
            { path: 'my-lib', children: myLibRoutes },];
        "
      `);
    });

    it('should generate a library with a standalone component as entry point with routing setup and attach it to standalone parent module as a lazy child', async () => {
      // ARRANGE
      await generateTestApplication(tree, {
        directory: 'app1',
        routing: true,
        standalone: true,
        skipFormat: true,
      });

      // ACT
      await runLibraryGeneratorWithOpts({
        standalone: true,
        routing: true,
        lazy: true,
        parent: 'app1/src/app/app.routes.ts',
      });

      // ASSERT
      expect(tree.read('app1/src/app/app.routes.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { Route } from '@angular/router';

        export const appRoutes: Route[] = [
            { path: 'my-lib', loadChildren: () => import('@proj/my-lib').then(m => m.myLibRoutes) },];
        "
      `);
    });

    it('should generate a library with a standalone component as entry point with routing setup and attach it to standalone parent routes as direct child', async () => {
      // ARRANGE
      await runLibraryGeneratorWithOpts({
        standalone: true,
        routing: true,
      });

      // ACT
      await runLibraryGeneratorWithOpts({
        directory: 'second',
        standalone: true,
        routing: true,
        parent: 'my-lib/src/lib/lib.routes.ts',
      });

      // ASSERT
      expect(
        tree.read('my-lib/src/lib/lib.routes.ts', 'utf-8')
      ).toMatchSnapshot();
    });

    it('should generate a library with a standalone component as entry point with routing setup and attach it to standalone parent routes as a lazy child', async () => {
      // ARRANGE
      await runLibraryGeneratorWithOpts({
        standalone: true,
        routing: true,
      });

      // ACT
      await runLibraryGeneratorWithOpts({
        directory: 'second',
        standalone: true,
        routing: true,
        lazy: true,
        parent: 'my-lib/src/lib/lib.routes.ts',
      });

      // ASSERT
      expect(
        tree.read('my-lib/src/lib/lib.routes.ts', 'utf-8')
      ).toMatchSnapshot();
    });

    it('should generate a library with a standalone component as entry point following SFC pattern', async () => {
      await runLibraryGeneratorWithOpts({
        standalone: true,
        inlineStyle: true,
        inlineTemplate: true,
      });

      expect(tree.read('my-lib/src/index.ts', 'utf-8')).toMatchSnapshot();
      expect(
        tree.read('my-lib/src/lib/my-lib/my-lib.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(
        tree.read('my-lib/src/lib/my-lib/my-lib.spec.ts', 'utf-8')
      ).toMatchSnapshot();
    });

    it('should generate a library with a standalone component as entry point and skip tests', async () => {
      await runLibraryGeneratorWithOpts({
        standalone: true,
        inlineStyle: true,
        inlineTemplate: true,
        skipTests: true,
      });

      expect(tree.read('my-lib/src/index.ts', 'utf-8')).toMatchSnapshot();
      expect(
        tree.read('my-lib/src/lib/my-lib/my-lib.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(tree.exists('my-lib/src/lib/my-lib/my-lib.spec.ts')).toBeFalsy();
    });

    it('should generate a library with a standalone component as entry point and set up view encapsulation and change detection', async () => {
      await runLibraryGeneratorWithOpts({
        standalone: true,
        inlineStyle: true,
        inlineTemplate: true,
        viewEncapsulation: 'ShadowDom',
        changeDetection: 'OnPush',
      });

      expect(tree.read('my-lib/src/index.ts', 'utf-8')).toMatchSnapshot();
      expect(
        tree.read('my-lib/src/lib/my-lib/my-lib.ts', 'utf-8')
      ).toMatchSnapshot();
    });

    it('should not opt out of the default change detection strategy when not specified on Angular >= 22', async () => {
      await runLibraryGeneratorWithOpts({
        standalone: true,
        inlineStyle: true,
        inlineTemplate: true,
      });

      expect(tree.read('my-lib/src/lib/my-lib/my-lib.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { Component } from '@angular/core';

        @Component({
          selector: 'lib-my-lib',
          imports: [],
          template: \`<p>MyLib works!</p>\`,
          styles: \`\`
        })
        export class MyLib {}
        "
      `);
    });
  });

  describe('angular compat support', () => {
    it('should set "typeCheckHostBindings" to true when strict is enabled for Angular v20 only', async () => {
      updateJson(tree, 'package.json', (json) => ({
        ...json,
        dependencies: {
          ...json.dependencies,
          '@angular/core': '~20.0.0',
        },
      }));

      await runLibraryGeneratorWithOpts();

      expect(readJson(tree, 'my-lib/tsconfig.json').angularCompilerOptions)
        .toMatchInlineSnapshot(`
        {
          "enableI18nLegacyMessageIdFormat": false,
          "strictInjectionParameters": true,
          "strictInputAccessModifiers": true,
          "strictTemplates": true,
          "typeCheckHostBindings": true,
        }
      `);
    });

    it('should install vitest v3 when using vitest-analog with Angular v20', async () => {
      updateJson(tree, 'package.json', (json) => ({
        ...json,
        dependencies: {
          ...json.dependencies,
          '@angular/core': '~20.3.0',
        },
      }));

      await runLibraryGeneratorWithOpts({
        unitTestRunner: UnitTestRunner.VitestAnalog,
      });

      const { devDependencies } = readJson(tree, 'package.json');
      expect(devDependencies['vitest']).toBe(
        backwardCompatibleVersions[20].vitestVersion
      );
      expect(devDependencies['jsdom']).toBe(
        backwardCompatibleVersions[20].jsdomVersion
      );
    });
  });

  describe('--skipTsConfig', () => {
    it('should not update root tsconfig.base.json when skipTsConfig=true', async () => {
      // ARRANGE
      const originalTsConfig = readJson(tree, 'tsconfig.base.json');

      // ACT
      await runLibraryGeneratorWithOpts({
        skipTsConfig: true,
      });

      // ASSERT
      const updatedTsConfig = readJson(tree, 'tsconfig.base.json');
      expect(updatedTsConfig.compilerOptions.paths).toEqual(
        originalTsConfig.compilerOptions.paths
      );
      expect(
        updatedTsConfig.compilerOptions.paths['@proj/my-lib']
      ).toBeUndefined();
    });

    it('should update root tsconfig.base.json when skipTsConfig=false (default)', async () => {
      // ACT
      await runLibraryGeneratorWithOpts({
        skipTsConfig: false,
      });

      // ASSERT
      const tsconfigJson = readJson(tree, 'tsconfig.base.json');
      expect(tsconfigJson.compilerOptions.paths['@proj/my-lib']).toEqual([
        './my-lib/src/index.ts',
      ]);
    });

    it('should update root tsconfig.base.json when skipTsConfig is not specified (default behavior)', async () => {
      // ACT
      await runLibraryGeneratorWithOpts();

      // ASSERT
      const tsconfigJson = readJson(tree, 'tsconfig.base.json');
      expect(tsconfigJson.compilerOptions.paths['@proj/my-lib']).toEqual([
        './my-lib/src/index.ts',
      ]);
    });
  });
});
