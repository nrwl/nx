import '@nx/devkit/internal-testing-utils/mock-project-graph';

import {
  getPackageManagerCommand,
  type NxJsonConfiguration,
} from '@nx/devkit/workspace';
import {
  getProjects,
  readJson,
  readProjectConfiguration,
  Tree,
  updateJson,
  writeJson,
} from '@nx/devkit/generators';
import { output } from '@nx/devkit/utils';
import { withPnpm } from '@nx/devkit/internal-testing-utils';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { libraryGenerator } from './library';
import type { LibraryGeneratorSchema } from './schema';

function readTargets(tree: Tree, projectName: string) {
  const { targets } = readProjectConfiguration(tree, projectName);
  if (!targets) {
    throw new Error(`Project "${projectName}" has no targets.`);
  }
  return targets;
}

describe('lib', () => {
  let tree: Tree;
  let envBackup: string | undefined;
  const defaultOptions: Partial<LibraryGeneratorSchema> = {
    skipTsConfig: false,
    includeBabelRc: false,
    unitTestRunner: 'jest',
    skipFormat: false,
    linter: 'eslint',
    testEnvironment: 'jsdom',
    js: false,
    strict: true,
    config: 'project',
  };

  beforeEach(() => {
    envBackup = process.env.ESLINT_USE_FLAT_CONFIG;
    delete process.env.ESLINT_USE_FLAT_CONFIG;
    tree = createTreeWithEmptyWorkspace();
    tree.write('/.gitignore', '');
  });

  afterEach(() => {
    if (envBackup === undefined) {
      delete process.env.ESLINT_USE_FLAT_CONFIG;
    } else {
      process.env.ESLINT_USE_FLAT_CONFIG = envBackup;
    }
  });

  describe('pnpm 11 build scripts', () => {
    it('should deny the esbuild build script for the esbuild bundler', async () => {
      await withPnpm(tree, '11.2.2', () =>
        libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          bundler: 'esbuild',
          unitTestRunner: 'none',
          linter: 'none',
        } as LibraryGeneratorSchema)
      );

      expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toMatch(
        /['"]?esbuild['"]?: false/
      );
    });

    it('should deny the @swc/core build script for the swc bundler', async () => {
      await withPnpm(tree, '11.2.2', () =>
        libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          bundler: 'swc',
          unitTestRunner: 'none',
          linter: 'none',
        } as LibraryGeneratorSchema)
      );

      expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toMatch(
        /['"]@swc\/core['"]: false/
      );
    });
  });

  it.each`
    bundler
    ${'esbuild'}
    ${'none'}
    ${'rollup'}
    ${'swc'}
    ${'tsc'}
    ${'vite'}
  `(
    'should generate tsconfig.lib.json with integrated setup when bundler=$bundler',
    async ({ bundler }) => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        bundler,
        unitTestRunner: 'none',
        linter: 'none',
      });

      const { compilerOptions } = readJson(tree, 'my-lib/tsconfig.lib.json');
      expect(compilerOptions).toEqual(
        expect.objectContaining({
          outDir: '../dist/out-tsc',
          declaration: true,
        })
      );
      // check a few options set in the TS solution setup are not set
      expect(compilerOptions.rootDir).not.toBeDefined();
      expect(compilerOptions.tsBuildInfoFile).not.toBeDefined();
      expect(compilerOptions.emitDeclarationOnly).not.toBeDefined();
    }
  );

  it('should not change a typecheck-only @nx/js/typescript registration outside TS solution setups', async () => {
    updateJson(tree, 'nx.json', (json) => {
      json.plugins = [
        {
          plugin: '@nx/js/typescript',
          options: { typecheck: { targetName: 'typecheck' } },
        },
      ];
      return json;
    });

    await libraryGenerator(tree, {
      ...defaultOptions,
      directory: 'my-lib',
      bundler: 'tsc',
    });

    expect(
      readJson<NxJsonConfiguration>(tree, 'nx.json').plugins?.filter(
        (p) => typeof p !== 'string' && p.plugin === '@nx/js/typescript'
      )
    ).toEqual([
      {
        plugin: '@nx/js/typescript',
        options: { typecheck: { targetName: 'typecheck' } },
      },
    ]);
    expect(
      readProjectConfiguration(tree, 'my-lib').targets?.build?.executor
    ).toBe('@nx/js:tsc');
  });

  describe('configs', () => {
    it('should generate an empty ts lib using --config=npm-scripts', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        config: 'npm-scripts',
      });
      expect(readJson(tree, '/my-lib/package.json')).toEqual({
        name: '@proj/my-lib',
        private: true,
        version: '0.0.1',
        scripts: {
          build: "echo 'implement build'",
          test: "echo 'implement test'",
        },
        dependencies: {},
      });

      expect(tree.exists('my-lib/src/index.ts')).toBeTruthy();
      expect(tree.exists('my-lib/src/lib/my-lib.ts')).toBeTruthy();

      // unitTestRunner property is ignored.
      // It only works with our executors.
      expect(tree.exists('my-lib/src/lib/my-lib.spec.ts')).toBeFalsy();

      // `npm-scripts` forces `linter: 'none'` after `normalizeLinterOption` has
      // already resolved it — nothing else catches a regression there.
      expect(tree.exists('my-lib/eslint.config.mjs')).toBeFalsy();
    });

    it('should generate an empty ts lib using --config=project', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        config: 'project',
      });
      const projectConfig = readProjectConfiguration(tree, 'my-lib');
      expect(projectConfig.root).toEqual('my-lib');
    });

    it('should generate an empty ts lib using --config=workspace', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        config: 'workspace',
      });
      const projectConfig = readProjectConfiguration(tree, 'my-lib');
      expect(projectConfig.root).toEqual('my-lib');
    });
  });

  describe('shared options', () => {
    describe('not-nested', () => {
      it('should update tags', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          tags: 'one,two',
        });
        const projects = Object.fromEntries(getProjects(tree));
        expect(projects).toMatchObject({
          'my-lib': {
            tags: ['one', 'two'],
          },
        });
      });

      it('should update root tsconfig.base.json', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
        });
        const tsconfigJson = readJson(tree, '/tsconfig.base.json');
        expect(tsconfigJson.compilerOptions.paths['@proj/my-lib']).toEqual([
          './my-lib/src/index.ts',
        ]);
      });

      it('should update root tsconfig.json when no tsconfig.base.json', async () => {
        tree.rename('tsconfig.base.json', 'tsconfig.json');

        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
        });

        const tsconfigJson = readJson(tree, 'tsconfig.json');
        expect(tsconfigJson.compilerOptions.paths['@proj/my-lib']).toEqual([
          './my-lib/src/index.ts',
        ]);
      });

      it('should update root tsconfig.base.json (no existing path mappings)', async () => {
        updateJson(tree, 'tsconfig.base.json', (json) => {
          json.compilerOptions.paths = undefined;
          return json;
        });

        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
        });
        const tsconfigJson = readJson(tree, '/tsconfig.base.json');
        expect(tsconfigJson.compilerOptions.paths['@proj/my-lib']).toEqual([
          './my-lib/src/index.ts',
        ]);
      });

      it('should create a local tsconfig.json', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
        });
        const tsconfigJson = readJson(tree, 'my-lib/tsconfig.json');
        expect(tsconfigJson).toMatchInlineSnapshot(`
          {
            "compilerOptions": {
              "forceConsistentCasingInFileNames": true,
              "importHelpers": true,
              "module": "commonjs",
              "noFallthroughCasesInSwitch": true,
              "noImplicitOverride": true,
              "noImplicitReturns": true,
              "noPropertyAccessFromIndexSignature": true,
              "strict": true,
            },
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
      });

      it('should extend from root tsconfig.json when no tsconfig.base.json', async () => {
        tree.rename('tsconfig.base.json', 'tsconfig.json');

        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
        });

        const tsconfigJson = readJson(tree, 'my-lib/tsconfig.json');
        expect(tsconfigJson.extends).toBe('../tsconfig.json');
      });
    });

    describe('nested', () => {
      it('should update tags', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          name: 'my-lib',
          directory: 'my-dir/my-lib',
          tags: 'one',
        });
        let projects = Object.fromEntries(getProjects(tree));
        expect(projects).toMatchObject({
          'my-lib': {
            tags: ['one'],
          },
        });

        await libraryGenerator(tree, {
          ...defaultOptions,
          name: 'my-lib2',
          directory: 'my-dir/my-lib-2',
          tags: 'one,two',
        });
        projects = Object.fromEntries(getProjects(tree));
        expect(projects).toMatchObject({
          'my-lib': {
            tags: ['one'],
          },
          'my-lib2': {
            tags: ['one', 'two'],
          },
        });
      });

      it('should generate files', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          name: 'my-lib',
          directory: 'my-dir/my-lib',
        });
        expect(tree.exists(`my-dir/my-lib/jest.config.cts`)).toBeTruthy();
        expect(tree.exists('my-dir/my-lib/src/index.ts')).toBeTruthy();
        expect(tree.exists('my-dir/my-lib/src/lib/my-lib.ts')).toBeTruthy();
        expect(
          tree.exists('my-dir/my-lib/src/lib/my-lib.spec.ts')
        ).toBeTruthy();
        expect(tree.exists('my-dir/my-lib/src/index.ts')).toBeTruthy();
        expect(tree.exists(`my-dir/my-lib/eslint.config.mjs`)).toBeTruthy();
        expect(tree.exists(`my-dir/my-lib/package.json`)).toBeTruthy();
      });

      it('should update project configuration', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          name: 'my-lib',
          directory: 'my-dir/my-lib',
          config: 'workspace',
        });

        expect(readProjectConfiguration(tree, 'my-lib').root).toEqual(
          'my-dir/my-lib'
        );
      });

      it('should update root tsconfig.base.json', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          name: 'my-lib',
          directory: 'my-dir/my-lib',
        });
        const tsconfigJson = readJson(tree, '/tsconfig.base.json');
        expect(tsconfigJson.compilerOptions.paths['@proj/my-lib']).toEqual([
          './my-dir/my-lib/src/index.ts',
        ]);
        expect(tsconfigJson.compilerOptions.paths['my-lib/*']).toBeUndefined();
      });

      it('should update root tsconfig.json when no tsconfig.base.json', async () => {
        tree.rename('tsconfig.base.json', 'tsconfig.json');

        await libraryGenerator(tree, {
          ...defaultOptions,
          name: 'my-lib',
          directory: 'my-dir/my-lib',
        });

        const tsconfigJson = readJson(tree, '/tsconfig.json');
        expect(tsconfigJson.compilerOptions.paths['@proj/my-lib']).toEqual([
          './my-dir/my-lib/src/index.ts',
        ]);
        expect(tsconfigJson.compilerOptions.paths['my-lib/*']).toBeUndefined();
      });

      it('should create a local tsconfig.json', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          name: 'my-lib',
          directory: 'my-dir/my-lib',
        });

        const tsconfigJson = readJson(tree, 'my-dir/my-lib/tsconfig.json');
        expect(tsconfigJson.references).toEqual([
          {
            path: './tsconfig.lib.json',
          },
          {
            path: './tsconfig.spec.json',
          },
        ]);
      });

      it('should extend from root tsconfig.base.json', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          name: 'my-lib',
          directory: 'my-dir/my-lib',
        });

        const tsconfigJson = readJson(tree, 'my-dir/my-lib/tsconfig.json');
        expect(tsconfigJson.extends).toBe('../../tsconfig.base.json');
      });

      it('should extend from root tsconfig.json when no tsconfig.base.json', async () => {
        tree.rename('tsconfig.base.json', 'tsconfig.json');

        await libraryGenerator(tree, {
          ...defaultOptions,
          name: 'my-lib',
          directory: 'my-dir/my-lib',
        });

        const tsconfigJson = readJson(tree, 'my-dir/my-lib/tsconfig.json');
        expect(tsconfigJson.extends).toBe('../../tsconfig.json');
      });
    });

    describe('--no-strict', () => {
      it('should update the projects tsconfig with strict false', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          strict: false,
        });
        const tsconfigJson = readJson(tree, '/my-lib/tsconfig.json');

        expect(
          tsconfigJson.compilerOptions?.forceConsistentCasingInFileNames
        ).not.toBeDefined();
        expect(tsconfigJson.compilerOptions?.strict).not.toBeDefined();
        expect(
          tsconfigJson.compilerOptions?.noImplicitOverride
        ).not.toBeDefined();
        expect(
          tsconfigJson.compilerOptions?.noPropertyAccessFromIndexSignature
        ).not.toBeDefined();
        expect(
          tsconfigJson.compilerOptions?.noImplicitReturns
        ).not.toBeDefined();
        expect(
          tsconfigJson.compilerOptions?.noFallthroughCasesInSwitch
        ).not.toBeDefined();
      });

      it('should default to strict true', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
        });
        const tsconfigJson = readJson(tree, '/my-lib/tsconfig.json');

        expect(tsconfigJson.compilerOptions.strict).toBeTruthy();
        expect(
          tsconfigJson.compilerOptions.forceConsistentCasingInFileNames
        ).toBeTruthy();
        expect(tsconfigJson.compilerOptions.noImplicitReturns).toBeTruthy();
        expect(
          tsconfigJson.compilerOptions.noFallthroughCasesInSwitch
        ).toBeTruthy();
      });
    });

    describe('--importPath', () => {
      it('should update the tsconfig with the given import path', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          name: 'my-lib',
          directory: 'my-dir/my-lib',
          importPath: '@myorg/lib',
        });
        const tsconfigJson = readJson(tree, '/tsconfig.base.json');

        expect(tsconfigJson.compilerOptions.paths['@myorg/lib']).toBeDefined();
      });

      it('should fail if the same importPath has already been used', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'myLib1',
          importPath: '@myorg/lib',
        });

        try {
          await libraryGenerator(tree, {
            ...defaultOptions,
            directory: 'myLib2',
            importPath: '@myorg/lib',
          });
        } catch (e) {
          expect(e).toHaveProperty(
            'message',
            expect.stringContaining(
              'You already have a library using the import path'
            )
          );
        }

        expect.assertions(1);
      });

      it('should provide a default import path using npm scope', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
        });

        const tsconfigJson = readJson(tree, '/tsconfig.base.json');
        expect(
          tsconfigJson.compilerOptions.paths['@proj/my-lib']
        ).toBeDefined();
      });

      it('should read import path from existing name in package.json', async () => {
        updateJson(tree, 'package.json', (json) => {
          json.name = '@acme/core';
          return json;
        });
        await libraryGenerator(tree, {
          ...defaultOptions,
          name: 'my-lib',
          directory: '.',
        });

        const tsconfigJson = readJson(tree, '/tsconfig.base.json');
        expect(tsconfigJson.compilerOptions.paths['@acme/core']).toBeDefined();
      });
    });
  });

  describe('--linter', () => {
    it('should add eslint dependencies', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
      });

      const packageJson = readJson(tree, 'package.json');
      expect(packageJson.devDependencies['eslint']).toBeDefined();
      expect(packageJson.devDependencies['@nx/eslint']).toBeDefined();
      expect(packageJson.devDependencies['@nx/eslint-plugin']).toBeDefined();
    });

    it.each`
      bundler      | expectedIgnoredFile
      ${'rollup'}  | ${'{projectRoot}/rollup.config.{js,ts,mjs,mts,cjs,cts}'}
      ${'esbuild'} | ${'{projectRoot}/esbuild.config.{js,ts,mjs,mts}'}
      ${'vite'}    | ${'{projectRoot}/vite.config.{js,ts,mjs,mts}'}
    `(
      'should ignore $expectedIgnoredFile when bundler=$bundler',
      async ({ bundler, expectedIgnoredFile }) => {
        process.env.ESLINT_USE_FLAT_CONFIG = 'false';
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          linter: 'eslint',
          bundler,
        });

        expect(
          readJson(tree, 'my-lib/.eslintrc.json').overrides
        ).toContainEqual({
          files: ['*.json'],
          parser: 'jsonc-eslint-parser',
          rules: {
            '@nx/dependency-checks': [
              'error',
              {
                ignoredFiles: [
                  '{projectRoot}/eslint.config.{js,cjs,mjs,ts,cts,mts}',
                  expectedIgnoredFile,
                ],
              },
            ],
          },
        });
      }
    );

    it('should ignore rollup and vitest config files when bundler=rollup and unitTestRunner=vitest', async () => {
      process.env.ESLINT_USE_FLAT_CONFIG = 'false';
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        linter: 'eslint',
        bundler: 'rollup',
        unitTestRunner: 'vitest',
      });

      expect(readJson(tree, 'my-lib/.eslintrc.json').overrides).toContainEqual({
        files: ['*.json'],
        parser: 'jsonc-eslint-parser',
        rules: {
          '@nx/dependency-checks': [
            'error',
            {
              ignoredFiles: [
                '{projectRoot}/eslint.config.{js,cjs,mjs,ts,cts,mts}',
                '{projectRoot}/rollup.config.{js,ts,mjs,mts,cjs,cts}',
                '{projectRoot}/vitest.config.{js,ts,mjs,mts}',
              ],
            },
          ],
        },
      });
    });

    it('should ignore esbuild and vitest config files when bundler=esbuild and unitTestRunner=vitest', async () => {
      process.env.ESLINT_USE_FLAT_CONFIG = 'false';
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        linter: 'eslint',
        bundler: 'esbuild',
        unitTestRunner: 'vitest',
      });

      expect(readJson(tree, 'my-lib/.eslintrc.json').overrides).toContainEqual({
        files: ['*.json'],
        parser: 'jsonc-eslint-parser',
        rules: {
          '@nx/dependency-checks': [
            'error',
            {
              ignoredFiles: [
                '{projectRoot}/eslint.config.{js,cjs,mjs,ts,cts,mts}',
                '{projectRoot}/esbuild.config.{js,ts,mjs,mts}',
                '{projectRoot}/vitest.config.{js,ts,mjs,mts}',
              ],
            },
          ],
        },
      });
    });

    describe('not nested', () => {
      it('should create a local .eslintrc.json', async () => {
        process.env.ESLINT_USE_FLAT_CONFIG = 'false';
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
        });

        const eslintJson = readJson(tree, 'my-lib/.eslintrc.json');
        expect(eslintJson).toMatchInlineSnapshot(`
          {
            "extends": [
              "../.eslintrc.json",
            ],
            "ignorePatterns": [
              "!**/*",
            ],
            "overrides": [
              {
                "files": [
                  "*.ts",
                  "*.tsx",
                  "*.js",
                  "*.jsx",
                ],
                "rules": {},
              },
              {
                "files": [
                  "*.ts",
                  "*.tsx",
                ],
                "rules": {},
              },
              {
                "files": [
                  "*.js",
                  "*.jsx",
                ],
                "rules": {},
              },
              {
                "files": [
                  "*.json",
                ],
                "parser": "jsonc-eslint-parser",
                "rules": {
                  "@nx/dependency-checks": [
                    "error",
                    {
                      "ignoredFiles": [
                        "{projectRoot}/eslint.config.{js,cjs,mjs,ts,cts,mts}",
                      ],
                    },
                  ],
                },
              },
            ],
          }
        `);
      });
    });

    describe('nested', () => {
      it('should create a local .eslintrc.json', async () => {
        process.env.ESLINT_USE_FLAT_CONFIG = 'false';
        await libraryGenerator(tree, {
          ...defaultOptions,
          name: 'my-lib',
          directory: 'my-dir/my-lib',
        });

        const eslintJson = readJson(tree, 'my-dir/my-lib/.eslintrc.json');
        expect(eslintJson).toMatchInlineSnapshot(`
          {
            "extends": [
              "../../.eslintrc.json",
            ],
            "ignorePatterns": [
              "!**/*",
            ],
            "overrides": [
              {
                "files": [
                  "*.ts",
                  "*.tsx",
                  "*.js",
                  "*.jsx",
                ],
                "rules": {},
              },
              {
                "files": [
                  "*.ts",
                  "*.tsx",
                ],
                "rules": {},
              },
              {
                "files": [
                  "*.js",
                  "*.jsx",
                ],
                "rules": {},
              },
              {
                "files": [
                  "*.json",
                ],
                "parser": "jsonc-eslint-parser",
                "rules": {
                  "@nx/dependency-checks": [
                    "error",
                    {
                      "ignoredFiles": [
                        "{projectRoot}/eslint.config.{js,cjs,mjs,ts,cts,mts}",
                      ],
                    },
                  ],
                },
              },
            ],
          }
        `);
      });
    });

    describe('--js flag', () => {
      it('should generate js files instead of ts files', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          js: true,
        });
        expect(tree.exists(`my-lib/jest.config.js`)).toBeTruthy();
        expect(tree.exists('my-lib/src/index.js')).toBeTruthy();
        expect(tree.exists('my-lib/src/lib/my-lib.js')).toBeTruthy();
        expect(tree.exists('my-lib/src/lib/my-lib.spec.js')).toBeTruthy();
      });

      it('should update tsconfig.json with compilerOptions.allowJs: true', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          js: true,
        });
        expect(
          readJson(tree, 'my-lib/tsconfig.json').compilerOptions.allowJs
        ).toBeTruthy();
      });

      it('should update tsconfig.lib.json include with src/**/*.js glob', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          js: true,
        });
        expect(readJson(tree, 'my-lib/tsconfig.lib.json').include).toEqual([
          'src/**/*.ts',
          'src/**/*.js',
        ]);
      });

      it('should update root tsconfig.json with a js file path', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          js: true,
        });
        const tsconfigJson = readJson(tree, '/tsconfig.base.json');
        expect(tsconfigJson.compilerOptions.paths['@proj/my-lib']).toEqual([
          './my-lib/src/index.js',
        ]);
      });

      it('should generate js files for nested libs as well', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          name: 'my-lib',
          directory: 'my-dir/my-lib',
          js: true,
        });
        expect(tree.exists(`my-dir/my-lib/jest.config.js`)).toBeTruthy();
        expect(tree.exists('my-dir/my-lib/src/index.js')).toBeTruthy();
        expect(tree.exists('my-dir/my-lib/src/lib/my-lib.js')).toBeTruthy();
        expect(
          tree.exists('my-dir/my-lib/src/lib/my-lib.spec.js')
        ).toBeTruthy();
        expect(tree.exists('my-dir/my-lib/src/index.js')).toBeTruthy();
      });

      it('should configure the project for linting js files', async () => {
        process.env.ESLINT_USE_FLAT_CONFIG = 'false';
        await libraryGenerator(tree, {
          ...defaultOptions,
          name: 'my-lib',
          directory: 'my-dir/my-lib',
          js: true,
        });
        expect(readJson(tree, 'my-dir/my-lib/.eslintrc.json'))
          .toMatchInlineSnapshot(`
          {
            "extends": [
              "../../.eslintrc.json",
            ],
            "ignorePatterns": [
              "!**/*",
            ],
            "overrides": [
              {
                "files": [
                  "*.ts",
                  "*.tsx",
                  "*.js",
                  "*.jsx",
                ],
                "rules": {},
              },
              {
                "files": [
                  "*.ts",
                  "*.tsx",
                ],
                "rules": {},
              },
              {
                "files": [
                  "*.js",
                  "*.jsx",
                ],
                "rules": {},
              },
              {
                "files": [
                  "*.json",
                ],
                "parser": "jsonc-eslint-parser",
                "rules": {
                  "@nx/dependency-checks": [
                    "error",
                    {
                      "ignoredFiles": [
                        "{projectRoot}/eslint.config.{js,cjs,mjs,ts,cts,mts}",
                      ],
                    },
                  ],
                },
              },
            ],
          }
        `);
      });

      it('should not ignore "out-tsc" from eslint', async () => {
        process.env.ESLINT_USE_FLAT_CONFIG = 'false';
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          linter: 'eslint',
          bundler: 'none',
          unitTestRunner: 'none',
          skipFormat: true,
        });

        const eslintConfig = readJson(tree, 'my-lib/.eslintrc.json');
        expect(eslintConfig.ignorePatterns).not.toContain('**/out-tsc');
      });

      it('should not ignore "out-tsc" from eslint with flat config', async () => {
        tree.write('eslint.config.mjs', 'export default [];');

        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          linter: 'eslint',
          bundler: 'none',
          unitTestRunner: 'none',
          skipFormat: true,
        });

        const eslintConfig = tree.read('my-lib/eslint.config.mjs', 'utf-8');
        expect(eslintConfig).not.toContain('**/out-tsc');
      });
    });
  });

  describe('--unit-test-runner jest', () => {
    it.each`
      bundler
      ${'esbuild'}
      ${'none'}
      ${'tsc'}
      ${'vite'}
    `(
      'should generate test config with ts-jest when bundler=$bundler',
      async ({ bundler }) => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          unitTestRunner: 'jest',
          bundler,
        });

        expect(tree.exists('my-lib/tsconfig.spec.json')).toBeTruthy();
        expect(tree.exists('my-lib/src/lib/my-lib.spec.ts')).toBeTruthy();
        expect(tree.exists('my-lib/jest.config.cts')).toBeTruthy();
        expect(tree.read('my-lib/jest.config.cts', 'utf-8'))
          .toMatchInlineSnapshot(`
                  "module.exports = {
                    displayName: 'my-lib',
                    preset: '../jest.preset.js',
                    transform: {
                      '^.+\\\\.[tj]s$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.spec.json' }],
                    },
                    moduleFileExtensions: ['ts', 'js', 'html'],
                    coverageDirectory: '../coverage/my-lib',
                  };
                  "
              `);
        const readme = tree.read('my-lib/README.md', 'utf-8');
        expect(readme).toContain('nx test my-lib');
      }
    );

    it.each`
      bundler
      ${'swc'}
      ${'rollup'}
    `(
      'should generate test config with @swc/jest when bundler=$bundler',
      async ({ bundler }) => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          unitTestRunner: 'jest',
          bundler,
        });

        expect(tree.exists('my-lib/tsconfig.spec.json')).toBeTruthy();
        expect(tree.exists('my-lib/src/lib/my-lib.spec.ts')).toBeTruthy();
        expect(tree.exists('my-lib/jest.config.cts')).toBeTruthy();
        expect(tree.read('my-lib/jest.config.cts', 'utf-8'))
          .toMatchInlineSnapshot(`
                  "/* eslint-disable */
                  const { readFileSync } = require('fs');

                  // Reading the SWC compilation config and remove the "exclude"
                  // for the test files to be compiled by SWC
                  const { exclude: _, ...swcJestConfig } = JSON.parse(readFileSync(\`\${__dirname}/.swcrc\`, 'utf-8'));

                  // disable .swcrc look-up by SWC core because we're passing in swcJestConfig ourselves.
                  // If we do not disable this, SWC Core will read .swcrc and won't transform our test files due to "exclude"
                  if (swcJestConfig.swcrc === undefined) {
                    swcJestConfig.swcrc = false;
                  }

                  // Uncomment if using global setup/teardown files being transformed via swc
                  // https://nx.dev/nx-api/jest/documents/overview#global-setupteardown-with-nx-libraries
                  // jest needs EsModule Interop to find the default exported setup/teardown functions
                  // swcJestConfig.module.noInterop = false;

                  module.exports = {
                    displayName: 'my-lib',
                    preset: '../jest.preset.js',
                    transform: {
                      '^.+\\\\.[tj]s$': ['@swc/jest', swcJestConfig],
                    },
                    moduleFileExtensions: ['ts', 'js', 'html'],
                    testEnvironment: 'jsdom',
                    coverageDirectory: '../coverage/my-lib',
                  };
                  "
              `);
        const readme = tree.read('my-lib/README.md', 'utf-8');
        expect(readme).toContain('nx test my-lib');
        // assert the TS solution setup doesn't leak into the old/integrated setup
        expect(tree.exists('my-lib/.spec.swcrc')).toBeFalsy();
      }
    );

    it('should generate test configuration with swc and js', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        unitTestRunner: 'jest',
        bundler: 'swc',
        js: true,
      });

      expect(tree.exists('my-lib/tsconfig.spec.json')).toBeTruthy();
      expect(tree.exists('my-lib/jest.config.js')).toBeTruthy();
      expect(tree.exists('my-lib/src/lib/my-lib.spec.js')).toBeTruthy();

      expect(tree.exists(`my-lib/jest.config.js`)).toBeTruthy();
      expect(tree.read(`my-lib/jest.config.js`, 'utf-8')).toMatchSnapshot();
      const readme = tree.read('my-lib/README.md', 'utf-8');
      expect(readme).toContain('nx test my-lib');
    });

    describe('--buildable deprecation - replace with other options', () => {
      it('should NOT generate the build target if bundler is none', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          bundler: 'none',
        });

        const targets = readTargets(tree, 'my-lib');
        expect(targets.build).not.toBeDefined();
      });

      it('should still generate the build target if bundler is undefined', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
        });

        const config = readProjectConfiguration(tree, 'my-lib');
        expect(config.targets?.build).toBeDefined();
      });

      it('should generate the build target', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          bundler: 'tsc',
        });

        const config = readProjectConfiguration(tree, 'my-lib');
        expect(config.targets?.build).toEqual({
          executor: '@nx/js:tsc',
          options: {
            assets: ['my-lib/*.md'],
            main: 'my-lib/src/index.ts',
            outputPath: 'dist/my-lib',
            tsConfig: 'my-lib/tsconfig.lib.json',
          },
          outputs: ['{options.outputPath}'],
        });
      });

      it('should generate the build target for swc', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          bundler: 'swc',
        });

        const config = readProjectConfiguration(tree, 'my-lib');
        expect(config.targets?.build).toEqual({
          executor: '@nx/js:swc',
          options: {
            assets: ['my-lib/*.md'],
            main: 'my-lib/src/index.ts',
            outputPath: 'dist/my-lib',
            tsConfig: 'my-lib/tsconfig.lib.json',
          },
          outputs: ['{options.outputPath}'],
        });
      });

      it('should generate swcrc for swc', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          bundler: 'swc',
        });

        expect(tree.exists('my-lib/.swcrc')).toBeTruthy();
      });

      it('should setup jest project using swc', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          bundler: 'swc',
        });

        const jestConfig = tree.read('my-lib/jest.config.cts', 'utf-8');
        expect(jestConfig).toContain('@swc/jest');
      });

      it('should generate a package.json file', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          bundler: 'tsc',
        });

        expect(tree.exists('my-lib/package.json')).toBeTruthy();
      });
    });

    describe('--buildable -- make sure old schema still works - no breaking change', () => {
      it('should generate the build target', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          buildable: true,
          compiler: 'tsc',
        });

        const config = readProjectConfiguration(tree, 'my-lib');
        expect(config.targets?.build).toEqual({
          executor: '@nx/js:tsc',
          options: {
            assets: ['my-lib/*.md'],
            main: 'my-lib/src/index.ts',
            outputPath: 'dist/my-lib',
            tsConfig: 'my-lib/tsconfig.lib.json',
          },
          outputs: ['{options.outputPath}'],
        });
      });

      it('should generate the build target for swc', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          buildable: true,
          compiler: 'swc',
        });

        const config = readProjectConfiguration(tree, 'my-lib');
        expect(config.targets?.build).toEqual({
          executor: '@nx/js:swc',
          options: {
            assets: ['my-lib/*.md'],
            main: 'my-lib/src/index.ts',
            outputPath: 'dist/my-lib',
            tsConfig: 'my-lib/tsconfig.lib.json',
          },
          outputs: ['{options.outputPath}'],
        });
      });

      it('should generate swcrc for swc', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          buildable: true,
          compiler: 'swc',
        });

        expect(tree.exists('my-lib/.swcrc')).toBeTruthy();
      });

      it('should setup jest project using swc', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          buildable: true,
          compiler: 'swc',
        });

        const jestConfig = tree.read('my-lib/jest.config.cts', 'utf-8');
        expect(jestConfig).toContain('@swc/jest');
      });

      it('should generate a package.json file', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          buildable: true,
          compiler: 'tsc',
        });

        expect(tree.exists('my-lib/package.json')).toBeTruthy();
      });
    });

    describe('bundler=rollup - no compiler', () => {
      it('should generate correct options for build', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          bundler: 'rollup',
        });

        const pkgJson = readJson(tree, 'my-lib/package.json');
        expect(pkgJson.type).not.toBeDefined();
      });

      it('should always set compiler to swc if bundler is rollup', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          bundler: 'rollup',
        });
      });
    });

    describe('--publishable', () => {
      it('should generate the build target', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          publishable: true,
          importPath: '@proj/my-lib',
          bundler: 'tsc',
        });

        const config = readProjectConfiguration(tree, 'my-lib');
        expect(config.targets?.build).toEqual({
          executor: '@nx/js:tsc',
          options: {
            assets: ['my-lib/*.md'],
            main: 'my-lib/src/index.ts',
            outputPath: 'dist/my-lib',
            tsConfig: 'my-lib/tsconfig.lib.json',
          },
          outputs: ['{options.outputPath}'],
        });
      });

      it('should update the nx-release-publish target to specify dist/{projectRoot} as the package root', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          publishable: true,
          importPath: '@proj/my-lib',
          bundler: 'tsc',
        });

        const config = readProjectConfiguration(tree, 'my-lib');
        expect(config.targets?.['nx-release-publish']).toEqual({
          options: {
            packageRoot: 'dist/{projectRoot}',
          },
        });
      });

      describe('nx release config', () => {
        it('should not change preVersionCommand if it already exists', async () => {
          updateJson(tree, 'nx.json', (json) => {
            json.release = {
              version: {
                preVersionCommand: 'echo "hello world"',
              },
            };
            return json;
          });

          await libraryGenerator(tree, {
            ...defaultOptions,
            directory: 'my-lib',
            publishable: true,
            importPath: '@proj/my-lib',
            bundler: 'tsc',
          });

          const nxJson = readJson(tree, 'nx.json');
          expect(nxJson.release).toEqual({
            version: {
              preVersionCommand: 'echo "hello world"',
            },
          });
        });

        it('should not add projects if no release config exists', async () => {
          updateJson(tree, 'nx.json', (json) => {
            delete json.release;
            return json;
          });

          await libraryGenerator(tree, {
            ...defaultOptions,
            directory: 'my-lib',
            publishable: true,
            importPath: '@proj/my-lib',
            bundler: 'tsc',
          });

          const nxJson = readJson(tree, 'nx.json');
          expect(nxJson.release).toEqual({
            version: {
              preVersionCommand: `${
                getPackageManagerCommand().exec
              } nx run-many -t build`,
            },
          });
        });

        it("should not add projects if release config exists but doesn't specify groups or projects", async () => {
          const existingReleaseConfig = {
            version: {
              git: {},
            },
            changelog: {
              projectChangelogs: true,
            },
          };
          updateJson(tree, 'nx.json', (json) => {
            json.release = existingReleaseConfig;
            return json;
          });

          await libraryGenerator(tree, {
            ...defaultOptions,
            directory: 'my-lib',
            publishable: true,
            importPath: '@proj/my-lib',
            bundler: 'tsc',
          });

          const nxJson = readJson(tree, 'nx.json');
          expect(nxJson.release).toEqual({
            ...existingReleaseConfig,
            version: {
              ...existingReleaseConfig.version,
              preVersionCommand: `${
                getPackageManagerCommand().exec
              } nx run-many -t build`,
            },
          });
        });

        it('should not change projects if it already exists as a string and matches the new project', async () => {
          updateJson(tree, 'nx.json', (json) => {
            json.release = {
              projects: '*',
            };
            return json;
          });

          await libraryGenerator(tree, {
            ...defaultOptions,
            directory: 'my-lib',
            publishable: true,
            importPath: '@proj/my-lib',
            bundler: 'tsc',
          });

          const nxJson = readJson(tree, 'nx.json');
          expect(nxJson.release).toEqual({
            projects: '*',
            version: {
              preVersionCommand: `${
                getPackageManagerCommand().exec
              } nx run-many -t build`,
            },
          });
        });

        it('should not change projects if it already exists as an array and matches the new project by name', async () => {
          updateJson(tree, 'nx.json', (json) => {
            json.release = {
              projects: ['something-else', 'my-lib'],
            };
            return json;
          });

          await libraryGenerator(tree, {
            ...defaultOptions,
            directory: 'my-lib',
            publishable: true,
            importPath: '@proj/my-lib',
            bundler: 'tsc',
          });

          const nxJson = readJson(tree, 'nx.json');
          expect(nxJson.release).toEqual({
            projects: ['something-else', 'my-lib'],
            version: {
              preVersionCommand: `${
                getPackageManagerCommand().exec
              } nx run-many -t build`,
            },
          });
        });

        it('should not change projects if it already exists and matches the new project by tag', async () => {
          updateJson(tree, 'nx.json', (json) => {
            json.release = {
              projects: ['tag:one'],
            };
            return json;
          });

          await libraryGenerator(tree, {
            ...defaultOptions,
            directory: 'my-lib',
            publishable: true,
            importPath: '@proj/my-lib',
            bundler: 'tsc',
            tags: 'one,two',
          });

          const nxJson = readJson(tree, 'nx.json');
          expect(nxJson.release).toEqual({
            projects: ['tag:one'],
            version: {
              preVersionCommand: `${
                getPackageManagerCommand().exec
              } nx run-many -t build`,
            },
          });
        });

        it('should not change projects if it already exists and matches the new project by root directory', async () => {
          updateJson(tree, 'nx.json', (json) => {
            json.release = {
              projects: ['packages/*'],
            };
            return json;
          });

          await libraryGenerator(tree, {
            ...defaultOptions,
            name: 'my-lib',
            publishable: true,
            importPath: '@proj/my-lib',
            bundler: 'tsc',
            directory: 'packages/my-lib',
          });

          const nxJson = readJson(tree, 'nx.json');
          expect(nxJson.release).toEqual({
            projects: ['packages/*'],
            version: {
              preVersionCommand: `${
                getPackageManagerCommand().exec
              } nx run-many -t build`,
            },
          });
        });

        it("should append project to projects if projects exists as an array, but doesn't already match the new project", async () => {
          updateJson(tree, 'nx.json', (json) => {
            json.release = {
              projects: ['something-else'],
            };
            return json;
          });

          await libraryGenerator(tree, {
            ...defaultOptions,
            directory: 'my-lib',
            publishable: true,
            importPath: '@proj/my-lib',
            bundler: 'tsc',
          });

          const nxJson = readJson(tree, 'nx.json');
          expect(nxJson.release).toEqual({
            projects: ['something-else', 'my-lib'],
            version: {
              preVersionCommand: `${
                getPackageManagerCommand().exec
              } nx run-many -t build`,
            },
          });
        });

        it("should convert projects to an array and append the new project to it if projects exists as a string, but doesn't already match the new project", async () => {
          updateJson(tree, 'nx.json', (json) => {
            json.release = {
              projects: 'packages',
            };
            return json;
          });

          await libraryGenerator(tree, {
            ...defaultOptions,
            directory: 'my-lib',
            publishable: true,
            importPath: '@proj/my-lib',
            bundler: 'tsc',
          });

          const nxJson = readJson(tree, 'nx.json');
          expect(nxJson.release).toEqual({
            projects: ['packages', 'my-lib'],
            version: {
              preVersionCommand: `${
                getPackageManagerCommand().exec
              } nx run-many -t build`,
            },
          });
        });

        it('should not change projects if it already exists as groups config and matches the new project', async () => {
          const existingReleaseConfig = {
            groups: {
              group1: {
                projects: ['something-else'],
              },
              group2: {
                projects: ['my-lib'],
              },
            },
          };
          updateJson(tree, 'nx.json', (json) => {
            json.release = existingReleaseConfig;
            return json;
          });

          await libraryGenerator(tree, {
            ...defaultOptions,
            directory: 'my-lib',
            publishable: true,
            importPath: '@proj/my-lib',
            bundler: 'tsc',
          });

          const nxJson = readJson(tree, 'nx.json');
          expect(nxJson.release).toEqual({
            groups: existingReleaseConfig.groups,
            version: {
              preVersionCommand: `${
                getPackageManagerCommand().exec
              } nx run-many -t build`,
            },
          });
        });

        it("should warn the user if their defined groups don't match the new project", async () => {
          const outputSpy = vi
            .spyOn(output, 'warn')
            .mockImplementationOnce(() => {
              return undefined as never;
            });

          const existingReleaseConfig = {
            groups: {
              group1: {
                projects: ['something-else'],
              },
              group2: {
                projects: ['other-thing'],
              },
            },
          };
          updateJson(tree, 'nx.json', (json) => {
            json.release = existingReleaseConfig;
            return json;
          });

          await libraryGenerator(tree, {
            ...defaultOptions,
            directory: 'my-lib',
            publishable: true,
            importPath: '@proj/my-lib',
            bundler: 'tsc',
          });

          const nxJson = readJson(tree, 'nx.json');
          expect(nxJson.release).toEqual({
            groups: existingReleaseConfig.groups,
            version: {
              preVersionCommand: `${
                getPackageManagerCommand().exec
              } nx run-many -t build`,
            },
          });
          expect(outputSpy).toHaveBeenCalledWith({
            title: `Could not find a release group that includes my-lib`,
            bodyLines: [
              `Ensure that my-lib is included in a release group's "projects" list in nx.json so it can be published with "nx release"`,
            ],
          });

          outputSpy.mockRestore();
        });
      });
    });

    describe('--includeBabelRc', () => {
      it('should generate a .babelrc when flag is set to true', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          includeBabelRc: true,
        });

        expect(tree.exists('my-lib/.babelrc')).toBeTruthy();
      });

      it('should not generate a .babelrc when flag is set to false', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          includeBabelRc: false,
        });

        expect(tree.exists('my-lib/.babelrc')).toBeFalsy();
      });

      it('should generate a .babelrc when includeBabelRc flag is true (even with swc bundler)', async () => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          bundler: 'swc',
          includeBabelRc: true,
        });

        expect(tree.exists('my-lib/.babelrc')).toBeTruthy();
        expect(tree.exists('my-lib/.swcrc')).toBeFalsy();
      });

      it('should generate a .babelrc when flag is set to true (even if there is no `@nx/web` plugin installed)', async () => {
        updateJson(tree, 'package.json', (json) => {
          json.devDependencies = {};
          return json;
        });

        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          includeBabelRc: true,
        });

        expect(tree.exists('my-lib/.babelrc')).toBeTruthy();

        const babelRc = readJson(tree, 'my-lib/.babelrc');
        expect(babelRc).toMatchInlineSnapshot(`
          {
            "presets": [
              [
                "@nx/js/babel",
                {
                  "useBuiltIns": "usage",
                },
              ],
            ],
          }
        `);
      });

      it('should not generate a .babelrc when flag is not set and there is NOT a `@nx/web` package installed', async () => {
        updateJson(tree, 'package.json', (json) => {
          json.devDependencies = {
            '@nx/angular': '1.1.1',
            '@nx/next': '1.1.1',
          };
          return json;
        });

        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          includeBabelRc: undefined,
        });

        expect(tree.exists('my-lib/.babelrc')).toBeFalsy();
      });
    });
  });

  describe('--unit-test-runner vitest', () => {
    it('should not add dependencies when --skipPackageJson', async () => {
      const before = readJson(tree, 'package.json');

      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        unitTestRunner: 'vitest',
        // `addLint` writes its own dependencies regardless of the flag.
        linter: 'none',
        skipPackageJson: true,
        skipFormat: true,
      });

      // Guards against the assertion passing because the vitest setup never ran.
      expect(tree.exists('my-lib/vitest.config.mts')).toBeTruthy();
      expect(readJson(tree, 'package.json')).toEqual(before);
    });
  });

  describe('--bundler=esbuild', () => {
    it('should add build with esbuild', async () => {
      process.env.ESLINT_USE_FLAT_CONFIG = 'false';
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        bundler: 'esbuild',
        unitTestRunner: 'none',
      });

      const project = readProjectConfiguration(tree, 'my-lib');
      expect(project.targets?.build).toMatchObject({
        executor: '@nx/esbuild:esbuild',
      });
      expect(readJson(tree, 'my-lib/.eslintrc.json').overrides).toContainEqual({
        files: ['*.json'],
        parser: 'jsonc-eslint-parser',
        rules: {
          '@nx/dependency-checks': [
            'error',
            {
              ignoredFiles: [
                '{projectRoot}/eslint.config.{js,cjs,mjs,ts,cts,mts}',
                '{projectRoot}/esbuild.config.{js,ts,mjs,mts}',
              ],
            },
          ],
        },
      });
    });

    it('should keep esbuild aligned with vite when generating mixed bundler libraries', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'esbuild-lib',
        bundler: 'esbuild',
        unitTestRunner: 'none',
      });
      const esbuildVersion = readJson(tree, 'package.json').devDependencies
        .esbuild;

      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'vite-lib',
        bundler: 'vite',
        unitTestRunner: 'none',
      });

      const packageJson = readJson(tree, 'package.json');
      expect(packageJson.devDependencies.esbuild).toBe(esbuildVersion);
    });
  });

  describe('--bundler=rollup', () => {
    it('should add build with rollup', async () => {
      process.env.ESLINT_USE_FLAT_CONFIG = 'false';
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        bundler: 'rollup',
        unitTestRunner: 'none',
      });

      expect(readJson(tree, 'my-lib/.eslintrc.json').overrides).toContainEqual({
        files: ['*.json'],
        parser: 'jsonc-eslint-parser',
        rules: {
          '@nx/dependency-checks': [
            'error',
            {
              ignoredFiles: [
                '{projectRoot}/eslint.config.{js,cjs,mjs,ts,cts,mts}',
                '{projectRoot}/rollup.config.{js,ts,mjs,mts,cjs,cts}',
              ],
            },
          ],
        },
      });
    });

    it('should create .babelrc when includeBabelRc is true with rollup bundler', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        bundler: 'rollup',
        includeBabelRc: true,
      });

      expect(tree.exists('my-lib/.babelrc')).toBeTruthy();
      const babelrc = readJson(tree, 'my-lib/.babelrc');
      expect(babelrc.presets).toEqual([
        ['@nx/js/babel', { useBuiltIns: 'usage' }],
      ]);

      // Should NOT create .swcrc when babel is explicitly requested
      expect(tree.exists('my-lib/.swcrc')).toBeFalsy();
    });

    it('should create .swcrc when includeBabelRc is false with rollup bundler', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        bundler: 'rollup',
        includeBabelRc: false,
      });

      expect(tree.exists('my-lib/.swcrc')).toBeTruthy();
      expect(tree.exists('my-lib/.babelrc')).toBeFalsy();
    });

    it('should create .swcrc when includeBabelRc is not set with rollup bundler (default behavior)', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        bundler: 'rollup',
      });

      expect(tree.exists('my-lib/.swcrc')).toBeTruthy();
      expect(tree.exists('my-lib/.babelrc')).toBeFalsy();
    });
  });

  describe('--bundler=none', () => {
    it('should not generate a package.json when bundler is none', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        bundler: 'none',
        unitTestRunner: 'none',
      });

      expect(tree.exists('my-lib/package.json')).toBe(false);
    });
  });

  describe('--minimal', () => {
    it('should generate a README.md when minimal is set to false', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        minimal: false,
      });

      expect(tree.exists('my-lib/README.md')).toBeTruthy();
    });

    it('should not generate a README.md when minimal is set to true', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        minimal: true,
      });

      expect(tree.exists('my-lib/README.md')).toBeFalsy();
    });

    it('should generate a README.md and add it to the build assets when buildable is true and minimal is false', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        bundler: 'tsc',
        minimal: false,
      });

      expect(tree.exists('my-lib/README.md')).toBeTruthy();

      const project = readProjectConfiguration(tree, 'my-lib');
      expect(project.targets?.build?.options.assets).toStrictEqual([
        'my-lib/*.md',
      ]);
    });

    it('should not generate a README.md when both bundler and minimal are set', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        bundler: 'tsc',
        minimal: true,
      });

      expect(tree.exists('my-lib/README.md')).toBeFalsy();

      const project = readProjectConfiguration(tree, 'my-lib');
      expect(project.targets?.build?.options.assets).toEqual([]);
    });
  });

  describe('--testEnvironment', () => {
    it('should generate a vitest config with testEnvironment set to node', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-node-lib',
        unitTestRunner: 'vitest',
        testEnvironment: 'node',
      });

      expect(tree.exists('my-node-lib/vite.config.ts')).toBe(false);
      const content = tree.read('my-node-lib/vitest.config.mts', 'utf-8');

      expect(content).toContain(`environment: 'node'`);
    });

    it('should generate a vitest config with testEnvironment set to jsdom by default', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-jsdom-lib',
        unitTestRunner: 'vitest',
        testEnvironment: undefined,
      });

      expect(tree.exists('my-jsdom-lib/vite.config.ts')).toBe(false);
      const content = tree.read('my-jsdom-lib/vitest.config.mts', 'utf-8');

      expect(content).toContain(`environment: 'jsdom'`);
    });
  });

  describe('--useProjectJson', () => {
    it('should generate the nx configuration in the package.json file when using --useProjectJson=false', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        bundler: 'none',
        linter: 'none',
        unitTestRunner: 'none',
        useProjectJson: false,
      });

      expect(tree.exists('my-lib/project.json')).toBe(false);
      expect(readJson(tree, 'my-lib/package.json')).toMatchInlineSnapshot(`
        {
          "dependencies": {},
          "name": "@proj/my-lib",
          "nx": {
            "name": "my-lib",
            "projectType": "library",
            "sourceRoot": "my-lib/src",
          },
          "private": true,
          "version": "0.0.1",
        }
      `);
    });

    it('should generate the nx configuration in the project.json file when using --useProjectJson=true', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        bundler: 'none',
        useProjectJson: true,
      });

      expect(readJson(tree, 'my-lib/project.json')).toMatchInlineSnapshot(`
        {
          "$schema": "../node_modules/nx/schemas/project-schema.json",
          "// targets": "to see all targets run: nx show project my-lib --web",
          "name": "my-lib",
          "projectType": "library",
          "sourceRoot": "my-lib/src",
          "tags": [],
          "targets": {},
        }
      `);
      expect(tree.exists('my-lib/package.json')).toBe(false);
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

    it.each`
      directory                  | expected
      ${'my-ts-lib'}             | ${'my-ts-lib'}
      ${'libs/my-ts-lib'}        | ${'libs/*'}
      ${'libs/shared/my-ts-lib'} | ${'libs/shared/*'}
    `(
      'should add "$expected" to the workspace when creating a library in "$directory" using pnpm',
      async ({ directory, expected }) => {
        tree.write('pnpm-workspace.yaml', '');

        await libraryGenerator(tree, {
          ...defaultOptions,
          directory,
        });

        expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toBe(
          `packages:\n  - '${expected}'\n`
        );
      }
    );

    it.each`
      directory                  | expected
      ${'my-ts-lib'}             | ${'my-ts-lib'}
      ${'libs/my-ts-lib'}        | ${'libs/*'}
      ${'libs/shared/my-ts-lib'} | ${'libs/shared/*'}
    `(
      'should add "$expected" to the workspace when creating a library in "$directory" using npm or yarn',
      async ({ directory, expected }) => {
        // ensure there's no pnpm-workspace.yaml, so it uses the package.json workspaces
        tree.delete('pnpm-workspace.yaml');

        await libraryGenerator(tree, {
          ...defaultOptions,
          directory,
        });

        expect(readJson(tree, 'package.json').workspaces).toContain(expected);
      }
    );

    it('should map non-buildable libraries to source', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-ts-lib',
        bundler: 'none',
        unitTestRunner: 'none',
        linter: 'none',
      });
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-js-lib',
        js: true,
        bundler: 'none',
        unitTestRunner: 'none',
        linter: 'none',
      });

      // Make sure keys are in idiomatic order
      expect(Object.keys(readJson(tree, 'my-ts-lib/package.json')))
        .toMatchInlineSnapshot(`
        [
          "name",
          "version",
          "private",
          "type",
          "main",
          "types",
          "exports",
          "dependencies",
        ]
      `);
      expect(readJson(tree, 'my-ts-lib/package.json')).toMatchInlineSnapshot(`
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
          "name": "@proj/my-ts-lib",
          "private": true,
          "type": "module",
          "types": "./src/index.ts",
          "version": "0.0.1",
        }
      `);
      expect(readJson(tree, 'my-js-lib/package.json')).toMatchInlineSnapshot(`
        {
          "dependencies": {},
          "exports": {
            ".": "./src/index.js",
            "./package.json": "./package.json",
          },
          "main": "./src/index.js",
          "name": "@proj/my-js-lib",
          "private": true,
          "type": "module",
          "types": "./src/index.js",
          "version": "0.0.1",
        }
      `);
    });

    it('should set "type: module" in package.json for bundler=tsc', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-ts-lib',
        bundler: 'tsc',
        unitTestRunner: 'none',
        linter: 'none',
      });

      expect(readJson(tree, 'my-ts-lib/package.json')).toMatchInlineSnapshot(`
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
          "name": "@proj/my-ts-lib",
          "private": true,
          "type": "module",
          "types": "./dist/index.d.ts",
          "version": "0.0.1",
        }
      `);
    });

    it('should set "type: module" in package.json for bundler=swc', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-ts-lib',
        bundler: 'swc',
        unitTestRunner: 'none',
        linter: 'none',
      });

      expect(readJson(tree, 'my-ts-lib/package.json')).toMatchInlineSnapshot(`
        {
          "dependencies": {
            "@swc/helpers": "~0.5.18",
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
          "name": "@proj/my-ts-lib",
          "private": true,
          "type": "module",
          "types": "./dist/index.d.ts",
          "version": "0.0.1",
        }
      `);
    });

    it('should set "type: es6" in .swcrc for bundler=swc', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-ts-lib',
        bundler: 'swc',
        unitTestRunner: 'none',
        linter: 'none',
      });

      expect(tree.read('my-ts-lib/.swcrc', 'utf-8')).toMatchInlineSnapshot(`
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
          "exclude": [
            "jest.config.[ct]s",
            ".*\\\\.spec.tsx?$",
            ".*\\\\.test.tsx?$",
            "./src/jest-setup.ts$",
            "./**/jest-setup.ts$",
            ".*.js$"
          ]
        }
        "
      `);
    });

    it('should generate relative import paths with file extension for bundler=tsc', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-ts-lib',
        bundler: 'tsc',
        unitTestRunner: 'jest',
        linter: 'none',
      });

      expect(tree.read('my-ts-lib/src/index.ts', 'utf-8')).toContain(
        `export * from './lib/my-ts-lib.js';`
      );
      expect(
        tree.read('my-ts-lib/src/lib/my-ts-lib.spec.ts', 'utf-8')
      ).toContain(`import { myTsLib } from './my-ts-lib.js';`);
    });

    it('should generate relative import paths with file extension for bundler=swc', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-ts-lib',
        bundler: 'swc',
        unitTestRunner: 'vitest',
        linter: 'none',
      });

      expect(tree.read('my-ts-lib/src/index.ts', 'utf-8')).toContain(
        `export * from './lib/my-ts-lib.js';`
      );
      expect(
        tree.read('my-ts-lib/src/lib/my-ts-lib.spec.ts', 'utf-8')
      ).toContain(`import { myTsLib } from './my-ts-lib.js';`);
    });

    it('should generate non-buildable setup', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        bundler: 'none',
        unitTestRunner: 'none',
        linter: 'none',
      });

      expect(readJson(tree, 'my-lib/package.json')).toMatchInlineSnapshot(`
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
          "name": "@proj/my-lib",
          "private": true,
          "type": "module",
          "types": "./src/index.ts",
          "version": "0.0.1",
        }
      `);
    });

    it.each`
      bundler
      ${'esbuild'}
      ${'none'}
      ${'rollup'}
      ${'swc'}
      ${'tsc'}
      ${'vite'}
    `(
      'should generate js test config with @swc/jest when bundler=$bundler',
      async ({ bundler }) => {
        await libraryGenerator(tree, {
          ...defaultOptions,
          directory: 'my-lib',
          unitTestRunner: 'jest',
          bundler,
          useProjectJson: false,
        });

        expect(readJson(tree, 'my-lib/tsconfig.spec.json').references).toEqual([
          { path: './tsconfig.lib.json' },
        ]);
        expect(tree.exists('my-lib/src/lib/my-lib.spec.ts')).toBeTruthy();
        expect(tree.exists('my-lib/jest.config.cts')).toBeTruthy();
        expect(tree.read('my-lib/jest.config.cts', 'utf-8'))
          .toMatchInlineSnapshot(`
                  "/* eslint-disable */
                  const { readFileSync } = require('fs');

                  // Reading the SWC compilation config for the spec files
                  const swcJestConfig = JSON.parse(readFileSync(\`\${__dirname}/.spec.swcrc\`, 'utf-8'));

                  // Disable .swcrc look-up by SWC core because we're passing in swcJestConfig ourselves
                  swcJestConfig.swcrc = false;

                  module.exports = {
                    displayName: '@proj/my-lib',
                    preset: '../jest.preset.js',
                    transform: {
                      '^.+\\\\.[tj]s$': ['@swc/jest', swcJestConfig],
                    },
                    moduleFileExtensions: ['ts', 'js', 'html'],
                    coverageDirectory: 'test-output/jest/coverage',
                  };
                  "
              `);
        expect(tree.read('my-lib/.spec.swcrc', 'utf-8')).toMatchInlineSnapshot(`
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
        expect(tree.read('my-lib/README.md', 'utf-8')).toContain(
          'nx test my-lib'
        );
      }
    );

    it('should not add/update a plugin registration for a non-buildable library when there is no build target', async () => {
      updateJson(tree, 'nx.json', (json) => {
        json.plugins ??= [];
        json.plugins.push({
          plugin: '@nx/js/typescript',
          options: {}, // by default, there's no build target
        });
        return json;
      });

      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'packages/my-lib',
        bundler: 'none',
        unitTestRunner: 'none',
        linter: 'none',
      });

      expect(readJson(tree, 'nx.json').plugins).toStrictEqual([
        {
          plugin: '@nx/js/typescript',
          options: {},
        },
      ]);
    });

    it('should not change the plugin registration for a non-buildable library when it has build options without skipBuildCheck', async () => {
      updateJson(tree, 'nx.json', (json) => {
        json.plugins ??= [];
        json.plugins.push({
          plugin: '@nx/js/typescript',
          options: {
            build: { targetName: 'build' },
          },
        });
        return json;
      });

      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'packages/my-lib',
        bundler: 'none',
        unitTestRunner: 'none',
        linter: 'none',
      });

      expect(readJson(tree, 'nx.json').plugins).toStrictEqual([
        {
          plugin: '@nx/js/typescript',
          options: {
            build: { targetName: 'build' },
          },
        },
      ]);
    });

    it('should exclude a non-buildable library from a plugin registration when it has build options with skipBuildCheck', async () => {
      updateJson(tree, 'nx.json', (json) => {
        json.plugins ??= [];
        json.plugins.push({
          plugin: '@nx/js/typescript',
          options: {
            build: { targetName: 'build', skipBuildCheck: true },
          },
        });
        return json;
      });

      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'packages/my-lib',
        bundler: 'none',
        unitTestRunner: 'none',
        linter: 'none',
      });

      expect(readJson(tree, 'nx.json').plugins).toStrictEqual([
        {
          plugin: '@nx/js/typescript',
          options: {
            build: { targetName: 'build', skipBuildCheck: true },
          },
          exclude: ['packages/my-lib/*'],
        },
        {
          plugin: '@nx/js/typescript',
          options: {
            typecheck: { targetName: 'typecheck' },
          },
          include: ['packages/my-lib/*'],
        },
      ]);
    });

    it('should exclude a buildable library from a plugin registration and create a new plugin registration when it does not have a build target', async () => {
      updateJson(tree, 'nx.json', (json) => {
        json.plugins ??= [];
        json.plugins.push({
          plugin: '@nx/js/typescript',
          options: {},
        });
        return json;
      });

      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'packages/my-lib',
        bundler: 'tsc',
        unitTestRunner: 'none',
        linter: 'none',
      });

      expect(readJson(tree, 'nx.json').plugins).toStrictEqual([
        {
          plugin: '@nx/js/typescript',
          options: {},
          exclude: ['packages/my-lib/*'],
        },
        {
          plugin: '@nx/js/typescript',
          options: {
            typecheck: { targetName: 'typecheck' },
            build: {
              targetName: 'build',
              configName: 'tsconfig.lib.json',
            },
          },
          include: ['packages/my-lib/*'],
        },
      ]);
    });

    it('should add a pattern for the project to package manager workspaces when it does not match any existing patterns', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'not-included-dir/my-lib',
        bundler: 'tsc',
        unitTestRunner: 'none',
        linter: 'none',
      });

      expect(readJson(tree, 'package.json').workspaces).toContain(
        'not-included-dir/*'
      );
    });

    it('should add the project root to the package manager workspaces config when a more generic pattern would match other projects that were not previously included', async () => {
      tree.write(
        'not-included-dir/some-other-project-not-included/package.json',
        '{}'
      );

      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'not-included-dir/my-lib',
        bundler: 'tsc',
        unitTestRunner: 'none',
        linter: 'none',
      });

      expect(readJson(tree, 'package.json').workspaces).toContain(
        'not-included-dir/my-lib'
      );
      expect(readJson(tree, 'package.json').workspaces).not.toContain(
        'not-included-dir/*'
      );
    });

    it('should not add a pattern for a project that already matches an existing pattern', async () => {
      updateJson(tree, 'package.json', (json) => {
        json.workspaces = ['packages/**'];
        return json;
      });

      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'packages/sub-dir/my-lib',
        bundler: 'tsc',
        unitTestRunner: 'none',
        linter: 'none',
      });

      expect(readJson(tree, 'package.json').workspaces).toStrictEqual([
        'packages/**',
      ]);
    });

    it('should set "nx.name" in package.json when the user provides a name that is different than the package name and "useProjectJson" is "false"', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        name: 'my-lib',
        useProjectJson: false,
        bundler: 'none',
      });

      expect(readJson(tree, 'my-lib/package.json').nx).toStrictEqual({
        name: 'my-lib',
      });
    });

    it('should not set "nx.name" in package.json when the provided name matches the package name', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        name: '@proj/my-lib',
        useProjectJson: false,
        bundler: 'none',
      });

      expect(readJson(tree, 'my-lib/package.json').nx).toBeUndefined();
    });

    it('should not set "nx.name" in package.json when the user does not provide a name', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        useProjectJson: false,
        bundler: 'none',
      });

      expect(readJson(tree, 'my-lib/package.json').nx).toBeUndefined();
    });

    it('should set "name" in project.json to the import path when "useProjectJson" is "true"', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        useProjectJson: true,
        bundler: 'none',
      });

      expect(readJson(tree, 'my-lib/project.json').name).toBe('@proj/my-lib');
      expect(readJson(tree, 'my-lib/package.json').nx).toBeUndefined();
    });

    it('should set "name" in project.json to the user-provided name when "useProjectJson" is "true"', async () => {
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        name: 'my-lib',
        useProjectJson: true,
        bundler: 'none',
      });

      expect(readJson(tree, 'my-lib/project.json').name).toBe('my-lib');
      expect(readJson(tree, 'my-lib/package.json').nx).toBeUndefined();
    });

    it('should not set the custom condition in exports when it does not exist in tsconfig.base.json', async () => {
      updateJson(tree, 'tsconfig.base.json', (json) => {
        delete json.compilerOptions.customConditions;
        return json;
      });

      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        name: 'my-lib',
        useProjectJson: true,
        bundler: 'tsc',
        skipFormat: true,
      });

      expect(
        readJson(tree, 'my-lib/package.json').exports['.']
      ).not.toHaveProperty('@proj/source');
    });

    it('should ignore "out-tsc" from eslint', async () => {
      process.env.ESLINT_USE_FLAT_CONFIG = 'false';
      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        linter: 'eslint',
        bundler: 'none',
        unitTestRunner: 'none',
        useProjectJson: false,
        skipFormat: true,
      });

      const eslintConfig = readJson(tree, 'my-lib/.eslintrc.json');
      expect(eslintConfig.ignorePatterns).toContain('**/out-tsc');
    });

    it('should ignore "out-tsc" from eslint with flat config', async () => {
      tree.write('eslint.config.mjs', 'export default [];');

      await libraryGenerator(tree, {
        ...defaultOptions,
        directory: 'my-lib',
        linter: 'eslint',
        bundler: 'none',
        unitTestRunner: 'none',
        useProjectJson: false,
        skipFormat: true,
      });

      const eslintConfig = tree.read('my-lib/eslint.config.mjs', 'utf-8');
      expect(eslintConfig).toContain('**/out-tsc');
    });
  });
});
