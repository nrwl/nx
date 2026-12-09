import '@nx/devkit/internal-testing-utils/mock-project-graph';

import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import {
  Tree,
  readJson,
  readProjectConfiguration,
  updateJson,
  writeJson,
} from '@nx/devkit/generators';
import { withPnpm } from '@nx/devkit/internal-testing-utils';
import { applicationGenerator } from './application';

describe('app', () => {
  let tree: Tree;
  let envBackup: string | undefined;

  beforeEach(() => {
    envBackup = process.env.ESLINT_USE_FLAT_CONFIG;
    delete process.env.ESLINT_USE_FLAT_CONFIG;
  });

  afterEach(() => {
    if (envBackup === undefined) delete process.env.ESLINT_USE_FLAT_CONFIG;
    else process.env.ESLINT_USE_FLAT_CONFIG = envBackup;
  });

  describe('pnpm 11 build scripts', () => {
    beforeEach(() => {
      tree = createTreeWithEmptyWorkspace();
    });

    it('should deny the esbuild build script pulled in by the nuxt toolchain', async () => {
      await withPnpm(tree, '11.2.2', () =>
        applicationGenerator(tree, {
          directory: 'my-app',
          unitTestRunner: 'none',
          e2eTestRunner: 'none',
          useAppDir: false,
        })
      );

      expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toMatch(
        /['"]?esbuild['"]?: false/
      );
    });

    it('should deny the @parcel/watcher build script pulled in by sass', async () => {
      await withPnpm(tree, '11.2.2', () =>
        applicationGenerator(tree, {
          directory: 'my-app',
          style: 'scss',
          unitTestRunner: 'none',
          e2eTestRunner: 'none',
          useAppDir: false,
        })
      );

      expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toMatch(
        /['"]@parcel\/watcher['"]: false/
      );
    });
  });

  describe.each(['my-app', 'myApp'])(
    'generated files content - as-provided - %s',
    (name: string) => {
      describe('general application', () => {
        beforeEach(async () => {
          tree = createTreeWithEmptyWorkspace();
        });

        it('should not add targets', async () => {
          await applicationGenerator(tree, {
            directory: name,
            unitTestRunner: 'vitest',
            useAppDir: false,
          });

          const projectConfig = readProjectConfiguration(tree, name);
          expect(projectConfig.targets.build).toBeUndefined();
          expect(projectConfig.targets.serve).toBeUndefined();
          expect(projectConfig.targets.test).toBeUndefined();
          expect(projectConfig.targets['build-static']).toBeUndefined();
          expect(projectConfig.targets['serve-static']).toBeUndefined();
        });

        it('should create all new files in the correct location', async () => {
          await applicationGenerator(tree, {
            linter: 'eslint',
            directory: name,
            unitTestRunner: 'vitest',
            useAppDir: false,
          });

          const newFiles = tree.listChanges().map((change) => change.path);
          expect(newFiles).toMatchSnapshot();
        });

        it('should add nuxt entries in .gitignore', async () => {
          await applicationGenerator(tree, {
            directory: name,
            unitTestRunner: 'vitest',
            useAppDir: false,
          });

          expect(tree.read('.gitignore', 'utf-8')).toMatchSnapshot();
        });

        it('should configure nuxt correctly', async () => {
          await applicationGenerator(tree, {
            directory: name,
            unitTestRunner: 'vitest',
            useAppDir: false,
          });

          expect(
            tree.read(`${name}/nuxt.config.ts`, 'utf-8')
          ).toMatchSnapshot();
        });

        it('should configure eslint correctly (flat config ESM)', async () => {
          tree.write('eslint.config.mjs', 'export default {};');

          await applicationGenerator(tree, {
            linter: 'eslint',
            directory: name,
            unitTestRunner: 'vitest',
            useAppDir: false,
          });

          expect(
            tree.read(`${name}/eslint.config.mjs`, 'utf-8')
          ).toMatchSnapshot();
        });

        it('should configure eslint correctly (flat config CJS)', async () => {
          tree.write('eslint.config.cjs', 'module.exports = {};');

          await applicationGenerator(tree, {
            linter: 'eslint',
            directory: name,
            unitTestRunner: 'vitest',
            useAppDir: false,
          });

          expect(
            tree.read(`${name}/eslint.config.cjs`, 'utf-8')
          ).toMatchSnapshot();
        });

        it('should inline the typed linting block in the flat config ESM template', async () => {
          tree.write('eslint.config.mjs', 'export default {};');

          await applicationGenerator(tree, {
            linter: 'eslint',
            directory: name,
            unitTestRunner: 'vitest',
            useAppDir: false,
            enableTypedLinting: true,
          });

          const content = tree.read(`${name}/eslint.config.mjs`, 'utf-8');
          expect(content).toContain('projectService: true');
          expect(content).toContain('tsconfigRootDir: import.meta.dirname');
          expect(content).toMatchSnapshot();
        });

        it('should inline the typed linting block in the flat config CJS template', async () => {
          tree.write('eslint.config.cjs', 'module.exports = {};');

          await applicationGenerator(tree, {
            linter: 'eslint',
            directory: name,
            unitTestRunner: 'vitest',
            useAppDir: false,
            enableTypedLinting: true,
          });

          const content = tree.read(`${name}/eslint.config.cjs`, 'utf-8');
          expect(content).toContain('projectService: true');
          expect(content).toContain('tsconfigRootDir: __dirname');
          expect(content).not.toContain('import.meta.dirname');
          expect(content).toMatchSnapshot();
        });

        it('should configure eslint correctly (eslintrc)', async () => {
          process.env.ESLINT_USE_FLAT_CONFIG = 'false';
          await applicationGenerator(tree, {
            linter: 'eslint',
            directory: name,
            unitTestRunner: 'vitest',
            useAppDir: false,
          });

          expect(
            tree.read(`${name}/.eslintrc.json`, 'utf-8')
          ).toMatchSnapshot();
        });

        it('should configure vitest correctly', async () => {
          await applicationGenerator(tree, {
            directory: name,
            unitTestRunner: 'vitest',
            useAppDir: false,
          });

          expect(
            tree.read(`${name}/vitest.config.mts`, 'utf-8')
          ).toMatchSnapshot();
          expect(
            tree.read(`${name}/tsconfig.spec.json`, 'utf-8')
          ).toMatchSnapshot();
          expect(tree.read(`${name}/tsconfig.json`, 'utf-8')).toMatchSnapshot();
          const packageJson = readJson(tree, 'package.json');
          // Literal, not the constant that decides it: a regression back to
          // vitest 4 has to fail here.
          expect(packageJson.devDependencies['vitest']).toEqual('~5.0.1');
        });

        it('should fall back to a .ts vitest config on eslintrc', async () => {
          tree.write('.eslintrc.json', '{}');

          await applicationGenerator(tree, {
            directory: name,
            unitTestRunner: 'vitest',
            linter: 'eslint',
            useAppDir: false,
          });

          expect(tree.exists(`${name}/vitest.config.ts`)).toBe(true);
          expect(tree.exists(`${name}/vitest.config.mts`)).toBe(false);
        });

        it('should configure tsconfig and project.json correctly', async () => {
          await applicationGenerator(tree, {
            directory: name,
            unitTestRunner: 'vitest',
            useAppDir: false,
          });

          expect(tree.read(`${name}/project.json`, 'utf-8')).toMatchSnapshot();
          expect(tree.read(`${name}/tsconfig.json`, 'utf-8')).toMatchSnapshot();
        });

        it('should add the nuxt and vitest plugins', async () => {
          await applicationGenerator(tree, {
            linter: 'eslint',
            directory: name,
            unitTestRunner: 'vitest',
            useAppDir: false,
          });

          const nxJson = readJson(tree, 'nx.json');
          expect(nxJson.plugins).toMatchObject([
            {
              plugin: '@nx/eslint/plugin',
              options: { targetName: 'lint' },
            },
            {
              plugin: '@nx/vitest',
              options: { testTargetName: 'test' },
            },
            {
              plugin: '@nx/nuxt/plugin',
              options: { buildTargetName: 'build', serveTargetName: 'serve' },
            },
            {
              plugin: '@nx/playwright/plugin',
              options: { targetName: 'e2e' },
            },
          ]);
          expect(
            nxJson.plugins.indexOf(
              nxJson.plugins.find((p) => p.plugin === '@nx/nuxt/plugin')
            )
          ).toBeGreaterThan(
            nxJson.plugins.indexOf(
              nxJson.plugins.find((p) => p.plugin === '@nx/vite/plugin')
            )
          );
        });
      });

      describe('styles setup', () => {
        beforeAll(async () => {
          tree = createTreeWithEmptyWorkspace();
        });
        it('should configure css', async () => {
          await applicationGenerator(tree, {
            directory: 'myapp1',
            unitTestRunner: 'none',
            style: 'css',
            useAppDir: false,
          });
          expect(tree.exists('myapp1/src/assets/css/styles.css')).toBeTruthy();
          expect(tree.read('myapp1/nuxt.config.ts', 'utf-8')).toMatchSnapshot();
        });

        it('should configure scss', async () => {
          await applicationGenerator(tree, {
            directory: 'myapp2',
            unitTestRunner: 'none',
            style: 'scss',
            useAppDir: false,
          });
          expect(tree.exists('myapp2/src/assets/css/styles.scss')).toBeTruthy();
          expect(tree.read('myapp2/nuxt.config.ts', 'utf-8')).toMatchSnapshot();
        });

        it('should configure less', async () => {
          await applicationGenerator(tree, {
            directory: 'myapp3',
            unitTestRunner: 'none',
            style: 'less',
            useAppDir: false,
          });
          expect(tree.exists('myapp3/src/assets/css/styles.less')).toBeTruthy();
          expect(tree.read('myapp3/nuxt.config.ts', 'utf-8')).toMatchSnapshot();
        });

        it('should not configure styles', async () => {
          await applicationGenerator(tree, {
            directory: 'myapp4',
            unitTestRunner: 'none',
            style: 'none',
            useAppDir: false,
          });
          expect(tree.exists('myapp4/src/assets/css/styles.css')).toBeFalsy();
          expect(tree.read('myapp4/nuxt.config.ts', 'utf-8')).toMatchSnapshot();
        });
      });
    }
  );

  describe('Nuxt v4 with app directory structure', () => {
    beforeEach(async () => {
      tree = createTreeWithEmptyWorkspace();
    });

    it('should create files in app/ directory when useAppDir is true', async () => {
      await applicationGenerator(tree, {
        directory: 'my-app',
        unitTestRunner: 'vitest',
        useAppDir: true,
      });

      // Verify app/ directory structure
      expect(tree.exists('my-app/app/app.vue')).toBeTruthy();
      expect(tree.exists('my-app/app/pages/index.vue')).toBeTruthy();
      expect(tree.exists('my-app/app/pages/about.vue')).toBeTruthy();
      // Verify src/ directory does NOT exist
      expect(tree.exists('my-app/src/app.vue')).toBeFalsy();
      expect(tree.exists('my-app/src/pages/index.vue')).toBeFalsy();
    });

    it('should configure nuxt.config.ts without srcDir for app directory', async () => {
      await applicationGenerator(tree, {
        directory: 'my-app',
        unitTestRunner: 'vitest',
        useAppDir: true,
      });

      const nuxtConfig = tree.read('my-app/nuxt.config.ts', 'utf-8');
      // Should NOT have srcDir when using app/ directory
      expect(nuxtConfig).not.toContain("srcDir: 'src'");
      expect(nuxtConfig).toMatchSnapshot();
    });

    it('should place styles in app/assets/css/ when useAppDir is true', async () => {
      await applicationGenerator(tree, {
        directory: 'my-app',
        unitTestRunner: 'none',
        style: 'css',
        useAppDir: true,
      });

      expect(tree.exists('my-app/app/assets/css/styles.css')).toBeTruthy();
      expect(tree.exists('my-app/src/assets/css/styles.css')).toBeFalsy();
    });

    it('should place scss in app/assets/css/ when useAppDir is true', async () => {
      await applicationGenerator(tree, {
        directory: 'my-app',
        unitTestRunner: 'none',
        style: 'scss',
        useAppDir: true,
      });

      expect(tree.exists('my-app/app/assets/css/styles.scss')).toBeTruthy();
    });

    it('should place NxWelcome component in app/components/ when useAppDir is true', async () => {
      await applicationGenerator(tree, {
        directory: 'my-app',
        unitTestRunner: 'vitest',
        useAppDir: true,
      });

      expect(tree.exists('my-app/app/components/NxWelcome.vue')).toBeTruthy();
      expect(tree.exists('my-app/src/components/NxWelcome.vue')).toBeFalsy();
    });

    it('should set sourceRoot to app/ in project.json when useAppDir is true', async () => {
      await applicationGenerator(tree, {
        directory: 'my-app',
        unitTestRunner: 'vitest',
        useAppDir: true,
      });

      const projectConfig = readProjectConfiguration(tree, 'my-app');
      expect(projectConfig.sourceRoot).toBe('my-app/app');
    });

    it('should configure tsconfig.app.json correctly when useAppDir is true', async () => {
      await applicationGenerator(tree, {
        directory: 'my-app',
        unitTestRunner: 'vitest',
        useAppDir: true,
      });

      const tsconfig = readJson(tree, 'my-app/tsconfig.app.json');

      // Check rootDir
      expect(tsconfig.compilerOptions.rootDir).toBe('app');

      // Check include paths
      expect(tsconfig.include).toContain('app/**/*');
      expect(tsconfig.include).toContain('server/**/*');
      expect(tsconfig.include).toContain('.nuxt/nuxt.d.ts');
      expect(tsconfig.include).not.toContain('src/**/*');

      // Check excludes include test patterns for both app and server
      expect(tsconfig.exclude).toContain('app/**/*.spec.ts');
      expect(tsconfig.exclude).toContain('server/**/*.spec.ts');
    });

    it('should create all files in correct location with useAppDir', async () => {
      await applicationGenerator(tree, {
        linter: 'eslint',
        directory: 'my-app',
        unitTestRunner: 'vitest',
        useAppDir: true,
      });

      const newFiles = tree.listChanges().map((change) => change.path);
      expect(newFiles).toMatchSnapshot();
    });
  });

  describe('Nuxt v3 compatibility (src directory)', () => {
    beforeEach(async () => {
      tree = createTreeWithEmptyWorkspace();
    });

    it('should create files in src/ directory when useAppDir is false', async () => {
      await applicationGenerator(tree, {
        directory: 'my-app',
        unitTestRunner: 'vitest',
        useAppDir: false,
      });

      // Verify src/ directory structure
      expect(tree.exists('my-app/src/app.vue')).toBeTruthy();
      expect(tree.exists('my-app/src/pages/index.vue')).toBeTruthy();
      // Verify app/ directory does NOT exist
      expect(tree.exists('my-app/app/app.vue')).toBeFalsy();
    });

    it('should configure nuxt.config.ts with srcDir for src directory', async () => {
      await applicationGenerator(tree, {
        directory: 'my-app',
        unitTestRunner: 'vitest',
        useAppDir: false,
      });

      const nuxtConfig = tree.read('my-app/nuxt.config.ts', 'utf-8');
      // Should have srcDir when using src/ directory
      expect(nuxtConfig).toContain("srcDir: 'src'");
    });

    it('should place styles in src/assets/css/ when useAppDir is false', async () => {
      await applicationGenerator(tree, {
        directory: 'my-app',
        unitTestRunner: 'none',
        style: 'css',
        useAppDir: false,
      });

      expect(tree.exists('my-app/src/assets/css/styles.css')).toBeTruthy();
      expect(tree.exists('my-app/app/assets/css/styles.css')).toBeFalsy();
    });

    it('should set sourceRoot to src/ in project.json when useAppDir is false', async () => {
      await applicationGenerator(tree, {
        directory: 'my-app',
        unitTestRunner: 'vitest',
        useAppDir: false,
      });

      const projectConfig = readProjectConfiguration(tree, 'my-app');
      expect(projectConfig.sourceRoot).toBe('my-app/src');
    });

    it('should configure tsconfig.app.json correctly when useAppDir is false', async () => {
      await applicationGenerator(tree, {
        directory: 'my-app',
        unitTestRunner: 'vitest',
        useAppDir: false,
      });

      const tsconfig = readJson(tree, 'my-app/tsconfig.app.json');

      // Check rootDir
      expect(tsconfig.compilerOptions.rootDir).toBe('src');

      // Check include paths
      expect(tsconfig.include).toContain('src/**/*');
      expect(tsconfig.include).toContain('.nuxt/nuxt.d.ts');
      expect(tsconfig.include).not.toContain('app/**/*');
      // server/**/* should NOT be included when useAppDir is false (server is inside src/)
      expect(tsconfig.include).not.toContain('server/**/*');

      // Check excludes
      expect(tsconfig.exclude).toContain('src/**/*.spec.ts');
      // server excludes should NOT be present when useAppDir is false
      expect(tsconfig.exclude).not.toContain('server/**/*.spec.ts');
    });
  });

  it('should run playwright against serve locally and serve-static in ci', async () => {
    tree = createTreeWithEmptyWorkspace();

    await applicationGenerator(tree, {
      directory: 'myapp',
      e2eTestRunner: 'playwright',
      unitTestRunner: 'none',
      useAppDir: false,
    });

    const config = tree.read('myapp-e2e/playwright.config.mts', 'utf-8');
    expect(config).toContain(
      `command: isCI ? 'npx nx run myapp:serve-static' : 'npx nx run myapp:serve'`
    );
    expect(config).toContain(`url: getReadyUrl('http://localhost:4200')`);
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
        },
      });
      writeJson(tree, 'tsconfig.json', {
        extends: './tsconfig.base.json',
        files: [],
        references: [],
      });
    });

    it('should add project references when using TS solution', async () => {
      await applicationGenerator(tree, {
        directory: 'myapp',
        e2eTestRunner: 'playwright',
        unitTestRunner: 'vitest',
        linter: 'eslint',
        useProjectJson: false,
        useAppDir: false,
      });

      expect(tree.read('myapp/vite.config.ts', 'utf-8')).toMatchInlineSnapshot(
        `null`
      );
      expect(readJson(tree, 'tsconfig.json').references).toMatchInlineSnapshot(`
        [
          {
            "path": "./myapp-e2e",
          },
          {
            "path": "./myapp",
          },
        ]
      `);
      const packageJson = readJson(tree, 'myapp/package.json');
      expect(packageJson.name).toBe('@proj/myapp');
      expect(packageJson.nx).toBeUndefined();
      // Make sure keys are in idiomatic order
      expect(Object.keys(packageJson)).toMatchInlineSnapshot(`
        [
          "name",
          "version",
          "private",
        ]
      `);
      expect(readJson(tree, 'myapp/tsconfig.json')).toMatchInlineSnapshot(`
        {
          "extends": "./.nuxt/tsconfig.json",
          "files": [],
          "references": [
            {
              "path": "./tsconfig.app.json",
            },
            {
              "path": "./tsconfig.spec.json",
            },
          ],
        }
      `);
      expect(readJson(tree, 'myapp/tsconfig.app.json')).toMatchInlineSnapshot(`
        {
          "compilerOptions": {
            "jsx": "preserve",
            "jsxImportSource": "vue",
            "module": "esnext",
            "moduleResolution": "bundler",
            "outDir": "dist",
            "resolveJsonModule": true,
            "rootDir": "src",
            "tsBuildInfoFile": "dist/tsconfig.app.tsbuildinfo",
          },
          "exclude": [
            "out-tsc",
            "dist",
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
            "eslint.config.js",
            "eslint.config.cjs",
            "eslint.config.mjs",
          ],
          "extends": "../tsconfig.base.json",
          "include": [
            ".nuxt/nuxt.d.ts",
            "src/**/*",
          ],
        }
      `);
      expect(readJson(tree, 'myapp/tsconfig.spec.json')).toMatchInlineSnapshot(`
        {
          "compilerOptions": {
            "jsx": "preserve",
            "jsxImportSource": "vue",
            "module": "esnext",
            "moduleResolution": "bundler",
            "outDir": "./out-tsc/vitest",
            "resolveJsonModule": true,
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
            ".nuxt/nuxt.d.ts",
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
              "path": "./tsconfig.app.json",
            },
          ],
        }
      `);
      expect(readJson(tree, 'myapp-e2e/tsconfig.json')).toMatchInlineSnapshot(`
        {
          "compilerOptions": {
            "allowJs": true,
            "outDir": "out-tsc/playwright",
            "sourceMap": false,
            "types": [
              "node",
            ],
          },
          "exclude": [
            "out-tsc",
            "test-output",
            "eslint.config.js",
            "eslint.config.mjs",
            "eslint.config.cjs",
          ],
          "extends": "../tsconfig.base.json",
          "include": [
            "**/*.ts",
            "**/*.js",
            "playwright.config.mts",
            "src/**/*.spec.ts",
            "src/**/*.spec.js",
            "src/**/*.test.ts",
            "src/**/*.test.js",
            "src/**/*.d.ts",
          ],
        }
      `);
    });

    it('should respect the provided name', async () => {
      await applicationGenerator(tree, {
        directory: 'myapp',
        name: 'myapp',
        e2eTestRunner: 'playwright',
        unitTestRunner: 'vitest',
        linter: 'eslint',
        useProjectJson: false,
        useAppDir: false,
      });

      const packageJson = readJson(tree, 'myapp/package.json');
      expect(packageJson.name).toBe('@proj/myapp');
      expect(packageJson.nx.name).toBe('myapp');
      // Make sure keys are in idiomatic order
      expect(Object.keys(packageJson)).toMatchInlineSnapshot(`
        [
          "name",
          "version",
          "private",
          "nx",
        ]
      `);
    });

    it('should generate project.json if useProjectJson is true', async () => {
      await applicationGenerator(tree, {
        directory: 'myapp',
        e2eTestRunner: 'playwright',
        unitTestRunner: 'vitest',
        linter: 'eslint',
        useProjectJson: true,
        skipFormat: true,
        useAppDir: false,
      });

      expect(tree.exists('myapp/project.json')).toBeTruthy();
      expect(readProjectConfiguration(tree, '@proj/myapp'))
        .toMatchInlineSnapshot(`
        {
          "$schema": "../node_modules/nx/schemas/project-schema.json",
          "name": "@proj/myapp",
          "projectType": "application",
          "root": "myapp",
          "sourceRoot": "myapp/src",
          "targets": {},
        }
      `);
      expect(readJson(tree, 'myapp/package.json').nx).toBeUndefined();
      expect(tree.exists('myapp-e2e/project.json')).toBeTruthy();
      expect(readProjectConfiguration(tree, '@proj/myapp-e2e'))
        .toMatchInlineSnapshot(`
        {
          "$schema": "../node_modules/nx/schemas/project-schema.json",
          "implicitDependencies": [
            "@proj/myapp",
          ],
          "name": "@proj/myapp-e2e",
          "projectType": "application",
          "root": "myapp-e2e",
          "sourceRoot": "myapp-e2e/src",
          "targets": {},
        }
      `);
      expect(readJson(tree, 'myapp-e2e/package.json').nx).toBeUndefined();
    });
  });
});
