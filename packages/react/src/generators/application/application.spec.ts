import type { Mock } from 'vitest';
import { getInstalledCypressMajorVersion } from '@nx/cypress/internal';
import {
  detectPackageManager,
  getPackageManagerCommand,
  getProjects,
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
import { applicationGenerator } from './application';
import { Schema } from './schema';

const { load } = require('@zkochan/js-yaml');
// need to mock cypress otherwise it'll use the nx installed version from package.json
//  which is v9 while we are testing for the new v10 version
vi.mock('@nx/cypress/internal', async () => ({
  ...(await vi.importActual<any>('@nx/cypress/internal')),
  getInstalledCypressMajorVersion: vi.fn(),
}));

const mocks = vi.hoisted(() => ({ detectPackageManager: vi.fn() }));

let projectGraph: ProjectGraph;
vi.mock('@nx/devkit', async () => {
  const original = await vi.importActual<any>('@nx/devkit');
  return {
    ...original,
    createProjectGraphAsync: vi
      .fn()
      .mockImplementation(() => Promise.resolve(projectGraph)),
    detectPackageManager: mocks.detectPackageManager,
  };
});
vi.mock('@nx/devkit/package-manager', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/package-manager')),
  detectPackageManager: mocks.detectPackageManager,
}));

const packageCmd = getPackageManagerCommand().exec;

describe('app', () => {
  let appTree: Tree;
  let envBackup: string | undefined;
  let schema: Schema = {
    compiler: 'babel',
    e2eTestRunner: 'cypress',
    skipFormat: true,
    directory: 'my-app',
    linter: 'eslint',
    style: 'css',
    strict: true,
  };
  let mockedInstalledCypressVersion: Mock<
    ReturnType<typeof getInstalledCypressMajorVersion>
  > = getInstalledCypressMajorVersion as never;
  beforeEach(async () => {
    envBackup = process.env.ESLINT_USE_FLAT_CONFIG;
    delete process.env.ESLINT_USE_FLAT_CONFIG;
    mockedInstalledCypressVersion.mockReturnValue(10);
    appTree = createTreeWithEmptyWorkspace();
    projectGraph = { dependencies: {}, nodes: {}, externalNodes: {} };
    const actual =
      await vi.importActual<typeof import('@nx/devkit')>('@nx/devkit');
    (detectPackageManager as Mock).mockImplementation(
      actual.detectPackageManager
    );
  });

  afterEach(() => {
    if (envBackup === undefined) {
      delete process.env.ESLINT_USE_FLAT_CONFIG;
    } else {
      process.env.ESLINT_USE_FLAT_CONFIG = envBackup;
    }
  });

  describe('pnpm 11 build scripts', () => {
    it('should deny the @parcel/watcher build script pulled in by sass', async () => {
      await withPnpm(appTree, '11.2.2', () =>
        applicationGenerator(appTree, {
          ...schema,
          bundler: 'vite',
          style: 'scss',
          unitTestRunner: 'none',
          e2eTestRunner: 'none',
        })
      );

      expect(appTree.read('pnpm-workspace.yaml', 'utf-8')).toMatch(
        /['"]@parcel\/watcher['"]: false/
      );
    });

    it('should not record a @parcel/watcher decision without scss', async () => {
      await withPnpm(appTree, '11.2.2', () =>
        applicationGenerator(appTree, {
          ...schema,
          bundler: 'vite',
          style: 'css',
          unitTestRunner: 'none',
          e2eTestRunner: 'none',
        })
      );

      expect(appTree.read('pnpm-workspace.yaml', 'utf-8') ?? '').not.toContain(
        '@parcel/watcher'
      );
    });

    it('should deny the unrs-resolver build script pulled in by eslint-plugin-import-x', async () => {
      await withPnpm(appTree, '11.2.2', () =>
        applicationGenerator(appTree, {
          ...schema,
          unitTestRunner: 'none',
          e2eTestRunner: 'none',
        })
      );

      expect(appTree.read('pnpm-workspace.yaml', 'utf-8')).toMatch(
        /['"]?unrs-resolver['"]?: false/
      );
    });

    it('should not record an unrs-resolver decision on ESLint v9', async () => {
      updateJson(appTree, 'package.json', (json) => ({
        ...json,
        devDependencies: { ...json.devDependencies, eslint: '^9.39.0' },
      }));

      await withPnpm(appTree, '11.2.2', () =>
        applicationGenerator(appTree, {
          ...schema,
          unitTestRunner: 'none',
          e2eTestRunner: 'none',
        })
      );

      expect(appTree.read('pnpm-workspace.yaml', 'utf-8') ?? '').not.toContain(
        'unrs-resolver'
      );
    });
  });

  describe('not nested', () => {
    it('should create project configurations', async () => {
      await applicationGenerator(appTree, schema);

      const projects = getProjects(appTree);

      expect(projects.get('my-app').root).toEqual('my-app');
      expect(projects.get('my-app-e2e').root).toEqual('my-app-e2e');
    }, 60_000);

    it('should add vite types to tsconfigs', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        skipFormat: false,
        bundler: 'vite',
        unitTestRunner: 'vitest',
      });
      const tsconfigApp = readJson(appTree, 'my-app/tsconfig.app.json');
      expect(tsconfigApp.compilerOptions.types).toEqual([
        'node',
        '@nx/react/typings/cssmodule.d.ts',
        '@nx/react/typings/image.d.ts',
        'vite/client',
      ]);
      const tsconfigSpec = readJson(appTree, 'my-app/tsconfig.spec.json');
      expect(tsconfigSpec.compilerOptions.types).toEqual([
        'vitest/globals',
        'vitest/importMeta',
        'vite/client',
        'node',
        'vitest',
        '@nx/react/typings/cssmodule.d.ts',
        '@nx/react/typings/image.d.ts',
      ]);
      expect(appTree.read('my-app/vite.config.mts', 'utf-8')).toMatchSnapshot();
    });

    it('should setup cypress correctly for vite', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        bundler: 'vite',
        unitTestRunner: 'vitest',
        // Let the generator format the tree so we assert on the same
        // prettier-formatted config a user gets, not the raw intermediate the
        // e2e generator writes with skipFormat.
        skipFormat: false,
      });

      // The web-server commands interpolate the detected package manager's exec
      // command (`npx`, `pnpm exec`, ...), so normalize it to keep the snapshot
      // package-manager agnostic.
      const cypressConfig = appTree
        .read('my-app-e2e/cypress.config.ts', 'utf-8')
        .replaceAll(packageCmd, '<pm-exec>');
      expect(cypressConfig).toMatchInlineSnapshot(`
        "const { nxE2EPreset } = require('@nx/cypress/plugins/cypress-preset');
        const { defineConfig } = require('cypress');
        module.exports = defineConfig({
          e2e: {
            ...nxE2EPreset(__filename, {
              cypressDir: 'src',
              bundler: 'vite',
              webServerCommands: {
                default: process.env['CI'] ? '<pm-exec> nx run my-app:preview' : '<pm-exec> nx run my-app:dev',
                production: '<pm-exec> nx run my-app:preview',
              },
              ciWebServerCommand: '<pm-exec> nx run my-app:preview',
              ciBaseUrl: 'http://localhost:4300',
            }),
            baseUrl: process.env['CI'] ? 'http://localhost:4300' : 'http://localhost:4200',
          },
        });
        "
      `);
    });

    it('should setup playwright correctly for vite', async () => {
      const nxJson = readNxJson(appTree);
      nxJson.plugins ??= [];
      nxJson.plugins.push({
        plugin: '@nx/vite/plugin',
        options: {
          buildTargetName: 'build',
          previewTargetName: 'preview',
        },
      });
      updateNxJson(appTree, nxJson);

      await applicationGenerator(appTree, {
        ...schema,
        bundler: 'vite',
        unitTestRunner: 'vitest',
        e2eTestRunner: 'playwright',
      });
      // Spot-check the generated playwright config. Avoid inline snapshot
      // here: `webServer.command` interpolates `packageCmd` at runtime
      // (`npx`, `pnpm exec`, etc) which varies by package manager, and
      // Jest's `-u` machinery can't round-trip an inline snapshot whose
      // expected value is a runtime-built template variable.
      const playwrightConfig = appTree.read(
        'my-app-e2e/playwright.config.mts',
        'utf-8'
      );
      expect(playwrightConfig).toMatchInlineSnapshot(`
        "import { defineConfig, devices } from '@playwright/test';
        import { nxE2EPreset } from '@nx/playwright/preset';
        import { getReadyUrl, workspaceRoot } from '@nx/devkit';

        const isCI = !!process.env['CI'];
        // getReadyUrl moves the address to the port the server task reported.
        const webServerAddress = getReadyUrl(isCI ? 'http://localhost:4300' : 'http://localhost:4200');

        // For CI, you may want to set BASE_URL to the deployed application.
        const baseURL = process.env['BASE_URL'] || webServerAddress;

        /**
         * Read environment variables from file.
         * https://github.com/motdotla/dotenv
         */
        // import 'dotenv/config';

        /**
         * See https://playwright.dev/docs/test-configuration.
         *
         * Generated as a .mts file so Node forces ESM regardless of workspace
         * \`type\`. Playwright routes \`.mts\` through its ESM loader (dynamic import,
         * bypassing the pirates CJS-compile path), and Nx's native TS strip loads
         * \`.mts\` directly. Playwright's configLoader auto-discovers
         * \`playwright.config.mts\` via its extension list
         * (.ts/.js/.mts/.mjs/.cts/.cjs).
         */
        export default defineConfig({
          ...nxE2EPreset(import.meta.dirname, { testDir: './src' }),
          /* Shared settings for all the projects below. See https://playwright.dev/docs/api/class-testoptions. */
          use: {
            baseURL,
            /* Collect trace when retrying the failed test. See https://playwright.dev/docs/trace-viewer */
            trace: 'on-first-retry',
          },
          webServer: {
            command: isCI ? 'npx nx run my-app:preview' : 'npx nx run my-app:dev',
            url: webServerAddress,
            reuseExistingServer: true,
            cwd: workspaceRoot
          },
          projects: [
            {
              name: "chromium",
              use: { ...devices["Desktop Chrome"] },
            },

            {
              name: "firefox",
              use: { ...devices["Desktop Firefox"] },
            },

            {
              name: "webkit",
              use: { ...devices["Desktop Safari"] },
            },

            // Uncomment for mobile browsers support
            /* {
              name: 'Mobile Chrome',
              use: { ...devices['Pixel 5'] },
            },
            {
              name: 'Mobile Safari',
              use: { ...devices['iPhone 12'] },
            }, */

            // Uncomment for branded browsers
            /* {
              name: 'Microsoft Edge',
              use: { ...devices['Desktop Edge'], channel: 'msedge' },
            },
            {
              name: 'Google Chrome',
              use: { ...devices['Desktop Chrome'], channel: 'chrome' },
            } */
          ],
        });
        "
      `);
    });

    it('should use preview vite types to tsconfigs', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        skipFormat: false,
        bundler: 'vite',
        unitTestRunner: 'vitest',
      });
      const tsconfigApp = readJson(appTree, 'my-app/tsconfig.app.json');
      expect(tsconfigApp.compilerOptions.types).toEqual([
        'node',
        '@nx/react/typings/cssmodule.d.ts',
        '@nx/react/typings/image.d.ts',
        'vite/client',
      ]);
      const tsconfigSpec = readJson(appTree, 'my-app/tsconfig.spec.json');
      expect(tsconfigSpec.compilerOptions.types).toEqual([
        'vitest/globals',
        'vitest/importMeta',
        'vite/client',
        'node',
        'vitest',
        '@nx/react/typings/cssmodule.d.ts',
        '@nx/react/typings/image.d.ts',
      ]);
      expect(appTree.read('my-app/vite.config.mts', 'utf-8')).toMatchSnapshot();
    });

    it('should not overwrite default project if already set', async () => {
      const nxJson = readNxJson(appTree);
      nxJson.defaultProject = 'some-awesome-project';
      updateNxJson(appTree, nxJson);

      await applicationGenerator(appTree, schema);

      const { defaultProject } = readNxJson(appTree);
      expect(defaultProject).toBe('some-awesome-project');
    });

    it('should update tags and implicit dependencies', async () => {
      await applicationGenerator(appTree, { ...schema, tags: 'one,two' });

      const projects = Object.fromEntries(getProjects(appTree));
      expect(projects).toMatchObject({
        'my-app': {
          tags: ['one', 'two'],
        },
        'my-app-e2e': {
          tags: [],
          implicitDependencies: ['my-app'],
        },
      });
    });

    it('should generate files', async () => {
      await applicationGenerator(appTree, { ...schema, skipFormat: false });

      expect(appTree.exists('my-app/.babelrc')).toBeTruthy();
      expect(appTree.exists('my-app/src/main.tsx')).toBeTruthy();
      expect(appTree.exists('my-app/src/app/app.tsx')).toBeTruthy();
      expect(appTree.read('my-app/src/app/app.tsx', 'utf-8')).toMatchSnapshot();
      expect(appTree.exists('my-app/src/app/app.spec.tsx')).toBeTruthy();
      expect(appTree.exists('my-app/src/app/app.module.css')).toBeTruthy();

      const jestConfig = appTree.read('my-app/jest.config.cts').toString();
      expect(jestConfig).toContain('@nx/react/plugins/jest');

      const tsconfig = readJson(appTree, 'my-app/tsconfig.json');
      expect(tsconfig.references).toEqual([
        {
          path: './tsconfig.app.json',
        },
        {
          path: './tsconfig.spec.json',
        },
      ]);
      expect(tsconfig.compilerOptions.strict).toEqual(true);
      const tsconfigApp = readJson(appTree, 'my-app/tsconfig.app.json');
      expect(tsconfigApp.compilerOptions.outDir).toEqual('../dist/out-tsc');
      expect(tsconfigApp.extends).toEqual('./tsconfig.json');
      expect(tsconfigApp.exclude).toEqual([
        'src/**/*.spec.ts',
        'src/**/*.test.ts',
        'src/**/*.spec.tsx',
        'src/**/*.test.tsx',
        'src/**/*.spec.js',
        'src/**/*.test.js',
        'src/**/*.spec.jsx',
        'src/**/*.test.jsx',
        'jest.config.ts',
        'jest.config.cts',
      ]);

      expect(appTree.exists('my-app/eslint.config.mjs')).toBeTruthy();

      expect(appTree.exists('my-app-e2e/cypress.config.ts')).toBeTruthy();
      const tsconfigE2E = readJson(appTree, 'my-app-e2e/tsconfig.json');
      expect(tsconfigE2E).toMatchInlineSnapshot(`
        {
          "compilerOptions": {
            "allowJs": true,
            "module": "commonjs",
            "moduleResolution": "bundler",
            "outDir": "../dist/out-tsc",
            "sourceMap": false,
            "types": [
              "cypress",
              "node",
            ],
          },
          "extends": "../tsconfig.base.json",
          "include": [
            "**/*.ts",
            "**/*.js",
            "cypress.config.ts",
            "**/*.cy.ts",
            "**/*.cy.tsx",
            "**/*.cy.js",
            "**/*.cy.jsx",
            "**/*.d.ts",
          ],
        }
      `);
    });

    it('should extend from root tsconfig.base.json', async () => {
      await applicationGenerator(appTree, schema);

      const tsConfig = readJson(appTree, 'my-app/tsconfig.json');
      expect(tsConfig.extends).toEqual('../tsconfig.base.json');
    });

    it('should use node10 moduleResolution in e2e tsconfig on TypeScript < 6', async () => {
      updateJson(appTree, 'package.json', (json) => ({
        ...json,
        devDependencies: { ...json.devDependencies, typescript: '~5.9.2' },
      }));
      await applicationGenerator(appTree, schema);

      const tsconfigE2E = readJson(appTree, 'my-app-e2e/tsconfig.json');
      expect(tsconfigE2E.compilerOptions.moduleResolution).toEqual('node10');
    });
  });

  describe('nested', () => {
    it('should create project configurations', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'my-dir/my-app',
      });

      const projectsConfigurations = getProjects(appTree);

      expect(projectsConfigurations.get('my-app').root).toEqual(
        'my-dir/my-app'
      );
      expect(projectsConfigurations.get('my-app-e2e').root).toEqual(
        'my-dir/my-app-e2e'
      );
    }, 35000);

    it('should update tags and implicit deps', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'my-dir/my-app',
        tags: 'one,two',
      });

      const projects = Object.fromEntries(getProjects(appTree));
      expect(projects).toMatchObject({
        'my-app': {
          tags: ['one', 'two'],
        },
        'my-app-e2e': {
          tags: [],
          implicitDependencies: ['my-app'],
        },
      });
    });

    it("should generate correct directory for window's style paths", async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'my-outer-dir\\my-inner-dir\\my-app',
      });

      const projectsConfigurations = getProjects(appTree);

      expect(projectsConfigurations.get('my-app').root).toEqual(
        'my-outer-dir/my-inner-dir/my-app'
      );
      expect(projectsConfigurations.get('my-app-e2e').root).toEqual(
        'my-outer-dir/my-inner-dir/my-app-e2e'
      );
    });

    it('should generate files', async () => {
      const hasJsonValue = ({ path, expectedValue, lookupFn }) => {
        const config = readJson(appTree, path);

        expect(lookupFn(config)).toEqual(expectedValue);
      };
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'my-dir/my-app',
      });

      // Make sure these exist
      [
        'my-dir/my-app/src/main.tsx',
        'my-dir/my-app/src/app/app.tsx',
        'my-dir/my-app/src/app/app.spec.tsx',
        'my-dir/my-app/src/app/app.module.css',
      ].forEach((path) => {
        expect(appTree.exists(path)).toBeTruthy();
      });

      // Make sure these have properties
      [
        {
          path: 'my-dir/my-app/tsconfig.app.json',
          lookupFn: (json) => json.compilerOptions.outDir,
          expectedValue: '../../dist/out-tsc',
        },
        {
          path: 'my-dir/my-app/tsconfig.app.json',
          lookupFn: (json) => json.exclude,
          expectedValue: [
            'src/**/*.spec.ts',
            'src/**/*.test.ts',
            'src/**/*.spec.tsx',
            'src/**/*.test.tsx',
            'src/**/*.spec.js',
            'src/**/*.test.js',
            'src/**/*.spec.jsx',
            'src/**/*.test.jsx',
            'jest.config.ts',
            'jest.config.cts',
          ],
        },
        {
          path: 'my-dir/my-app-e2e/tsconfig.json',
          lookupFn: (json) => json.compilerOptions.outDir,
          expectedValue: '../../dist/out-tsc',
        },
      ].forEach(hasJsonValue);
      expect(appTree.exists('my-dir/my-app/eslint.config.mjs')).toBeTruthy();
    });

    it('should setup playwright', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'my-dir/my-app',
        e2eTestRunner: 'playwright',
      });

      expect(
        appTree.exists('my-dir/my-app-e2e/playwright.config.mts')
      ).toBeTruthy();
      expect(
        appTree.exists('my-dir/my-app-e2e/src/example.spec.ts')
      ).toBeTruthy();
    });
  });

  it('should create Nx specific template', async () => {
    await applicationGenerator(appTree, {
      ...schema,
      directory: 'my-dir/my-app',
    });

    expect(
      appTree.read('my-dir/my-app/src/app/app.tsx', 'utf-8')
    ).toMatchSnapshot();
    expect(
      appTree.read('my-dir/my-app/src/app/nx-welcome.tsx').toString()
    ).toContain('Hello there');
  });

  describe('--style scss', () => {
    it('should generate scss styles', async () => {
      await applicationGenerator(appTree, { ...schema, style: 'scss' });
      expect(appTree.exists('my-app/src/app/app.module.scss')).toEqual(true);
      const content = appTree.read('my-app/src/app/app.tsx').toString();
      expect(content).toMatchSnapshot();
    });
  });

  it('should setup jest with tsx support', async () => {
    await applicationGenerator(appTree, { ...schema, directory: 'my-app' });

    expect(appTree.read('my-app/jest.config.cts').toString()).toContain(
      `moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx'],`
    );
  });

  it('should setup jest with babel-jest support', async () => {
    await applicationGenerator(appTree, { ...schema, directory: 'my-app' });

    expect(appTree.read('my-app/jest.config.cts').toString()).toContain(
      "['babel-jest', { presets: ['@nx/react/babel'] }]"
    );
  });

  it('should setup jest without serializers', async () => {
    await applicationGenerator(appTree, { ...schema, directory: 'my-app' });

    expect(appTree.read('my-app/jest.config.cts').toString()).not.toContain(
      `'jest-preset-angular/build/AngularSnapshotSerializer.js',`
    );
  });

  it('should setup webpack', async () => {
    await applicationGenerator(appTree, {
      ...schema,
      directory: 'my-app',
      bundler: 'webpack',
    });

    expect(appTree.read('my-app/webpack.config.js', 'utf-8')).toMatchSnapshot();
  });

  it.each([
    [{ '@types/webpack': '4.41.40' }, '^5.2.1', '^0.5.7'],
    [
      { '@types/webpack': '4.41.40', 'webpack-dev-server': '^6.1.0' },
      '^6.1.0',
      '^0.6.3',
    ],
  ])(
    'should pick the React Refresh plugin for the webpack-dev-server major with @types/webpack 4 declared (%j)',
    async (declared, webpackDevServer, reactRefreshPlugin) => {
      updateJson(appTree, 'package.json', (json) => {
        json.devDependencies = { ...json.devDependencies, ...declared };
        return json;
      });

      await applicationGenerator(appTree, {
        ...schema,
        directory: 'my-app',
        bundler: 'webpack',
      });

      const { devDependencies } = readJson(appTree, 'package.json');
      expect(devDependencies['webpack-dev-server']).toEqual(webpackDevServer);
      expect(devDependencies['@pmmmwh/react-refresh-webpack-plugin']).toEqual(
        reactRefreshPlugin
      );
    }
  );

  it('should setup vite if bundler is vite', async () => {
    await applicationGenerator(appTree, {
      ...schema,
      directory: 'my-app',
      bundler: 'vite',
    });

    expect(appTree.read('my-app/vite.config.mts', 'utf-8')).toMatchSnapshot();
    expect(appTree.read('my-app/index.html', 'utf-8')).toContain('main.tsx');
  });

  it('should setup vite if bundler is vite (--js)', async () => {
    await applicationGenerator(appTree, {
      ...schema,
      directory: 'my-app',
      bundler: 'vite',
      js: true,
    });

    expect(appTree.read('my-app/index.html', 'utf-8')).toContain('main.jsx');
    expect(appTree.exists('my-app/src/main.jsx')).toBeTruthy();
  });

  it('should setup the nx vite dev server builder if bundler is vite', async () => {
    await applicationGenerator(appTree, {
      ...schema,
      directory: 'my-app',
      bundler: 'vite',
    });

    expect(appTree.exists('my-app/vite.config.mts')).toBeTruthy();
  });

  it('should setup the eslint builder', async () => {
    await applicationGenerator(appTree, { ...schema, directory: 'my-app' });

    expect(appTree.exists('my-app/eslint.config.mjs')).toBeTruthy();
  });

  describe('--unit-test-runner none', () => {
    it('should not generate test configuration', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        unitTestRunner: 'none',
      });

      expect(appTree.exists('jest.config.cts')).toBeFalsy();
      expect(appTree.exists('my-app/src/app/app.spec.tsx')).toBeFalsy();
      expect(appTree.exists('my-app/tsconfig.spec.json')).toBeFalsy();
      expect(appTree.exists('my-app/jest.config.cts')).toBeFalsy();
    });
  });

  describe('--e2e-test-runner none', () => {
    it('should not generate test configuration', async () => {
      await applicationGenerator(appTree, { ...schema, e2eTestRunner: 'none' });

      expect(appTree.exists('my-app-e2e')).toBeFalsy();
      expect(appTree.exists('my-app-e2e/cypress.config.ts')).toBeFalsy();
    });
  });

  describe('--e2e-test-runner playwright', () => {
    it('should setup playwright', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        e2eTestRunner: 'playwright',
      });

      expect(appTree.exists('my-app-e2e/playwright.config.mts')).toBeTruthy();
      expect(appTree.exists('my-app-e2e/src/example.spec.ts')).toBeTruthy();
    });
  });

  describe('--enableTypedLinting', () => {
    it.each(['playwright', 'cypress'] as const)(
      'should forward the flag to the %s e2e project',
      async (e2eTestRunner) => {
        await applicationGenerator(appTree, {
          ...schema,
          e2eTestRunner,
          enableTypedLinting: true,
        });

        expect(appTree.read('my-app-e2e/eslint.config.mjs', 'utf-8')).toContain(
          'projectService: true'
        );
      }
    );

    it('should not set up typed linting in the e2e project by default', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        e2eTestRunner: 'playwright',
      });

      expect(
        appTree.read('my-app-e2e/eslint.config.mjs', 'utf-8')
      ).not.toContain('projectService');
    });
  });

  it('should generate functional components by default', async () => {
    await applicationGenerator(appTree, schema);

    const appContent = appTree.read('my-app/src/app/app.tsx').toString();

    expect(appContent).not.toMatch(/extends Component/);
  });

  it(`should use the correct case for file import in the spec file`, async () => {
    await applicationGenerator(appTree, { ...schema });

    const appSpecContent = appTree
      .read('my-app/src/app/app.spec.tsx')
      .toString();

    expect(appSpecContent).toMatch(/import App from '.\/app'/);
  });

  it('should add flat config and ESLint v10 plugins by default', async () => {
    delete process.env.ESLINT_USE_FLAT_CONFIG;
    await applicationGenerator(appTree, { ...schema, linter: 'eslint' });

    const packageJson = readJson(appTree, '/package.json');

    expect(packageJson.devDependencies.eslint).toMatch(/^\^?10\./);
    expect(packageJson.devDependencies['eslint-plugin-import-x']).toMatch(
      /^\^?4\./
    );
    expect(packageJson.devDependencies['eslint-plugin-react-hooks']).toMatch(
      /^\^?7\./
    );
    // react/jsx-a11y/import have no ESLint v10 release, so they must not install
    expect(packageJson.devDependencies['eslint-plugin-react']).toBeUndefined();
    expect(
      packageJson.devDependencies['eslint-plugin-jsx-a11y']
    ).toBeUndefined();
    expect(packageJson.devDependencies['eslint-plugin-import']).toBeUndefined();
  });

  it('should add .eslintrc.json and dependencies', async () => {
    process.env.ESLINT_USE_FLAT_CONFIG = 'false';
    await applicationGenerator(appTree, { ...schema, linter: 'eslint' });

    const packageJson = readJson(appTree, '/package.json');

    expect(packageJson.devDependencies.eslint).toBeDefined();
    expect(packageJson.devDependencies['@nx/eslint']).toBeDefined();
    expect(packageJson.devDependencies['@nx/eslint-plugin']).toBeDefined();
    expect(packageJson.devDependencies['eslint-plugin-react']).toBeDefined();
    expect(
      packageJson.devDependencies['eslint-plugin-react-hooks']
    ).toBeDefined();
    expect(
      packageJson.devDependencies['@typescript-eslint/parser']
    ).toBeDefined();
    expect(
      packageJson.devDependencies['@typescript-eslint/eslint-plugin']
    ).toBeDefined();
    expect(packageJson.devDependencies['eslint-config-prettier']).toBeDefined();

    const eslintJson = readJson(appTree, '/my-app/.eslintrc.json');
    expect(eslintJson).toMatchInlineSnapshot(`
      {
        "extends": [
          "plugin:@nx/react",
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
        ],
      }
    `);
  });

  describe('--class-component', () => {
    it('should generate class components', async () => {
      await applicationGenerator(appTree, { ...schema, classComponent: true });

      const appContent = appTree.read('my-app/src/app/app.tsx').toString();

      expect(appContent).toMatch(/extends Component/);
    });
  });

  describe('--style none', () => {
    it('should not generate any styles', async () => {
      await applicationGenerator(appTree, { ...schema, style: 'none' });

      expect(appTree.exists('my-app/src/app/app.tsx')).toBeTruthy();
      expect(appTree.exists('my-app/src/app/app.spec.tsx')).toBeTruthy();
      expect(appTree.exists('my-app/src/app/app.css')).toBeFalsy();
      expect(appTree.exists('my-app/src/app/app.scss')).toBeFalsy();
      expect(appTree.exists('my-app/src/app/app.module.css')).toBeFalsy();
      expect(appTree.exists('my-app/src/app/app.module.scss')).toBeFalsy();

      const content = appTree.read('my-app/src/app/app.tsx').toString();
      expect(content).not.toContain('styled-components');
      expect(content).not.toContain('<StyledApp>');
      expect(content).not.toContain('@emotion/styled');
      expect(content).not.toContain('<StyledApp>');

      //for imports
      expect(content).not.toContain('app.css');
      expect(content).not.toContain('app.scss');
      expect(content).not.toContain('app.module.css');
      expect(content).not.toContain('app.module.scss');
    });

    it('should set defaults when style: none', async () => {
      await applicationGenerator(appTree, { ...schema, style: 'none' });

      const nxJson = readNxJson(appTree);
      expect(nxJson.generators['@nx/react']).toMatchObject({
        application: {
          style: 'none',
        },
        component: {
          style: 'none',
        },
        library: {
          style: 'none',
        },
      });
    });

    it('should exclude styles', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        style: 'none',
        bundler: 'webpack',
      });

      expect(
        appTree.read('my-app/webpack.config.js', 'utf-8')
      ).toMatchSnapshot();
    });

    it('should not break if bundler is vite', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        style: 'none',
        bundler: 'vite',
      });

      expect(appTree.read('my-app/vite.config.mts', 'utf-8')).toMatchSnapshot();
    });
  });

  describe('--routing', () => {
    it('should add routes to the App component', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        routing: true,
      });

      const mainSource = appTree.read('my-app/src/main.tsx').toString();

      const componentSource = appTree.read('my-app/src/app/app.tsx').toString();

      expect(mainSource).toContain('react-router-dom');
      expect(mainSource).toContain('<BrowserRouter>');
      expect(mainSource).toContain('</BrowserRouter>');
      expect(componentSource).toMatch(/<Route\s*path="\/"/);
      expect(componentSource).toMatch(/<Link\s*to="\/"/);
    });
  });

  it('should add custom webpack config', async () => {
    await applicationGenerator(appTree, {
      ...schema,
      bundler: 'webpack',
    });

    expect(appTree.read('my-app/webpack.config.js', 'utf-8')).toMatchSnapshot();
  });

  it('should NOT add custom webpack config if bundler is vite', async () => {
    await applicationGenerator(appTree, {
      ...schema,
      bundler: 'vite',
    });

    expect(appTree.exists('my-app/webpack.config.js')).toBeFalsy();
  });

  describe('--skipNxJson', () => {
    it('should update workspace with defaults when --skipprojectsConfigurations=false', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        style: 'scss',
        skipNxJson: false,
      });

      const nxJson = readNxJson(appTree);
      expect(nxJson.generators['@nx/react']).toMatchObject({
        application: {
          style: 'scss',
        },
        component: {
          style: 'scss',
        },
        library: {
          style: 'scss',
        },
      });
    });
  });

  describe('--minimal', () => {
    it('should create default application without Nx welcome component', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'plain',
        minimal: true,
      });
      expect(appTree.exists('plain/src/app/nx-welcome.tsx')).toBeFalsy();
      expect(appTree.read('plain/src/app/app.tsx', 'utf-8')).toMatchSnapshot();
    });
  });

  describe('--js', () => {
    it('generates JS files', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        js: true,
      });

      expect(appTree.exists('/my-app/src/app/app.js')).toBe(true);
      expect(appTree.exists('/my-app/src/main.js')).toBe(true);
    });
  });

  describe('--no-strict', () => {
    it('should not add options for strict mode', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        strict: false,
      });
      const tsconfigJson = readJson(appTree, '/my-app/tsconfig.json');

      expect(
        tsconfigJson.compilerOptions.forceConsistentCasingInFileNames
      ).not.toBeDefined();
      expect(tsconfigJson.compilerOptions.strict).toEqual(false);
    });
  });

  describe('--compiler', () => {
    it('should install swc packages if --compiler=swc', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        compiler: 'swc',
      });
      const packageJson = readJson(appTree, '/package.json');

      expect(packageJson.devDependencies).toMatchObject({
        '@swc/core': expect.any(String),
        'swc-loader': expect.any(String),
      });
    });

    it('should add .swcrc when --compiler=swc', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        compiler: 'swc',
      });

      expect(readJson(appTree, '/my-app/.swcrc')).toEqual({
        jsc: { target: 'es2016' },
      });
    });
  });

  describe('--use-react-router', () => {
    it('should add react-router to vite.config', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        skipFormat: false,
        useReactRouter: true,
        routing: true,
        bundler: 'vite',
        unitTestRunner: 'vitest',
      });

      expect(appTree.read('my-app/vite.config.mts', 'utf-8'))
        .toMatchInlineSnapshot(`
          "/// <reference types='vitest' />
          import { defineConfig } from 'vite';
          import { reactRouter } from '@react-router/dev/vite';
          import { nxReadySignal } from '@nx/vite/plugins/nx-ready-signal.plugin';

          export default defineConfig(() => ({
            root: import.meta.dirname,
            cacheDir: '../node_modules/.vite/my-app',
            server: {
              port: 4200,
              host: 'localhost',
            },
            preview: {
              port: 4300,
              host: 'localhost',
            },
            resolve: {
              tsconfigPaths: true,
            },
            plugins: [!process.env.VITEST && reactRouter(), nxReadySignal()],
            // Uncomment this if you are using workers.
            // worker: {
            //  plugins: [],
            // },
            build: {
              outDir: '../dist/my-app',
              emptyOutDir: true,
              reportCompressedSize: true,
              commonjsOptions: {
                transformMixedEsModules: true,
              },
            },
            test: {
              name: 'my-app',
              watch: false,
              globals: true,
              environment: 'jsdom',
              include: ['{src,tests}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
              reporters: ['default'],
              coverage: {
                reportsDirectory: '../coverage/my-app',
                provider: 'v8' as const,
              },
            },
          }));
          "
        `);
    });

    it('should add types to tsconfig', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        skipFormat: false,
        useReactRouter: true,
        routing: true,
        bundler: 'vite',
        unitTestRunner: 'vitest',
      });
      const tsconfigSpec = readJson(appTree, 'my-app/tsconfig.json');
      expect(tsconfigSpec.compilerOptions.types).toEqual([
        'vite/client',
        'vitest',
        '@react-router/node',
        'node',
      ]);
    });

    it('should have a project package.json', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        skipFormat: false,
        useReactRouter: true,
        routing: true,
        bundler: 'vite',
        unitTestRunner: 'vitest',
      });

      const packageJson = readJson(appTree, 'my-app/package.json');
      expect(packageJson.dependencies['@react-router/node']).toBeDefined();
      expect(packageJson.dependencies['@react-router/serve']).toBeDefined();
      expect(packageJson.dependencies['react-router']).toBeDefined();
      expect(packageJson.devDependencies['@react-router/dev']).toBeDefined();
    });

    it('should default to Vite 8 when @react-router/dev supports it', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        skipFormat: false,
        useReactRouter: true,
        routing: true,
        bundler: 'vite',
        unitTestRunner: 'vitest',
      });

      const rootPackageJson = readJson(appTree, 'package.json');
      expect(rootPackageJson.devDependencies['vite']).toMatch(/^\^8\./);
    });

    it('should force Vite 7 when workspace has @react-router/dev < 7.14.0', async () => {
      updateJson(appTree, 'package.json', (json) => {
        json.devDependencies = {
          ...json.devDependencies,
          '@react-router/dev': '7.13.2',
        };
        return json;
      });

      await applicationGenerator(appTree, {
        ...schema,
        skipFormat: false,
        useReactRouter: true,
        routing: true,
        bundler: 'vite',
        unitTestRunner: 'vitest',
      });

      const rootPackageJson = readJson(appTree, 'package.json');
      expect(rootPackageJson.devDependencies['vite']).toMatch(/^\^7\./);
    });

    it('should be configured to work with jest', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        skipFormat: false,
        useReactRouter: true,
        routing: true,
        bundler: 'vite',
        unitTestRunner: 'jest',
      });

      const jestConfig = appTree.read('my-app/jest.config.cts').toString();
      expect(jestConfig).toContain('@nx/react/plugins/jest');
      expect(appTree.read('my-app/tsconfig.spec.json').toString())
        .toMatchInlineSnapshot(`
        "{
          "extends": "./tsconfig.json",
          "compilerOptions": {
            "outDir": "../dist/out-tsc",
            "module": "commonjs",
            "moduleResolution": "bundler",
            "jsx": "react-jsx",
            "types": ["jest", "node", "@nx/react/typings/cssmodule.d.ts", "@nx/react/typings/image.d.ts"]
          },
          "files": ["src/test-setup.ts"],
          "include": [
            "jest.config.ts",
            "jest.config.cts",
            "src/**/*.test.ts",
            "src/**/*.spec.ts",
            "src/**/*.test.tsx",
            "src/**/*.spec.tsx",
            "src/**/*.test.js",
            "src/**/*.spec.js",
            "src/**/*.test.jsx",
            "src/**/*.spec.jsx",
            "src/**/*.d.ts",
            "test/**/*.spec.tsx",
            "test/**/*.spec.ts",
            "test/**/*.test.tsx",
            "test/**/*.test.ts"
          ]
        }
        "
      `);
    });
  });

  describe('--directory="." (--root-project)', () => {
    it('should create files at the root', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        name: 'my-app2',
        directory: '.',
        bundler: 'vite',
      });
      expect(appTree.read('/src/main.tsx')).toBeDefined();
      expect(appTree.read('/e2e/cypress.config.ts')).toBeDefined();

      const rootTsConfig = readJson(appTree, '/tsconfig.json');
      expect(rootTsConfig.extends).toBeUndefined();
      expect(rootTsConfig.compilerOptions.sourceMap).toBe(true);
    });

    it('should setup playwright', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        name: 'my-app3',
        directory: '.',
        e2eTestRunner: 'playwright',
      });

      expect(appTree.exists('e2e/playwright.config.mts')).toBeTruthy();
      expect(appTree.exists('e2e/src/example.spec.ts')).toBeTruthy();
    });
  });

  describe('setup React app with --bundler=vite', () => {
    let viteAppTree: Tree;

    beforeEach(async () => {
      viteAppTree = createTreeWithEmptyWorkspace();
      await applicationGenerator(viteAppTree, { ...schema, bundler: 'vite' });
    });

    it('should setup targets with vite configuration', () => {
      expect(appTree.read('my-app/vite.config.mts', 'utf-8')).toMatchSnapshot();
    });

    it('should add dependencies in package.json', () => {
      const packageJson = readJson(viteAppTree, '/package.json');

      expect(packageJson.devDependencies).toMatchObject({
        vite: expect.any(String),
        '@vitejs/plugin-react': expect.any(String),
      });
    });

    it('should create correct tsconfig compilerOptions', () => {
      const tsconfigJson = readJson(viteAppTree, '/my-app/tsconfig.json');
      expect(tsconfigJson.compilerOptions.jsx).toBe('react-jsx');
    });

    it('should create index.html and vite.config file at the root of the app', () => {
      expect(viteAppTree.exists('/my-app/index.html')).toBe(true);
      expect(viteAppTree.exists('/my-app/vite.config.mts')).toBe(true);
    });

    it('should not include a spec file when the bundler or unitTestRunner is vite and insourceTests is false', async () => {
      // check to make sure that the other spec file exists
      expect(viteAppTree.exists('/my-app/src/app/app.spec.tsx')).toBe(true);

      await applicationGenerator(viteAppTree, {
        ...schema,
        directory: 'insourceTests',
        bundler: 'vite',
        inSourceTests: true,
      });

      expect(viteAppTree.exists('/insourceTests/src/app/app.spec.tsx')).toBe(
        false
      );
    });

    it('should add sass preprocessor when vite is used with scss', async () => {
      await applicationGenerator(viteAppTree, {
        ...schema,
        style: 'scss',
        bundler: 'vite',
        unitTestRunner: 'vitest',
        directory: 'scss',
      });

      expect(readJson(viteAppTree, 'package.json')).toMatchObject({
        devDependencies: {
          sass: expect.any(String),
        },
      });
    });
  });

  it('should enable inference', async () => {
    // ARRANGE
    const tree = createTreeWithEmptyWorkspace();
    let nxJson = readNxJson(tree);
    delete nxJson.targetDefaults;
    updateNxJson(tree, nxJson);

    // ACT
    await applicationGenerator(tree, {
      directory: 'myapp',
      linter: 'none',
      style: 'none',
      e2eTestRunner: 'none',
    });

    // ASSERT
    nxJson = readNxJson(tree);
    expect(
      nxJson.plugins?.some((plugin) =>
        ['@nx/vite/plugin', '@nx/webpack/plugin', '@nx/rspack/plugin'].includes(
          typeof plugin === 'string' ? plugin : plugin.plugin
        )
      )
    ).toBe(true);
    expect(
      readProjectConfiguration(tree, 'myapp').targets?.build
    ).toBeUndefined();
  });

  describe('TS solution setup', () => {
    beforeEach(() => {
      appTree = createTreeWithEmptyWorkspace();
      updateJson(appTree, 'package.json', (json) => {
        json.workspaces = ['packages/*', 'apps/*'];
        return json;
      });
      writeJson(appTree, 'tsconfig.base.json', {
        compilerOptions: {
          composite: true,
          declaration: true,
        },
      });
      writeJson(appTree, 'tsconfig.json', {
        extends: './tsconfig.base.json',
        files: [],
        references: [],
      });
    });

    it('should add project references when using TS solution', async () => {
      await applicationGenerator(appTree, {
        directory: 'myapp',
        linter: 'eslint',
        style: 'none',
        bundler: 'vite',
        unitTestRunner: 'vitest',
        e2eTestRunner: 'playwright',
        useProjectJson: false,
      });

      expect(readJson(appTree, 'tsconfig.json').references)
        .toMatchInlineSnapshot(`
        [
          {
            "path": "./myapp-e2e",
          },
          {
            "path": "./myapp",
          },
        ]
      `);
      const packageJson = readJson(appTree, 'myapp/package.json');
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
      expect(readJson(appTree, 'myapp/tsconfig.json')).toMatchInlineSnapshot(`
        {
          "extends": "../tsconfig.base.json",
          "files": [],
          "include": [],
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
      expect(readJson(appTree, 'myapp/tsconfig.app.json'))
        .toMatchInlineSnapshot(`
        {
          "compilerOptions": {
            "jsx": "react-jsx",
            "lib": [
              "dom",
            ],
            "module": "esnext",
            "moduleResolution": "bundler",
            "outDir": "dist",
            "rootDir": "src",
            "tsBuildInfoFile": "dist/tsconfig.app.tsbuildinfo",
            "types": [
              "node",
              "@nx/react/typings/cssmodule.d.ts",
              "@nx/react/typings/image.d.ts",
              "vite/client",
            ],
          },
          "exclude": [
            "out-tsc",
            "dist",
            "src/**/*.spec.ts",
            "src/**/*.test.ts",
            "src/**/*.spec.tsx",
            "src/**/*.test.tsx",
            "src/**/*.spec.js",
            "src/**/*.test.js",
            "src/**/*.spec.jsx",
            "src/**/*.test.jsx",
            "vite.config.ts",
            "vite.config.mts",
            "vitest.config.ts",
            "vitest.config.mts",
            "eslint.config.js",
            "eslint.config.cjs",
            "eslint.config.mjs",
          ],
          "extends": "../tsconfig.base.json",
          "include": [
            "src/**/*.js",
            "src/**/*.jsx",
            "src/**/*.ts",
            "src/**/*.tsx",
          ],
        }
      `);
      expect(readJson(appTree, 'myapp/tsconfig.spec.json'))
        .toMatchInlineSnapshot(`
        {
          "compilerOptions": {
            "jsx": "react-jsx",
            "module": "esnext",
            "moduleResolution": "bundler",
            "outDir": "./out-tsc/vitest",
            "types": [
              "vitest/globals",
              "vitest/importMeta",
              "vite/client",
              "node",
              "vitest",
              "@nx/react/typings/cssmodule.d.ts",
              "@nx/react/typings/image.d.ts",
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
              "path": "./tsconfig.app.json",
            },
          ],
        }
      `);
      expect(readJson(appTree, 'myapp-e2e/tsconfig.json'))
        .toMatchInlineSnapshot(`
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

    it('should reference tsconfig.app.json once from tsconfig.spec.json with jest', async () => {
      await applicationGenerator(appTree, {
        directory: 'myapp',
        linter: 'none',
        style: 'none',
        bundler: 'vite',
        unitTestRunner: 'jest',
        e2eTestRunner: 'none',
        useProjectJson: false,
      });

      expect(readJson(appTree, 'myapp/tsconfig.spec.json').references).toEqual([
        { path: './tsconfig.app.json' },
      ]);
    });

    it('should respect the provided name', async () => {
      await applicationGenerator(appTree, {
        directory: 'myapp',
        name: 'myapp',
        linter: 'eslint',
        style: 'none',
        bundler: 'vite',
        unitTestRunner: 'vitest',
        e2eTestRunner: 'playwright',
        useProjectJson: false,
      });

      const packageJson = readJson(appTree, 'myapp/package.json');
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

    it('should add project to workspaces when using TS solution (npm, yarn, bun)', async () => {
      await applicationGenerator(appTree, {
        directory: 'myapp',
        linter: 'eslint',
        style: 'none',
        bundler: 'vite',
        unitTestRunner: 'none',
        e2eTestRunner: 'none',
        useProjectJson: false,
      });
      await applicationGenerator(appTree, {
        directory: 'libs/nested1',
        linter: 'eslint',
        style: 'none',
        bundler: 'vite',
        unitTestRunner: 'none',
        e2eTestRunner: 'none',
      });
      await applicationGenerator(appTree, {
        directory: 'libs/nested2',
        linter: 'eslint',
        style: 'none',
        bundler: 'vite',
        unitTestRunner: 'none',
        e2eTestRunner: 'none',
      });

      const packageJson = readJson(appTree, 'package.json');
      expect(packageJson.workspaces).toEqual([
        'packages/*',
        'apps/*',
        'myapp',
        'libs/*',
      ]);
    });

    it('should add project to workspaces when using TS solution (pnpm)', async () => {
      (detectPackageManager as Mock).mockReturnValue('pnpm');
      updateJson(appTree, 'package.json', (json) => {
        delete json.workspaces;
        return json;
      });
      appTree.write('pnpm-lock.yaml', '');
      appTree.write('pnpm-workspace.yaml', `packages:`);

      await applicationGenerator(appTree, {
        directory: 'myapp',
        linter: 'eslint',
        style: 'none',
        bundler: 'vite',
        unitTestRunner: 'none',
        e2eTestRunner: 'none',
        useProjectJson: false,
      });
      await applicationGenerator(appTree, {
        directory: 'apps/nested1',
        linter: 'eslint',
        style: 'none',
        bundler: 'vite',
        unitTestRunner: 'none',
        e2eTestRunner: 'none',
        useProjectJson: false,
      });
      await applicationGenerator(appTree, {
        directory: 'apps/nested2',
        linter: 'eslint',
        style: 'none',
        bundler: 'vite',
        unitTestRunner: 'none',
        e2eTestRunner: 'none',
        useProjectJson: false,
      });
      await applicationGenerator(appTree, {
        directory: 'packages/shared/util',
        linter: 'eslint',
        style: 'none',
        bundler: 'vite',
        unitTestRunner: 'none',
        e2eTestRunner: 'none',
        useProjectJson: false,
      });

      const pnpmContent = appTree.read('pnpm-workspace.yaml', 'utf-8');
      const pnpmWorkspaceFile = load(pnpmContent);

      expect(pnpmWorkspaceFile.packages).toEqual([
        'myapp',
        'apps/*',
        'packages/shared/*',
      ]);
    });

    it('should configure webpack correctly with the output contained within the project root', async () => {
      await applicationGenerator(appTree, {
        directory: 'apps/my-app',
        bundler: 'webpack',
        linter: 'eslint',
        style: 'none',
        e2eTestRunner: 'none',
        useProjectJson: false,
        skipFormat: true,
      });

      expect(appTree.read('apps/my-app/webpack.config.js', 'utf-8'))
        .toMatchInlineSnapshot(`
          "const { NxAppWebpackPlugin } = require('@nx/webpack/app-plugin');
          const { NxReactWebpackPlugin } = require('@nx/react/webpack-plugin');
          const { join } = require('path');

          module.exports = {
            output: {
              path: join(__dirname, 'dist'),
              clean: true,
            },
            devServer: {
              port: 4200,
              historyApiFallback: {
                index: '/index.html',
                disableDotRule: true,
                htmlAcceptHeaders: ['text/html', 'application/xhtml+xml'],
              },
            },
            plugins: [
              new NxAppWebpackPlugin({
                tsConfig: './tsconfig.app.json',
                compiler: 'babel',
                main: './src/main.tsx',
                index: './src/index.html',
                baseHref: '/',
                assets: ["./src/favicon.ico","./src/assets"],
                styles: [],
                outputHashing: process.env['NODE_ENV'] === 'production' ? 'all' : 'none',
                optimization: process.env['NODE_ENV'] === 'production',
              }),
              new NxReactWebpackPlugin(),
            ],
          };
          "
        `);
    });

    it('should configure webpack build task correctly with the output contained within the project root', async () => {
      await applicationGenerator(appTree, {
        directory: 'apps/my-app',
        bundler: 'webpack',
        linter: 'eslint',
        style: 'none',
        e2eTestRunner: 'none',
        useProjectJson: false,
        skipFormat: true,
      });

      expect(appTree.read('apps/my-app/webpack.config.js', 'utf-8')).toContain(
        "path: join(__dirname, 'dist')"
      );
    });

    it('should configure rspack build task correctly with the output contained within the project root', async () => {
      await applicationGenerator(appTree, {
        directory: 'apps/my-app',
        bundler: 'rspack',
        linter: 'eslint',
        style: 'none',
        e2eTestRunner: 'none',
        useProjectJson: false,
        skipFormat: true,
      });

      expect(appTree.read('apps/my-app/rspack.config.js', 'utf-8')).toContain(
        "path: join(__dirname, 'dist')"
      );
    });

    it('should generate project.json if useProjectJson is true', async () => {
      await applicationGenerator(appTree, {
        directory: 'myapp',
        linter: 'eslint',
        style: 'none',
        bundler: 'vite',
        unitTestRunner: 'vitest',
        e2eTestRunner: 'playwright',
        useProjectJson: true,
      });

      expect(appTree.exists('myapp/project.json')).toBeTruthy();
      expect(readProjectConfiguration(appTree, '@proj/myapp'))
        .toMatchInlineSnapshot(`
        {
          "$schema": "../node_modules/nx/schemas/project-schema.json",
          "name": "@proj/myapp",
          "projectType": "application",
          "root": "myapp",
          "sourceRoot": "myapp/src",
          "tags": [],
          "targets": {},
        }
      `);
      expect(readJson(appTree, 'myapp/package.json').nx).toBeUndefined();
      expect(appTree.exists('myapp-e2e/project.json')).toBeTruthy();
      expect(readProjectConfiguration(appTree, '@proj/myapp-e2e'))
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
          "tags": [],
          "targets": {},
        }
      `);
      expect(readJson(appTree, 'myapp-e2e/package.json').nx).toBeUndefined();
    });
  });

  describe('react 19 support', () => {
    beforeEach(() => {
      projectGraph = { dependencies: {}, nodes: {}, externalNodes: {} };
    });

    it('should add react 19 dependencies when react version is not found', async () => {
      projectGraph.externalNodes['npm:react'] = undefined;
      const tree = createTreeWithEmptyWorkspace();

      await applicationGenerator(tree, {
        ...schema,
        directory: 'my-dir/my-app',
      });

      const packageJson = readJson(tree, 'package.json');
      expect(packageJson.dependencies['react']).toMatchInlineSnapshot(
        `"^19.0.0"`
      );
      expect(packageJson.dependencies['react-dom']).toMatchInlineSnapshot(
        `"^19.0.0"`
      );
    });

    it('should add react 18 dependencies when react version is already 18', async () => {
      const tree = createTreeWithEmptyWorkspace();

      projectGraph.externalNodes['npm:react'] = {
        type: 'npm',
        name: 'npm:react',
        data: {
          version: '18.3.1',
          packageName: 'react',
          hash: 'sha512-4+0/v9+l9/3+3/2+2/1+1/0',
        },
      };

      await applicationGenerator(tree, {
        ...schema,
        directory: 'my-dir/my-app',
      });

      const packageJson = readJson(tree, 'package.json');
      expect(packageJson.dependencies['react']).toMatchInlineSnapshot(
        `"18.3.1"`
      );
      expect(packageJson.dependencies['react-dom']).toMatchInlineSnapshot(
        `"18.3.1"`
      );
    });
  });

  describe('--port', () => {
    it('should generate app with custom port for vite', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'my-app',
        bundler: 'vite',
        port: 9000,
      });

      const viteConfig = appTree.read('my-app/vite.config.mts', 'utf-8');
      expect(viteConfig).toMatchInlineSnapshot(`
        "/// <reference types='vitest' />
        import { defineConfig } from 'vite';
        import react from '@vitejs/plugin-react';
        import { nxReadySignal } from '@nx/vite/plugins/nx-ready-signal.plugin';

        export default defineConfig(() => ({
          root: import.meta.dirname,
          cacheDir: '../node_modules/.vite/my-app',
          server:{
            port: 9000,
            host: 'localhost',
          },
          preview:{
            port: 9000,
            host: 'localhost',
          },
          resolve: {
            tsconfigPaths: true,
          },
          plugins: [react(), nxReadySignal()],
          // Uncomment this if you are using workers.
          // worker: {
          //  plugins: [],
          // },
          build: {
            outDir: '../dist/my-app',
            emptyOutDir: true,
            reportCompressedSize: true,
            commonjsOptions: {
              transformMixedEsModules: true,
            },
          },
        }));
        "
      `);
    });

    it('should generate app with custom port for webpack', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'my-app',
        bundler: 'webpack',
        port: 9000,
      });

      const webpackConfig = appTree.read('my-app/webpack.config.js', 'utf-8');
      expect(webpackConfig).toMatchInlineSnapshot(`
        "const { NxAppWebpackPlugin } = require('@nx/webpack/app-plugin');
        const { NxReactWebpackPlugin } = require('@nx/react/webpack-plugin');
        const { join } = require('path');

        module.exports = {
          output: {
            path: join(__dirname, '../dist/my-app'),
            clean: true,
          },
          devServer: {
            port: 9000,
            historyApiFallback: {
              index: '/index.html',
              disableDotRule: true,
              htmlAcceptHeaders: ['text/html', 'application/xhtml+xml'],
            },
          },
          plugins: [
            new NxAppWebpackPlugin({
              tsConfig: './tsconfig.app.json',
              compiler: 'babel',
              main: './src/main.tsx',
              index: './src/index.html',
              baseHref: '/',
              assets: ["./src/favicon.ico","./src/assets"],
              styles: ["./src/styles.css"],
              outputHashing: process.env['NODE_ENV'] === 'production' ? 'all' : 'none',
              optimization: process.env['NODE_ENV'] === 'production',
            }),
            new NxReactWebpackPlugin(),
          ],
        };
        "
      `);
    });

    it('should generate app with custom port for rspack', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'my-app',
        bundler: 'rspack',
        port: 9000,
      });

      const rspackConfig = appTree.read('my-app/rspack.config.js', 'utf-8');
      expect(rspackConfig).toMatchInlineSnapshot(`
        "const { NxAppRspackPlugin } = require('@nx/rspack/app-plugin');
        const { NxReactRspackPlugin } = require('@nx/rspack/react-plugin');
        const { join } = require('path');

        module.exports = {
          output: {
            path: join(__dirname, '../dist/my-app'),
          },
          devServer: {
            port: 9000,
            historyApiFallback: {
              index: '/index.html',
              disableDotRule: true,
              htmlAcceptHeaders: ['text/html', 'application/xhtml+xml'],
            },
          },
          plugins: [
            new NxAppRspackPlugin({
              tsConfig: './tsconfig.app.json',
              main: './src/main.tsx',
              index: './src/index.html',
              baseHref: '/',
              assets: ["./src/favicon.ico","./src/assets"],
              styles: ["./src/styles.css"],
              outputHashing: process.env['NODE_ENV'] === 'production' ? 'all' : 'none',
              optimization: process.env['NODE_ENV'] === 'production',
            }),
            new NxReactRspackPlugin(),
          ],
        };
        "
      `);
    });

    it('should use default port when not specified', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'my-app',
        bundler: 'vite',
      });

      const viteConfig = appTree.read('my-app/vite.config.mts', 'utf-8');
      expect(viteConfig).toMatchInlineSnapshot(`
        "/// <reference types='vitest' />
        import { defineConfig } from 'vite';
        import react from '@vitejs/plugin-react';
        import { nxReadySignal } from '@nx/vite/plugins/nx-ready-signal.plugin';

        export default defineConfig(() => ({
          root: import.meta.dirname,
          cacheDir: '../node_modules/.vite/my-app',
          server:{
            port: 4200,
            host: 'localhost',
          },
          preview:{
            port: 4300,
            host: 'localhost',
          },
          resolve: {
            tsconfigPaths: true,
          },
          plugins: [react(), nxReadySignal()],
          // Uncomment this if you are using workers.
          // worker: {
          //  plugins: [],
          // },
          build: {
            outDir: '../dist/my-app',
            emptyOutDir: true,
            reportCompressedSize: true,
            commonjsOptions: {
              transformMixedEsModules: true,
            },
          },
        }));
        "
      `);
    });

    it('should generate vite app with cypress using custom port', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'my-app',
        bundler: 'vite',
        e2eTestRunner: 'cypress',
        port: 9000,
      });

      const cypressConfig = appTree.read(
        'my-app-e2e/cypress.config.ts',
        'utf-8'
      );
      expect(cypressConfig).toContain("baseUrl: 'http://localhost:9000'");
    });

    it('should generate vite app with playwright using custom port', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'my-app',
        bundler: 'vite',
        e2eTestRunner: 'playwright',
        port: 9000,
      });

      const playwrightConfig = appTree.read(
        'my-app-e2e/playwright.config.mts',
        'utf-8'
      );
      expect(playwrightConfig).toContain(
        "|| getReadyUrl('http://localhost:9000')"
      );
      expect(playwrightConfig).toContain(
        "url: getReadyUrl('http://localhost:9000')"
      );
    });

    it('should generate webpack app with cypress using custom port', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'my-app',
        bundler: 'webpack',
        e2eTestRunner: 'cypress',
        port: 9000,
      });

      const cypressConfig = appTree.read(
        'my-app-e2e/cypress.config.ts',
        'utf-8'
      );
      expect(cypressConfig).toContain("baseUrl: 'http://localhost:9000'");
    });

    it('should generate webpack app with playwright using custom port', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'my-app',
        bundler: 'webpack',
        e2eTestRunner: 'playwright',
        port: 9000,
      });

      const playwrightConfig = appTree.read(
        'my-app-e2e/playwright.config.mts',
        'utf-8'
      );
      expect(playwrightConfig).toContain(
        "|| getReadyUrl('http://localhost:9000')"
      );
      expect(playwrightConfig).toContain(
        "url: getReadyUrl('http://localhost:9000')"
      );
    });

    it('should generate rspack app with cypress using custom port', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'my-app',
        bundler: 'rspack',
        e2eTestRunner: 'cypress',
        port: 9000,
      });

      const cypressConfig = appTree.read(
        'my-app-e2e/cypress.config.ts',
        'utf-8'
      );
      expect(cypressConfig).toContain("baseUrl: 'http://localhost:9000'");
    });

    it('should generate rspack app with playwright using custom port', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'my-app',
        bundler: 'rspack',
        e2eTestRunner: 'playwright',
        port: 9000,
      });

      const playwrightConfig = appTree.read(
        'my-app-e2e/playwright.config.mts',
        'utf-8'
      );
      expect(playwrightConfig).toContain(
        "|| getReadyUrl('http://localhost:9000')"
      );
      expect(playwrightConfig).toContain(
        "url: getReadyUrl('http://localhost:9000')"
      );
    });
  });

  describe('--port', () => {
    it('should not write a dev-server port that was never requested', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'default-app',
        bundler: 'webpack',
      });

      expect(
        readProjectConfiguration(appTree, 'default-app').targets.serve
      ).toBeUndefined();
      expect(appTree.read('default-app/webpack.config.js', 'utf-8')).toContain(
        'port: 4200'
      );
    });

    it('should write an explicitly requested port to the config', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'pinned-app',
        bundler: 'webpack',
        port: 4321,
      });

      expect(appTree.read('pinned-app/webpack.config.js', 'utf-8')).toContain(
        'port: 4321'
      );
    });

    it('should write port 0, which asks the dev server for a free port', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'ephemeral-app',
        bundler: 'webpack',
        port: 0,
      });

      expect(
        appTree.read('ephemeral-app/webpack.config.js', 'utf-8')
      ).toContain('port: 0');
    });

    it('should accept the deprecated devServerPort from programmatic callers', async () => {
      await applicationGenerator(appTree, {
        ...schema,
        directory: 'aliased-app',
        bundler: 'webpack',
        devServerPort: 4322,
      });

      expect(appTree.read('aliased-app/webpack.config.js', 'utf-8')).toContain(
        'port: 4322'
      );
    });
  });
});
