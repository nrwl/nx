import {
  addDependenciesToPackageJson,
  addProjectConfiguration,
  NxJsonConfiguration,
  ProjectConfiguration,
  readJson,
  readProjectConfiguration,
  Tree,
  updateJson,
  writeJson,
} from '@nx/devkit';
import { withPnpm } from '@nx/devkit/internal-testing-utils';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';

import { libraryGenerator } from '@nx/js';
import { TsConfig } from '../../utils/utilities';
import { nxVersion, storybookVersion } from '../../utils/versions';
import configurationGenerator from './configuration';

const storybook10Version = '^10.6.2';
import * as _variousProjects from './test-configs/various-projects.json';
const variousProjects =
  'default' in _variousProjects ? _variousProjects.default : _variousProjects;

// nested code imports graph from the repo, which might have inaccurate graph version
vi.mock('nx/src/project-graph/project-graph', async () => ({
  ...(await vi.importActual<any>('nx/src/project-graph/project-graph')),
  createProjectGraphAsync: vi
    .fn()
    .mockImplementation(async () => ({ nodes: {}, dependencies: {} })),
}));

// Mock storybookMajorVersion to simulate behavior when parsing version ranges
// When version is a range like '^10.1.0', semver.major() throws, causing the function
// to return undefined. This mock preserves the original test behavior.
const mockStorybookMajorVersion = vi.fn();
vi.mock('../../utils/utilities', async () => ({
  ...(await vi.importActual<any>('../../utils/utilities')),
  storybookMajorVersion: (...args: any[]) => mockStorybookMajorVersion(...args),
}));

describe('@nx/storybook:configuration', () => {
  let envBackup: string | undefined;

  beforeEach(() => {
    envBackup = process.env.ESLINT_USE_FLAT_CONFIG;
    delete process.env.ESLINT_USE_FLAT_CONFIG;
  });

  afterEach(() => {
    if (envBackup === undefined) delete process.env.ESLINT_USE_FLAT_CONFIG;
    else process.env.ESLINT_USE_FLAT_CONFIG = envBackup;
  });

  describe('v11', () => {
    let tree: Tree;

    beforeEach(async () => {
      mockStorybookMajorVersion.mockReturnValue(11);
      tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
      await libraryGenerator(tree, {
        directory: 'test-ui-lib',
        bundler: 'none',
        skipFormat: true,
      });
      updateJson(tree, 'package.json', (json) => {
        json.devDependencies ??= {};
        json.devDependencies['storybook'] = storybookVersion;
        return json;
      });
    });

    it('should set up the Vitest addon for interaction tests on Vite frameworks', async () => {
      await configurationGenerator(tree, {
        project: 'test-ui-lib',
        uiFramework: '@storybook/react-vite',
      });

      expect(tree.read('test-ui-lib/.storybook/main.ts', 'utf-8')).toContain(
        `addons: ['@storybook/addon-vitest']`
      );
      expect(
        tree.read('test-ui-lib/vitest.storybook.config.mts', 'utf-8')
      ).toContain(
        `storybookTest({ configDir: join(import.meta.dirname, '.storybook') })`
      );
      expect(
        tree.read('test-ui-lib/vitest.storybook.config.mts', 'utf-8')
      ).toContain(
        'loadConfigFromFile(configEnv, undefined, import.meta.dirname)'
      );
      const { devDependencies } = readJson(tree, 'package.json');
      expect(devDependencies['@storybook/addon-vitest']).toBe(storybookVersion);
      expect(devDependencies['playwright']).toBeDefined();
      expect(devDependencies['@storybook/test-runner']).toBeUndefined();
    });

    it('should install the Vitest browser provider at the declared vitest version', async () => {
      updateJson(tree, 'package.json', (json) => {
        json.devDependencies['vitest'] = '^4.1.0';
        return json;
      });

      await configurationGenerator(tree, {
        project: 'test-ui-lib',
        uiFramework: '@storybook/react-vite',
      });

      const { devDependencies } = readJson(tree, 'package.json');
      expect(devDependencies['vitest']).toBe('^4.1.0');
      expect(devDependencies['@vitest/browser-playwright']).toBe('^4.1.0');
    });

    it.each([
      [
        'a framework that does not use Vite',
        '@storybook/react-webpack5',
        undefined,
      ],
      ['vitest older than 4', '@storybook/react-vite', '^3.2.0'],
    ] as const)(
      'should not set up interaction tests for %s',
      async (_, uiFramework, vitestVersion) => {
        if (vitestVersion) {
          updateJson(tree, 'package.json', (json) => {
            json.devDependencies['vitest'] = vitestVersion;
            return json;
          });
        }

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework,
          interactionTests: true,
        });

        expect(
          tree.read('test-ui-lib/.storybook/main.ts', 'utf-8')
        ).not.toContain('@storybook/addon-vitest');
        expect(tree.exists('test-ui-lib/vitest.storybook.config.mts')).toBe(
          false
        );
        const { devDependencies } = readJson(tree, 'package.json');
        expect(devDependencies['@storybook/addon-vitest']).toBeUndefined();
        expect(devDependencies['@storybook/test-runner']).toBeUndefined();
      }
    );

    it.each([
      { installed: '11.0.3', testRunner: undefined, vitestConfig: true },
      { installed: '10.6.10', testRunner: '^0.24.0', vitestConfig: false },
    ])(
      'should follow the installed Storybook $installed when the declared range spans two majors',
      async ({ installed, testRunner, vitestConfig }) => {
        const { storybookMajorVersion } = await vi.importActual<
          typeof import('../../utils/utilities')
        >('../../utils/utilities');
        mockStorybookMajorVersion.mockImplementation(storybookMajorVersion);
        updateJson(tree, 'package.json', (json) => {
          json.devDependencies['storybook'] = '^10.0.0 || ^11.0.0';
          return json;
        });
        writeJson(tree, 'node_modules/storybook/package.json', {
          version: installed,
        });
        // With a Vite config, the generated main config has no "viteFinal".
        tree.write('test-ui-lib/vite.config.ts', 'export default {};');

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/react-vite',
          interactionTests: true,
        });

        expect(
          readJson(tree, 'package.json').devDependencies[
            '@storybook/test-runner'
          ]
        ).toBe(testRunner);
        expect(tree.exists('test-ui-lib/vitest.storybook.config.mts')).toBe(
          vitestConfig
        );
      }
    );

    it('should not add the test runner target for Angular', async () => {
      await configurationGenerator(tree, {
        project: 'test-ui-lib',
        uiFramework: '@storybook/angular',
        interactionTests: true,
      });

      const { targets } = readProjectConfiguration(tree, 'test-ui-lib');
      expect(targets['build-storybook']).toBeDefined();
      expect(targets['test-storybook']).toBeUndefined();
    });

    it('should configure tsconfig.storybook.json for ESM configs', async () => {
      await configurationGenerator(tree, {
        project: 'test-ui-lib',
        uiFramework: '@storybook/react-vite',
      });

      const { compilerOptions } = readJson(
        tree,
        'test-ui-lib/tsconfig.storybook.json'
      );
      expect(compilerOptions.module).toBe('esnext');
      expect(compilerOptions.moduleResolution).toBe('bundler');
    });
  });

  describe('v10', () => {
    beforeEach(() => {
      // Simulate behavior when version is a range ('^10.1.0'):
      // semver.major() throws on ranges, so storybookMajorVersion returns undefined
      mockStorybookMajorVersion.mockReturnValue(undefined);
    });

    describe('dependencies', () => {
      let tree: Tree;

      beforeEach(async () => {
        tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
        await libraryGenerator(tree, {
          directory: 'test-ui-lib',
          bundler: 'none',
          skipFormat: true,
        });

        updateJson(tree, 'package.json', (json) => {
          json.devDependencies ??= {};
          json.devDependencies['storybook'] = storybook10Version;
          return json;
        });
      });

      it('should deny the build scripts pulled in by @storybook/test-runner', async () => {
        await withPnpm(tree, '11.2.2', () =>
          configurationGenerator(tree, {
            project: 'test-ui-lib',
            uiFramework: '@storybook/react-vite',
            interactionTests: true,
          })
        );

        const pnpmWorkspace = tree.read('pnpm-workspace.yaml', 'utf-8');
        expect(pnpmWorkspace).toMatch(/['"]@swc\/core['"]: false/);
        expect(pnpmWorkspace).toMatch(/['"]?@parcel\/watcher['"]?: false/);
        expect(pnpmWorkspace).toMatch(/['"]?unrs-resolver['"]?: false/);
      });

      it('should deny the core-js build script added for react-webpack5 libraries', async () => {
        await withPnpm(tree, '11.2.2', () =>
          configurationGenerator(tree, {
            project: 'test-ui-lib',
            uiFramework: '@storybook/react-webpack5',
            interactionTests: false,
          })
        );

        expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toMatch(
          /['"]?core-js['"]?: false/
        );
      });

      it('should add angular related dependencies when using Angular as uiFramework', async () => {
        const existing = 'existing';
        const existingVersion = '1.0.0';
        addDependenciesToPackageJson(
          tree,
          { '@nx/storybook': nxVersion, [existing]: existingVersion },
          { [existing]: existingVersion }
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/angular',
        });

        const packageJson = readJson(tree, 'package.json');
        // general deps
        expect(packageJson.dependencies[existing]).toBeDefined();
        expect(packageJson.devDependencies[existing]).toBeDefined();
        expect(
          packageJson.devDependencies['@storybook/addon-essentials']
        ).not.toBeDefined();
        expect(
          packageJson.devDependencies['@storybook/core-server']
        ).not.toBeDefined();
        // angular specific
        expect(packageJson.devDependencies['@storybook/angular']).toBeDefined();
        expect(packageJson.devDependencies['@angular/forms']).toBeDefined();
        const { storybook } = readProjectConfiguration(
          tree,
          'test-ui-lib'
        ).targets;
        expect(storybook.continuous).toBe(true);
        expect(storybook.readyWhen).toEqual({
          port: '{env.SBCONFIG_PORT ?? options.port ?? 9009}',
          host: '{env.SBCONFIG_HOSTNAME ?? options.host ?? localhost}',
        });
        // react specific
        expect(
          packageJson.devDependencies['@storybook/react-webpack5']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@babel/core']).not.toBeDefined();
        expect(packageJson.devDependencies['babel-loader']).not.toBeDefined();
        // generic html specific
        expect(
          packageJson.devDependencies['@storybook/html-webpack5']
        ).not.toBeDefined();
        // generic svelte specific
        expect(
          packageJson.devDependencies['@storybook/svelte-webpack5']
        ).not.toBeDefined();
      });

      it('should add react related dependencies when using React as uiFramework', async () => {
        const existing = 'existing';
        const existingVersion = '1.0.0';
        addDependenciesToPackageJson(
          tree,
          { '@nx/storybook': nxVersion, [existing]: existingVersion },
          { [existing]: existingVersion }
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/react-webpack5',
        });

        const packageJson = readJson(tree, 'package.json');
        // general deps
        expect(packageJson.dependencies[existing]).toBeDefined();
        expect(packageJson.devDependencies[existing]).toBeDefined();
        expect(
          packageJson.devDependencies['@storybook/addon-essentials']
        ).not.toBeDefined();
        // react specific
        expect(
          packageJson.devDependencies['@storybook/react-webpack5']
        ).toBeDefined();
        // angular specific
        expect(
          packageJson.devDependencies['@storybook/angular']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@angular/forms']).not.toBeDefined();
        // generic html specific
        expect(
          packageJson.devDependencies['@storybook/html-webpack5']
        ).not.toBeDefined();
        // generic svelte specific
        expect(
          packageJson.devDependencies['@storybook/svelte-webpack5']
        ).not.toBeDefined();
      });

      it.each([
        ['^7.0.0', false],
        ['^8.0.0', true],
      ])(
        'should resolve tsconfig paths for vite %s without a project vite config',
        async (viteVersion, native) => {
          addDependenciesToPackageJson(tree, {}, { vite: viteVersion });

          await configurationGenerator(tree, {
            project: 'test-ui-lib',
            uiFramework: '@storybook/react-vite',
          });

          const main = tree.read('test-ui-lib/.storybook/main.ts', 'utf-8');
          const packageJson = readJson(tree, 'package.json');
          expect(main.includes('tsconfigPaths: true')).toBe(native);
          expect(main.includes('tsconfigPaths({ loose: true })')).toBe(!native);
          expect(
            packageJson.devDependencies['vite-tsconfig-paths'] !== undefined
          ).toBe(!native);
        }
      );

      it('should add html related dependencies when using html as uiFramework', async () => {
        const existing = 'existing';
        const existingVersion = '1.0.0';
        addDependenciesToPackageJson(
          tree,
          { '@nx/storybook': nxVersion, [existing]: existingVersion },
          { [existing]: existingVersion }
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/html-webpack5',
        });

        const packageJson = readJson(tree, 'package.json');
        // general deps
        expect(packageJson.dependencies[existing]).toBeDefined();
        expect(packageJson.devDependencies[existing]).toBeDefined();
        expect(
          packageJson.devDependencies['@storybook/addon-essentials']
        ).not.toBeDefined();
        // react specific
        expect(
          packageJson.devDependencies['@storybook/react-webpack5']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@babel/core']).not.toBeDefined();
        expect(packageJson.devDependencies['babel-loader']).not.toBeDefined();
        // angular specific
        expect(
          packageJson.devDependencies['@storybook/angular']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@angular/forms']).not.toBeDefined();
        // generic html specific
        expect(
          packageJson.devDependencies['@storybook/html-webpack5']
        ).toBeDefined();
        // generic svelte specific
        expect(
          packageJson.devDependencies['@storybook/svelte-webpack5']
        ).not.toBeDefined();
      });

      it('should add web-components related dependencies when using html as uiFramework', async () => {
        const existing = 'existing';
        const existingVersion = '1.0.0';
        addDependenciesToPackageJson(
          tree,
          { '@nx/storybook': nxVersion, [existing]: existingVersion },
          { [existing]: existingVersion }
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/web-components-vite',
        });

        const packageJson = readJson(tree, 'package.json');
        // general deps
        expect(packageJson.dependencies[existing]).toBeDefined();
        expect(packageJson.devDependencies[existing]).toBeDefined();
        expect(
          packageJson.devDependencies['@storybook/addon-essentials']
        ).not.toBeDefined();
        // react specific
        expect(
          packageJson.devDependencies['@storybook/react-webpack5']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@babel/core']).not.toBeDefined();
        expect(packageJson.devDependencies['babel-loader']).not.toBeDefined();
        // angular specific
        expect(
          packageJson.devDependencies['@storybook/angular']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@angular/forms']).not.toBeDefined();
        // generic html specific
        expect(
          packageJson.devDependencies['@storybook/html-webpack5']
        ).not.toBeDefined();
        // generic web-components specific
        expect(
          packageJson.devDependencies['@storybook/web-components-vite']
        ).toBeDefined();
        // generic vue specific
        expect(
          packageJson.devDependencies['@storybook/vue-webpack5']
        ).not.toBeDefined();
        // generic svelte specific
        expect(
          packageJson.devDependencies['@storybook/svelte-webpack5']
        ).not.toBeDefined();
      });

      it('should add vue related dependencies when using vue as uiFramework', async () => {
        const existing = 'existing';
        const existingVersion = '1.0.0';
        addDependenciesToPackageJson(
          tree,
          { '@nx/storybook': nxVersion, [existing]: existingVersion },
          { [existing]: existingVersion }
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/vue-vite',
        });

        const packageJson = readJson(tree, 'package.json');
        // general deps
        expect(packageJson.dependencies[existing]).toBeDefined();
        expect(packageJson.devDependencies[existing]).toBeDefined();
        expect(
          packageJson.devDependencies['@storybook/addon-essentials']
        ).not.toBeDefined();
        // react specific
        expect(
          packageJson.devDependencies['@storybook/react-webpack5']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@babel/core']).not.toBeDefined();
        expect(packageJson.devDependencies['babel-loader']).not.toBeDefined();
        // angular specific
        expect(
          packageJson.devDependencies['@storybook/angular']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@angular/forms']).not.toBeDefined();
        // generic html specific
        expect(
          packageJson.devDependencies['@storybook/html-webpack5']
        ).not.toBeDefined();
        // generic web-components specific
        expect(
          packageJson.devDependencies['@storybook/web-components-webpack5']
        ).not.toBeDefined();
        // generic svelte specific
        expect(
          packageJson.devDependencies['@storybook/svelte-webpack5']
        ).not.toBeDefined();
        // generic vue specific
        expect(
          packageJson.devDependencies['@storybook/vue-vite']
        ).toBeDefined();
      });

      it('should add vue3 related dependencies when using vue3 as uiFramework', async () => {
        const existing = 'existing';
        const existingVersion = '1.0.0';
        addDependenciesToPackageJson(
          tree,
          { '@nx/storybook': nxVersion, [existing]: existingVersion },
          { [existing]: existingVersion }
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/vue3-vite',
        });

        const packageJson = readJson(tree, 'package.json');
        // general deps
        expect(packageJson.dependencies[existing]).toBeDefined();
        expect(packageJson.devDependencies[existing]).toBeDefined();
        expect(
          packageJson.devDependencies['@storybook/addon-essentials']
        ).not.toBeDefined();
        // react specific
        expect(
          packageJson.devDependencies['@storybook/react-webpack5']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@babel/core']).not.toBeDefined();
        expect(packageJson.devDependencies['babel-loader']).not.toBeDefined();
        // angular specific
        expect(
          packageJson.devDependencies['@storybook/angular']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@angular/forms']).not.toBeDefined();
        // generic html specific
        expect(
          packageJson.devDependencies['@storybook/html-webpack5']
        ).not.toBeDefined();
        // generic vue specific
        expect(
          packageJson.devDependencies['@storybook/vue-webpack5']
        ).not.toBeDefined();
        // generic web-components specific
        expect(
          packageJson.devDependencies['@storybook/web-components-webpack5']
        ).not.toBeDefined();
        // generic svelte specific
        expect(
          packageJson.devDependencies['@storybook/svelte-webpack5']
        ).not.toBeDefined();
        // generic vue3 specific
        expect(
          packageJson.devDependencies['@storybook/vue3-vite']
        ).toBeDefined();
      });

      it('should add svelte related dependencies when using svelte as uiFramework', async () => {
        const existing = 'existing';
        const existingVersion = '1.0.0';
        addDependenciesToPackageJson(
          tree,
          { '@nx/storybook': nxVersion, [existing]: existingVersion },
          { [existing]: existingVersion }
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/svelte-vite',
        });

        const packageJson = readJson(tree, 'package.json');
        // general deps
        expect(packageJson.dependencies[existing]).toBeDefined();
        expect(packageJson.devDependencies[existing]).toBeDefined();
        expect(
          packageJson.devDependencies['@storybook/addon-essentials']
        ).not.toBeDefined();
        // react specific
        expect(
          packageJson.devDependencies['@storybook/react-webpack5']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@babel/core']).not.toBeDefined();
        expect(packageJson.devDependencies['babel-loader']).not.toBeDefined();
        // angular specific
        expect(
          packageJson.devDependencies['@storybook/angular']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@angular/forms']).not.toBeDefined();
        // generic html specific
        expect(
          packageJson.devDependencies['@storybook/html-webpack5']
        ).not.toBeDefined();
        // generic vue specific
        expect(
          packageJson.devDependencies['@storybook/vue-webpack5']
        ).not.toBeDefined();
        // generic web-components specific
        expect(
          packageJson.devDependencies['@storybook/web-components-webpack5']
        ).not.toBeDefined();
        // generic vue3 specific
        expect(
          packageJson.devDependencies['@storybook/vue3-webpack5']
        ).not.toBeDefined();
        // generic svelte specific
        expect(
          packageJson.devDependencies['@storybook/svelte-vite']
        ).toBeDefined();
      });
    });

    describe('story testing', () => {
      let tree: Tree;

      beforeEach(async () => {
        tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
        await libraryGenerator(tree, {
          directory: 'test-ui-lib',
          bundler: 'none',
          skipFormat: true,
        });
        updateJson(tree, 'package.json', (json) => {
          json.devDependencies ??= {};
          json.devDependencies['storybook'] = storybook10Version;
          return json;
        });
      });

      it('should install the test runner so the inferred target has a binary', async () => {
        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/react-vite',
        });

        const { devDependencies } = readJson(tree, 'package.json');
        expect(devDependencies['@storybook/test-runner']).toBe('^0.24.0');
      });

      it('should not install a runner when interactionTests is false', async () => {
        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/react-vite',
          interactionTests: false,
        });

        const { devDependencies } = readJson(tree, 'package.json');
        expect(devDependencies['@storybook/test-runner']).not.toBeDefined();
      });
    });

    describe('basic functionalities', () => {
      let tree: Tree;

      beforeEach(async () => {
        tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
        updateJson<NxJsonConfiguration>(tree, 'nx.json', (json) => {
          json.namedInputs = {
            production: ['default'],
          };
          return json;
        });
        await libraryGenerator(tree, {
          directory: 'test-ui-lib',
          bundler: 'none',
        });
        writeJson(tree, 'package.json', {
          devDependencies: {
            '@storybook/react-webpack5': storybook10Version,
            storybook: storybook10Version,
          },
        });
      });

      it('should generate TypeScript Configuration files by default', async () => {
        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/angular',
        });

        expect(tree.exists('test-ui-lib/tsconfig.storybook.json')).toBeFalsy();
        expect(
          tree.read('test-ui-lib/.storybook/main.ts', 'utf-8')
        ).toMatchSnapshot();
        expect(tree.exists('test-ui-lib/.storybook/preview.ts')).toBeTruthy();
      });

      it('should update `tsconfig.lib.json` file', async () => {
        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/react-webpack5',
        });
        const tsconfigJson = readJson<TsConfig>(
          tree,
          'test-ui-lib/tsconfig.lib.json'
        ) as Required<TsConfig>;

        expect(tsconfigJson.exclude).toContain('**/*.stories.ts');
        expect(tsconfigJson.exclude).toContain('**/*.stories.js');
        expect(tsconfigJson.exclude).toContain('**/*.stories.jsx');
        expect(tsconfigJson.exclude).toContain('**/*.stories.tsx');
      });

      it('should update `tsconfig.json` file', async () => {
        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/react-webpack5',
        });
        const tsconfigJson = readJson<TsConfig>(
          tree,
          'test-ui-lib/tsconfig.json'
        );

        expect(tsconfigJson.references).toMatchInlineSnapshot(`
        [
          {
            "path": "./tsconfig.lib.json",
          },
          {
            "path": "./tsconfig.spec.json",
          },
          {
            "path": "./tsconfig.storybook.json",
          },
        ]
      `);
      });

      it("should update the project's .eslintrc.json if config exists", async () => {
        process.env.ESLINT_USE_FLAT_CONFIG = 'false';
        await libraryGenerator(tree, {
          directory: 'test-ui-lib2',
          linter: 'eslint',
        });

        updateJson(tree, 'test-ui-lib2/.eslintrc.json', (json) => {
          json.parserOptions = {
            project: [],
          };
          return json;
        });

        await configurationGenerator(tree, {
          project: 'test-ui-lib2',
          uiFramework: '@storybook/react-webpack5',
        });

        expect(readJson(tree, 'test-ui-lib2/.eslintrc.json').parserOptions)
          .toMatchInlineSnapshot(`
        {
          "project": [
            "test-ui-lib2/tsconfig.storybook.json",
          ],
        }
      `);
      });

      it("should update the project's flat config when its file name differs from the root config", async () => {
        tree.write('eslint.config.cjs', 'module.exports = [];');
        tree.write(
          'test-ui-lib/eslint.config.mjs',
          `export default [{ languageOptions: { parserOptions: { project: ['test-ui-lib/tsconfig.lib.json'] } } }];`
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/react-webpack5',
        });

        expect(tree.read('test-ui-lib/eslint.config.mjs', 'utf-8')).toContain(
          `project: ['test-ui-lib/tsconfig.lib.json', 'test-ui-lib/tsconfig.storybook.json']`
        );
        expect(tree.read('eslint.config.cjs', 'utf-8')).not.toContain(
          'tsconfig.storybook.json'
        );
      });

      it('should have the proper typings', async () => {
        await libraryGenerator(tree, {
          directory: 'test-ui-lib2',
          linter: 'eslint',
        });

        await configurationGenerator(tree, {
          project: 'test-ui-lib2',
          uiFramework: '@storybook/react-webpack5',
        });

        expect(
          tree.read('test-ui-lib2/tsconfig.storybook.json', 'utf-8')
        ).toMatchSnapshot();

        expect(
          readJson(tree, 'package.json').devDependencies['core-js']
        ).toBeTruthy();
      });

      it('should generate TS config for project by default', async () => {
        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/angular',
        });

        expect(
          tree.read('test-ui-lib/.storybook/main.ts', 'utf-8')
        ).toMatchSnapshot();
        expect(tree.exists('test-ui-lib/.storybook/preview.ts')).toBeTruthy();
        expect(tree.exists('test-ui-lib/.storybook/main.js')).toBeFalsy();
        expect(tree.exists('test-ui-lib/.storybook/preview.js')).toBeFalsy();
      });

      it('should add test-storybook target', async () => {
        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          interactionTests: true,
          uiFramework: '@storybook/react-webpack5',
        });

        expect(
          readJson(tree, 'package.json').devDependencies['core-js']
        ).toBeTruthy();
      });

      it('should not add tsconfig.storybook.json to nx.json when using Angular', async () => {
        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/angular',
        });

        const nxJson = readJson<NxJsonConfiguration>(tree, 'nx.json');
        expect(nxJson.namedInputs.production).not.toContain(
          '!{projectRoot}/tsconfig.storybook.json'
        );
        expect(nxJson.targetDefaults?.['build-storybook']).toBeUndefined();
        expect(nxJson.plugins).toContainEqual(
          expect.objectContaining({ plugin: '@nx/storybook/plugin' })
        );
      });

      it('should add tsconfig.storybook.json to nx.json when not using Angular', async () => {
        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/react-webpack5',
        });

        const nxJson = readJson<NxJsonConfiguration>(tree, 'nx.json');
        expect(nxJson.namedInputs.production).toContain(
          '!{projectRoot}/tsconfig.storybook.json'
        );
        expect(nxJson.targetDefaults?.['build-storybook']).toBeUndefined();
        expect(nxJson.plugins).toContainEqual(
          expect.objectContaining({ plugin: '@nx/storybook/plugin' })
        );
      });
    });

    describe('update root tsconfig.json', () => {
      let tree: Tree;

      beforeEach(async () => {
        tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
        await libraryGenerator(tree, {
          directory: 'test-ui-lib',
          bundler: 'none',
          skipFormat: true,
        });

        updateJson(tree, 'package.json', (json) => {
          json.devDependencies ??= {};
          json.devDependencies['storybook'] = storybook10Version;
          return json;
        });
      });

      it('should write node10 moduleResolution in ts-node options on TypeScript < 6', async () => {
        updateJson(tree, 'package.json', (json) => ({
          ...json,
          devDependencies: { ...json.devDependencies, typescript: '~5.9.2' },
        }));
        tree.write(
          'tsconfig.json',
          JSON.stringify({
            extends: './tsconfig.base.json',
            compilerOptions: {},
            files: [],
            include: [],
          })
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
        });

        const tsconfig = readJson(tree, 'tsconfig.json');
        expect(tsconfig['ts-node'].compilerOptions.moduleResolution).toEqual(
          'node10'
        );
      });

      it('should set the tsnode module to commonjs if there is a root tsconfig.json', async () => {
        tree.write(
          'tsconfig.json',
          JSON.stringify({
            extends: './tsconfig.base.json',
            compilerOptions: {
              jsx: 'react-jsx',
              allowJs: true,
              esModuleInterop: true,
              allowSyntheticDefaultImports: true,
              forceConsistentCasingInFileNames: true,
              strict: true,
              noImplicitOverride: true,
              noPropertyAccessFromIndexSignature: true,
              noImplicitReturns: true,
              noFallthroughCasesInSwitch: true,
            },
            files: [],
            include: [],
            references: [
              {
                path: './tsconfig.app.json',
              },
              {
                path: './.storybook/tsconfig.json',
              },
            ],
          })
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
        });

        const tsconfig = readJson(tree, 'tsconfig.json');
        expect(tsconfig['ts-node'].compilerOptions.module).toEqual('commonjs');
      });

      it('should set the tsnode module to commonjs and respect other tsnode settings', async () => {
        tree.write(
          'tsconfig.json',
          JSON.stringify({
            extends: './tsconfig.base.json',
            compilerOptions: {
              jsx: 'react-jsx',
              allowJs: true,
              esModuleInterop: true,
              allowSyntheticDefaultImports: true,
              forceConsistentCasingInFileNames: true,
              strict: true,
              noImplicitOverride: true,
              noPropertyAccessFromIndexSignature: true,
              noImplicitReturns: true,
              noFallthroughCasesInSwitch: true,
            },
            files: [],
            include: [],
            'ts-node': {
              otherSetting: 'value',
              compilerOptions: {
                test: 'my-test-value',
                module: 'my-module-value',
              },
            },
          })
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
        });

        const tsconfig = readJson(tree, 'tsconfig.json');
        expect(tsconfig['ts-node'].otherSetting).toEqual('value');
        expect(tsconfig['ts-node'].compilerOptions.module).toEqual('commonjs');
        expect(tsconfig['ts-node'].compilerOptions.test).toEqual(
          'my-test-value'
        );
      });
    });

    describe('generate Storybook configuration for all types of projects', () => {
      let tree: Tree;
      let testCases: string[][] = [];

      for (const [name, project] of Object.entries(variousProjects)) {
        testCases.push([
          `${
            project.projectType === 'application' ? 'apps' : 'libs'
          }/${name}/.storybook/`,
        ]);
      }

      beforeAll(async () => {
        tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
        for (const [name, project] of Object.entries(variousProjects)) {
          addProjectConfiguration(tree, name, project as ProjectConfiguration);
          writeJson(
            tree,
            `${
              project.projectType === 'application' ? 'apps' : 'libs'
            }/${name}/tsconfig.json`,
            {}
          );
        }

        updateJson(tree, 'package.json', (json) => {
          json.devDependencies ??= {};
          json.devDependencies['storybook'] = storybook10Version;
          return json;
        });

        tree.write('libs/react-vite/vite.config.ts', 'export default {}');
        tree.write('apps/main-vite/vite.config.ts', 'export default {}');
        tree.write('apps/main-vite-ts/vite.config.ts', 'export default {}');
        tree.write('apps/reapp/vite.config.ts', 'export default {}');
        tree.write('apps/wv1/vite.config.ts', 'export default {}');
        tree.write('apps/nextapp/next.config.js', 'export default {}');

        await configurationGenerator(tree, {
          project: 'reapp',
          tsConfiguration: false,
          uiFramework: '@storybook/react-vite',
        });
        await configurationGenerator(tree, {
          project: 'main-vite',
          tsConfiguration: false,
          uiFramework: '@storybook/react-vite',
        });
        await configurationGenerator(tree, {
          project: 'main-vite-ts',
          uiFramework: '@storybook/react-vite',
        });
        await configurationGenerator(tree, {
          project: 'main-webpack',
          uiFramework: '@storybook/react-webpack5',
        });
        await configurationGenerator(tree, {
          project: 'reappw',
          uiFramework: '@storybook/react-webpack5',
        });
        await configurationGenerator(tree, {
          project: 'react-rollup',
          uiFramework: '@storybook/react-webpack5',
        });

        await configurationGenerator(tree, {
          project: 'react-vite',
          uiFramework: '@storybook/react-vite',
        });

        await configurationGenerator(tree, {
          project: 'nextapp',
          uiFramework: '@storybook/nextjs',
        });

        await configurationGenerator(tree, {
          project: 'react-swc',
          uiFramework: '@storybook/react-webpack5',
        });

        await configurationGenerator(tree, {
          project: 'wv1',
          uiFramework: '@storybook/web-components-vite',
        });
      });

      test.each(testCases)(
        'should contain the correct configuration in %j',
        (storybookConfigPath) => {
          if (tree.exists(storybookConfigPath)) {
            if (tree.exists(`${storybookConfigPath}main.ts`)) {
              expect(
                tree.read(`${storybookConfigPath}main.ts`, 'utf-8')
              ).toMatchSnapshot();
            }
            if (tree.exists(`${storybookConfigPath}main.js`)) {
              expect(
                tree.read(`${storybookConfigPath}main.js`, 'utf-8')
              ).toMatchSnapshot();
            }
            expect(
              tree.read(`${storybookConfigPath}tsconfig.json`, 'utf-8')
            ).toMatchSnapshot();
          }
        }
      );
    });

    describe('TS solution setup', () => {
      let tree: Tree;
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

        // force v9
        updateJson(tree, 'package.json', (json) => {
          json.devDependencies ??= {};
          json.devDependencies['storybook'] = storybook10Version;
          return json;
        });
      });

      it('should add project references when using TS solution', async () => {
        await libraryGenerator(tree, {
          directory: 'mylib',
          bundler: 'none',
          skipFormat: true,
          useProjectJson: false,
        });

        await configurationGenerator(tree, {
          project: '@proj/mylib',
          uiFramework: '@storybook/react-vite',
        });

        expect(readJson(tree, 'tsconfig.json')).toMatchInlineSnapshot(`
        {
          "extends": "./tsconfig.base.json",
          "files": [],
          "references": [
            {
              "path": "./mylib",
            },
          ],
          "ts-node": {
            "compilerOptions": {
              "module": "commonjs",
              "moduleResolution": "bundler",
            },
          },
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
              "path": "./tsconfig.storybook.json",
            },
          ],
        }
      `);
        expect(readJson(tree, 'mylib/tsconfig.storybook.json'))
          .toMatchInlineSnapshot(`
        {
          "compilerOptions": {
            "jsx": "preserve",
            "module": "esnext",
            "moduleResolution": "bundler",
            "outDir": "out-tsc/storybook",
          },
          "exclude": [
            "src/**/*.spec.ts",
            "src/**/*.test.ts",
            "src/**/*.spec.js",
            "src/**/*.test.js",
            "src/**/*.spec.tsx",
            "src/**/*.test.tsx",
            "src/**/*.spec.jsx",
            "src/**/*.test.js",
          ],
          "extends": "../tsconfig.base.json",
          "files": [
            "../node_modules/@nx/react/typings/styled-jsx.d.ts",
            "../node_modules/@nx/react/typings/cssmodule.d.ts",
            "../node_modules/@nx/react/typings/image.d.ts",
          ],
          "include": [
            "src/**/*.stories.ts",
            "src/**/*.stories.js",
            "src/**/*.stories.jsx",
            "src/**/*.stories.tsx",
            "src/**/*.stories.mdx",
            ".storybook/*.js",
            ".storybook/*.ts",
          ],
          "references": [
            {
              "path": "./tsconfig.lib.json",
            },
          ],
        }
      `);
      });
    });
  });
  describe('v9', () => {
    beforeEach(() => {
      // '9.1.15' is an exact version, semver.major() returns 9
      mockStorybookMajorVersion.mockReturnValue(9);
    });

    describe('dependencies', () => {
      let tree: Tree;

      beforeEach(async () => {
        tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
        await libraryGenerator(tree, {
          directory: 'test-ui-lib',
          bundler: 'none',
          skipFormat: true,
        });

        updateJson(tree, 'package.json', (json) => {
          json.devDependencies ??= {};
          json.devDependencies['storybook'] = '9.1.15';
          return json;
        });
      });

      it('should add angular related dependencies when using Angular as uiFramework', async () => {
        const existing = 'existing';
        const existingVersion = '1.0.0';
        addDependenciesToPackageJson(
          tree,
          { '@nx/storybook': nxVersion, [existing]: existingVersion },
          { [existing]: existingVersion }
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/angular',
        });

        const packageJson = readJson(tree, 'package.json');
        // general deps
        expect(packageJson.dependencies[existing]).toBeDefined();
        expect(packageJson.devDependencies[existing]).toBeDefined();
        expect(
          packageJson.devDependencies['@storybook/addon-essentials']
        ).not.toBeDefined();
        expect(
          packageJson.devDependencies['@storybook/core-server']
        ).not.toBeDefined();
        // angular specific
        expect(packageJson.devDependencies['@storybook/angular']).toBeDefined();
        expect(packageJson.devDependencies['@angular/forms']).toBeDefined();
        // react specific
        expect(
          packageJson.devDependencies['@storybook/react-webpack5']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@babel/core']).not.toBeDefined();
        expect(packageJson.devDependencies['babel-loader']).not.toBeDefined();
        // generic html specific
        expect(
          packageJson.devDependencies['@storybook/html-webpack5']
        ).not.toBeDefined();
        // generic svelte specific
        expect(
          packageJson.devDependencies['@storybook/svelte-webpack5']
        ).not.toBeDefined();
      });

      it('should add react related dependencies when using React as uiFramework', async () => {
        const existing = 'existing';
        const existingVersion = '1.0.0';
        addDependenciesToPackageJson(
          tree,
          { '@nx/storybook': nxVersion, [existing]: existingVersion },
          { [existing]: existingVersion }
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/react-webpack5',
        });

        const packageJson = readJson(tree, 'package.json');
        // general deps
        expect(packageJson.dependencies[existing]).toBeDefined();
        expect(packageJson.devDependencies[existing]).toBeDefined();
        expect(
          packageJson.devDependencies['@storybook/addon-essentials']
        ).not.toBeDefined();
        // react specific
        expect(
          packageJson.devDependencies['@storybook/react-webpack5']
        ).toBeDefined();
        // angular specific
        expect(
          packageJson.devDependencies['@storybook/angular']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@angular/forms']).not.toBeDefined();
        // generic html specific
        expect(
          packageJson.devDependencies['@storybook/html-webpack5']
        ).not.toBeDefined();
        // generic svelte specific
        expect(
          packageJson.devDependencies['@storybook/svelte-webpack5']
        ).not.toBeDefined();
      });

      it('should add html related dependencies when using html as uiFramework', async () => {
        const existing = 'existing';
        const existingVersion = '1.0.0';
        addDependenciesToPackageJson(
          tree,
          { '@nx/storybook': nxVersion, [existing]: existingVersion },
          { [existing]: existingVersion }
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/html-webpack5',
        });

        const packageJson = readJson(tree, 'package.json');
        // general deps
        expect(packageJson.dependencies[existing]).toBeDefined();
        expect(packageJson.devDependencies[existing]).toBeDefined();
        expect(
          packageJson.devDependencies['@storybook/addon-essentials']
        ).not.toBeDefined();
        // react specific
        expect(
          packageJson.devDependencies['@storybook/react-webpack5']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@babel/core']).not.toBeDefined();
        expect(packageJson.devDependencies['babel-loader']).not.toBeDefined();
        // angular specific
        expect(
          packageJson.devDependencies['@storybook/angular']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@angular/forms']).not.toBeDefined();
        // generic html specific
        expect(
          packageJson.devDependencies['@storybook/html-webpack5']
        ).toBeDefined();
        // generic svelte specific
        expect(
          packageJson.devDependencies['@storybook/svelte-webpack5']
        ).not.toBeDefined();
      });

      it('should add web-components related dependencies when using html as uiFramework', async () => {
        const existing = 'existing';
        const existingVersion = '1.0.0';
        addDependenciesToPackageJson(
          tree,
          { '@nx/storybook': nxVersion, [existing]: existingVersion },
          { [existing]: existingVersion }
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/web-components-vite',
        });

        const packageJson = readJson(tree, 'package.json');
        // general deps
        expect(packageJson.dependencies[existing]).toBeDefined();
        expect(packageJson.devDependencies[existing]).toBeDefined();
        expect(
          packageJson.devDependencies['@storybook/addon-essentials']
        ).not.toBeDefined();
        // react specific
        expect(
          packageJson.devDependencies['@storybook/react-webpack5']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@babel/core']).not.toBeDefined();
        expect(packageJson.devDependencies['babel-loader']).not.toBeDefined();
        // angular specific
        expect(
          packageJson.devDependencies['@storybook/angular']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@angular/forms']).not.toBeDefined();
        // generic html specific
        expect(
          packageJson.devDependencies['@storybook/html-webpack5']
        ).not.toBeDefined();
        // generic web-components specific
        expect(
          packageJson.devDependencies['@storybook/web-components-vite']
        ).toBeDefined();
        // generic vue specific
        expect(
          packageJson.devDependencies['@storybook/vue-webpack5']
        ).not.toBeDefined();
        // generic svelte specific
        expect(
          packageJson.devDependencies['@storybook/svelte-webpack5']
        ).not.toBeDefined();
      });

      it('should add vue related dependencies when using vue as uiFramework', async () => {
        const existing = 'existing';
        const existingVersion = '1.0.0';
        addDependenciesToPackageJson(
          tree,
          { '@nx/storybook': nxVersion, [existing]: existingVersion },
          { [existing]: existingVersion }
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/vue-vite',
        });

        const packageJson = readJson(tree, 'package.json');
        // general deps
        expect(packageJson.dependencies[existing]).toBeDefined();
        expect(packageJson.devDependencies[existing]).toBeDefined();
        expect(
          packageJson.devDependencies['@storybook/addon-essentials']
        ).not.toBeDefined();
        // react specific
        expect(
          packageJson.devDependencies['@storybook/react-webpack5']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@babel/core']).not.toBeDefined();
        expect(packageJson.devDependencies['babel-loader']).not.toBeDefined();
        // angular specific
        expect(
          packageJson.devDependencies['@storybook/angular']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@angular/forms']).not.toBeDefined();
        // generic html specific
        expect(
          packageJson.devDependencies['@storybook/html-webpack5']
        ).not.toBeDefined();
        // generic web-components specific
        expect(
          packageJson.devDependencies['@storybook/web-components-webpack5']
        ).not.toBeDefined();
        // generic svelte specific
        expect(
          packageJson.devDependencies['@storybook/svelte-webpack5']
        ).not.toBeDefined();
        // generic vue specific
        expect(
          packageJson.devDependencies['@storybook/vue-vite']
        ).toBeDefined();
      });

      it('should add vue3 related dependencies when using vue3 as uiFramework', async () => {
        const existing = 'existing';
        const existingVersion = '1.0.0';
        addDependenciesToPackageJson(
          tree,
          { '@nx/storybook': nxVersion, [existing]: existingVersion },
          { [existing]: existingVersion }
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/vue3-vite',
        });

        const packageJson = readJson(tree, 'package.json');
        // general deps
        expect(packageJson.dependencies[existing]).toBeDefined();
        expect(packageJson.devDependencies[existing]).toBeDefined();
        expect(
          packageJson.devDependencies['@storybook/addon-essentials']
        ).not.toBeDefined();
        // react specific
        expect(
          packageJson.devDependencies['@storybook/react-webpack5']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@babel/core']).not.toBeDefined();
        expect(packageJson.devDependencies['babel-loader']).not.toBeDefined();
        // angular specific
        expect(
          packageJson.devDependencies['@storybook/angular']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@angular/forms']).not.toBeDefined();
        // generic html specific
        expect(
          packageJson.devDependencies['@storybook/html-webpack5']
        ).not.toBeDefined();
        // generic vue specific
        expect(
          packageJson.devDependencies['@storybook/vue-webpack5']
        ).not.toBeDefined();
        // generic web-components specific
        expect(
          packageJson.devDependencies['@storybook/web-components-webpack5']
        ).not.toBeDefined();
        // generic svelte specific
        expect(
          packageJson.devDependencies['@storybook/svelte-webpack5']
        ).not.toBeDefined();
        // generic vue3 specific
        expect(
          packageJson.devDependencies['@storybook/vue3-vite']
        ).toBeDefined();
      });

      it('should add svelte related dependencies when using svelte as uiFramework', async () => {
        const existing = 'existing';
        const existingVersion = '1.0.0';
        addDependenciesToPackageJson(
          tree,
          { '@nx/storybook': nxVersion, [existing]: existingVersion },
          { [existing]: existingVersion }
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/svelte-vite',
        });

        const packageJson = readJson(tree, 'package.json');
        // general deps
        expect(packageJson.dependencies[existing]).toBeDefined();
        expect(packageJson.devDependencies[existing]).toBeDefined();
        expect(
          packageJson.devDependencies['@storybook/addon-essentials']
        ).not.toBeDefined();
        // react specific
        expect(
          packageJson.devDependencies['@storybook/react-webpack5']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@babel/core']).not.toBeDefined();
        expect(packageJson.devDependencies['babel-loader']).not.toBeDefined();
        // angular specific
        expect(
          packageJson.devDependencies['@storybook/angular']
        ).not.toBeDefined();
        expect(packageJson.devDependencies['@angular/forms']).not.toBeDefined();
        // generic html specific
        expect(
          packageJson.devDependencies['@storybook/html-webpack5']
        ).not.toBeDefined();
        // generic vue specific
        expect(
          packageJson.devDependencies['@storybook/vue-webpack5']
        ).not.toBeDefined();
        // generic web-components specific
        expect(
          packageJson.devDependencies['@storybook/web-components-webpack5']
        ).not.toBeDefined();
        // generic vue3 specific
        expect(
          packageJson.devDependencies['@storybook/vue3-webpack5']
        ).not.toBeDefined();
        // generic svelte specific
        expect(
          packageJson.devDependencies['@storybook/svelte-vite']
        ).toBeDefined();
      });
    });

    describe('story testing', () => {
      it('should install a test runner without a Storybook peer on an 8.1 range', async () => {
        const tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
        await libraryGenerator(tree, {
          directory: 'test-ui-lib',
          bundler: 'none',
          skipFormat: true,
        });
        updateJson(tree, 'package.json', (json) => {
          json.devDependencies ??= {};
          json.devDependencies['storybook'] = '~8.1.11';
          return json;
        });

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/react-vite',
        });

        // 0.20+ peers storybook ^8.2, so 8.0/8.1 fall back to the 0.17 line.
        const { devDependencies } = readJson(tree, 'package.json');
        expect(devDependencies['@storybook/test-runner']).toBe('^0.17.0');
      });

      it('should install a test runner compatible with a Storybook 8 caret range', async () => {
        const tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
        await libraryGenerator(tree, {
          directory: 'test-ui-lib',
          bundler: 'none',
          skipFormat: true,
        });
        updateJson(tree, 'package.json', (json) => {
          json.devDependencies ??= {};
          json.devDependencies['storybook'] = '^8.0.0';
          return json;
        });

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/react-vite',
        });

        const { devDependencies } = readJson(tree, 'package.json');
        expect(devDependencies['@storybook/test-runner']).toBe('^0.21.0');
      });

      it('should install the test runner major that peers storybook 9', async () => {
        const tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
        await libraryGenerator(tree, {
          directory: 'test-ui-lib',
          bundler: 'none',
          skipFormat: true,
        });
        updateJson(tree, 'package.json', (json) => {
          json.devDependencies ??= {};
          json.devDependencies['storybook'] = '9.1.15';
          return json;
        });

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/react-vite',
        });

        const { devDependencies } = readJson(tree, 'package.json');
        expect(devDependencies['@storybook/test-runner']).toBe('^0.23.0');
      });

      it.each(['~8.1.11', '^8.0.0', '9.1.15'])(
        'should not deny the jest 30 build scripts on storybook %s, whose test runner runs on jest 29',
        async (storybookRange) => {
          const tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
          await libraryGenerator(tree, {
            directory: 'test-ui-lib',
            bundler: 'none',
            skipFormat: true,
          });
          updateJson(tree, 'package.json', (json) => {
            json.devDependencies ??= {};
            json.devDependencies['storybook'] = storybookRange;
            return json;
          });

          await withPnpm(tree, '11.2.2', () =>
            configurationGenerator(tree, {
              project: 'test-ui-lib',
              uiFramework: '@storybook/react-vite',
              interactionTests: true,
            })
          );

          const pnpmWorkspace = tree.read('pnpm-workspace.yaml', 'utf-8');
          expect(pnpmWorkspace).toMatch(/['"]@swc\/core['"]: false/);
          expect(pnpmWorkspace).not.toContain('@parcel/watcher');
          expect(pnpmWorkspace).not.toContain('unrs-resolver');
        }
      );
    });

    describe('basic functionalities', () => {
      let tree: Tree;

      beforeEach(async () => {
        tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
        updateJson<NxJsonConfiguration>(tree, 'nx.json', (json) => {
          json.namedInputs = {
            production: ['default'],
          };
          return json;
        });
        await libraryGenerator(tree, {
          directory: 'test-ui-lib',
          bundler: 'none',
        });
        writeJson(tree, 'package.json', {
          devDependencies: {
            '@storybook/react-webpack5': '9.1.15',
            storybook: '9.1.15',
          },
        });
      });

      it('should generate TypeScript Configuration files by default', async () => {
        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/angular',
        });

        expect(tree.exists('test-ui-lib/tsconfig.storybook.json')).toBeFalsy();
        expect(
          tree.read('test-ui-lib/.storybook/main.ts', 'utf-8')
        ).toMatchSnapshot();
        expect(tree.exists('test-ui-lib/.storybook/preview.ts')).toBeTruthy();
      });

      it('should update `tsconfig.lib.json` file', async () => {
        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/react-webpack5',
        });
        const tsconfigJson = readJson<TsConfig>(
          tree,
          'test-ui-lib/tsconfig.lib.json'
        ) as Required<TsConfig>;

        expect(tsconfigJson.exclude).toContain('**/*.stories.ts');
        expect(tsconfigJson.exclude).toContain('**/*.stories.js');
        expect(tsconfigJson.exclude).toContain('**/*.stories.jsx');
        expect(tsconfigJson.exclude).toContain('**/*.stories.tsx');
      });

      it('should update `tsconfig.json` file', async () => {
        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/react-webpack5',
        });
        const tsconfigJson = readJson<TsConfig>(
          tree,
          'test-ui-lib/tsconfig.json'
        );

        expect(tsconfigJson.references).toMatchInlineSnapshot(`
        [
          {
            "path": "./tsconfig.lib.json",
          },
          {
            "path": "./tsconfig.spec.json",
          },
          {
            "path": "./tsconfig.storybook.json",
          },
        ]
      `);
      });

      it("should update the project's .eslintrc.json if config exists", async () => {
        process.env.ESLINT_USE_FLAT_CONFIG = 'false';
        await libraryGenerator(tree, {
          directory: 'test-ui-lib2',
          linter: 'eslint',
        });

        updateJson(tree, 'test-ui-lib2/.eslintrc.json', (json) => {
          json.parserOptions = {
            project: [],
          };
          return json;
        });

        await configurationGenerator(tree, {
          project: 'test-ui-lib2',
          uiFramework: '@storybook/react-webpack5',
        });

        expect(readJson(tree, 'test-ui-lib2/.eslintrc.json').parserOptions)
          .toMatchInlineSnapshot(`
        {
          "project": [
            "test-ui-lib2/tsconfig.storybook.json",
          ],
        }
      `);
      });

      it('should have the proper typings', async () => {
        await libraryGenerator(tree, {
          directory: 'test-ui-lib2',
          linter: 'eslint',
        });

        await configurationGenerator(tree, {
          project: 'test-ui-lib2',
          uiFramework: '@storybook/react-webpack5',
        });

        expect(
          tree.read('test-ui-lib2/tsconfig.storybook.json', 'utf-8')
        ).toMatchSnapshot();

        expect(
          readJson(tree, 'package.json').devDependencies['core-js']
        ).toBeTruthy();
      });

      it('should generate TS config for project by default', async () => {
        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          uiFramework: '@storybook/angular',
        });

        expect(
          tree.read('test-ui-lib/.storybook/main.ts', 'utf-8')
        ).toMatchSnapshot();
        expect(tree.exists('test-ui-lib/.storybook/preview.ts')).toBeTruthy();
        expect(tree.exists('test-ui-lib/.storybook/main.js')).toBeFalsy();
        expect(tree.exists('test-ui-lib/.storybook/preview.js')).toBeFalsy();
      });

      it('should add test-storybook target', async () => {
        await configurationGenerator(tree, {
          project: 'test-ui-lib',
          interactionTests: true,
          uiFramework: '@storybook/react-webpack5',
        });

        expect(
          readJson(tree, 'package.json').devDependencies['core-js']
        ).toBeTruthy();
      });
    });

    describe('update root tsconfig.json', () => {
      let tree: Tree;

      beforeEach(async () => {
        tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
        await libraryGenerator(tree, {
          directory: 'test-ui-lib',
          bundler: 'none',
          skipFormat: true,
        });

        updateJson(tree, 'package.json', (json) => {
          json.devDependencies ??= {};
          json.devDependencies['storybook'] = '9.1.15';
          return json;
        });
      });

      it('should set the tsnode module to commonjs if there is a root tsconfig.json', async () => {
        tree.write(
          'tsconfig.json',
          JSON.stringify({
            extends: './tsconfig.base.json',
            compilerOptions: {
              jsx: 'react-jsx',
              allowJs: true,
              esModuleInterop: true,
              allowSyntheticDefaultImports: true,
              forceConsistentCasingInFileNames: true,
              strict: true,
              noImplicitOverride: true,
              noPropertyAccessFromIndexSignature: true,
              noImplicitReturns: true,
              noFallthroughCasesInSwitch: true,
            },
            files: [],
            include: [],
            references: [
              {
                path: './tsconfig.app.json',
              },
              {
                path: './.storybook/tsconfig.json',
              },
            ],
          })
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
        });

        const tsconfig = readJson(tree, 'tsconfig.json');
        expect(tsconfig['ts-node'].compilerOptions.module).toEqual('commonjs');
      });

      it('should set the tsnode module to commonjs and respect other tsnode settings', async () => {
        tree.write(
          'tsconfig.json',
          JSON.stringify({
            extends: './tsconfig.base.json',
            compilerOptions: {
              jsx: 'react-jsx',
              allowJs: true,
              esModuleInterop: true,
              allowSyntheticDefaultImports: true,
              forceConsistentCasingInFileNames: true,
              strict: true,
              noImplicitOverride: true,
              noPropertyAccessFromIndexSignature: true,
              noImplicitReturns: true,
              noFallthroughCasesInSwitch: true,
            },
            files: [],
            include: [],
            'ts-node': {
              otherSetting: 'value',
              compilerOptions: {
                test: 'my-test-value',
                module: 'my-module-value',
              },
            },
          })
        );

        await configurationGenerator(tree, {
          project: 'test-ui-lib',
        });

        const tsconfig = readJson(tree, 'tsconfig.json');
        expect(tsconfig['ts-node'].otherSetting).toEqual('value');
        expect(tsconfig['ts-node'].compilerOptions.module).toEqual('commonjs');
        expect(tsconfig['ts-node'].compilerOptions.test).toEqual(
          'my-test-value'
        );
      });
    });

    describe('generate Storybook configuration for all types of projects', () => {
      let tree: Tree;
      let testCases: string[][] = [];

      for (const [name, project] of Object.entries(variousProjects)) {
        testCases.push([
          `${
            project.projectType === 'application' ? 'apps' : 'libs'
          }/${name}/.storybook/`,
        ]);
      }

      beforeAll(async () => {
        tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
        for (const [name, project] of Object.entries(variousProjects)) {
          addProjectConfiguration(tree, name, project as ProjectConfiguration);
          writeJson(
            tree,
            `${
              project.projectType === 'application' ? 'apps' : 'libs'
            }/${name}/tsconfig.json`,
            {}
          );
        }

        updateJson(tree, 'package.json', (json) => {
          json.devDependencies ??= {};
          json.devDependencies['storybook'] = '9.1.15';
          return json;
        });

        tree.write('libs/react-vite/vite.config.ts', 'export default {}');
        tree.write('apps/main-vite/vite.config.ts', 'export default {}');
        tree.write('apps/main-vite-ts/vite.config.ts', 'export default {}');
        tree.write('apps/reapp/vite.config.ts', 'export default {}');
        tree.write('apps/wv1/vite.config.ts', 'export default {}');
        tree.write('apps/nextapp/next.config.js', 'export default {}');

        await configurationGenerator(tree, {
          project: 'reapp',
          tsConfiguration: false,
          uiFramework: '@storybook/react-vite',
        });
        await configurationGenerator(tree, {
          project: 'main-vite',
          tsConfiguration: false,
          uiFramework: '@storybook/react-vite',
        });
        await configurationGenerator(tree, {
          project: 'main-vite-ts',
          uiFramework: '@storybook/react-vite',
        });
        await configurationGenerator(tree, {
          project: 'main-webpack',
          uiFramework: '@storybook/react-webpack5',
        });
        await configurationGenerator(tree, {
          project: 'reappw',
          uiFramework: '@storybook/react-webpack5',
        });
        await configurationGenerator(tree, {
          project: 'react-rollup',
          uiFramework: '@storybook/react-webpack5',
        });

        await configurationGenerator(tree, {
          project: 'react-vite',
          uiFramework: '@storybook/react-vite',
        });

        await configurationGenerator(tree, {
          project: 'nextapp',
          uiFramework: '@storybook/nextjs',
        });

        await configurationGenerator(tree, {
          project: 'react-swc',
          uiFramework: '@storybook/react-webpack5',
        });

        await configurationGenerator(tree, {
          project: 'wv1',
          uiFramework: '@storybook/web-components-vite',
        });
      });

      test.each(testCases)(
        'should contain the correct configuration in %j',
        (storybookConfigPath) => {
          if (tree.exists(storybookConfigPath)) {
            if (tree.exists(`${storybookConfigPath}main.ts`)) {
              expect(
                tree.read(`${storybookConfigPath}main.ts`, 'utf-8')
              ).toMatchSnapshot();
            }
            if (tree.exists(`${storybookConfigPath}main.js`)) {
              expect(
                tree.read(`${storybookConfigPath}main.js`, 'utf-8')
              ).toMatchSnapshot();
            }
            expect(
              tree.read(`${storybookConfigPath}tsconfig.json`, 'utf-8')
            ).toMatchSnapshot();
          }
        }
      );
    });

    describe('TS solution setup', () => {
      let tree: Tree;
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

        // force v9
        updateJson(tree, 'package.json', (json) => {
          json.devDependencies ??= {};
          json.devDependencies['storybook'] = '9.1.15';
          return json;
        });
      });

      it('should add project references when using TS solution', async () => {
        await libraryGenerator(tree, {
          directory: 'mylib',
          bundler: 'none',
          skipFormat: true,
          useProjectJson: false,
        });

        await configurationGenerator(tree, {
          project: '@proj/mylib',
          uiFramework: '@storybook/react-vite',
        });

        expect(readJson(tree, 'tsconfig.json')).toMatchInlineSnapshot(`
        {
          "extends": "./tsconfig.base.json",
          "files": [],
          "references": [
            {
              "path": "./mylib",
            },
          ],
          "ts-node": {
            "compilerOptions": {
              "module": "commonjs",
              "moduleResolution": "bundler",
            },
          },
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
              "path": "./tsconfig.storybook.json",
            },
          ],
        }
      `);
        expect(readJson(tree, 'mylib/tsconfig.storybook.json'))
          .toMatchInlineSnapshot(`
        {
          "compilerOptions": {
            "jsx": "preserve",
            "module": "esnext",
            "moduleResolution": "bundler",
            "outDir": "out-tsc/storybook",
          },
          "exclude": [
            "src/**/*.spec.ts",
            "src/**/*.test.ts",
            "src/**/*.spec.js",
            "src/**/*.test.js",
            "src/**/*.spec.tsx",
            "src/**/*.test.tsx",
            "src/**/*.spec.jsx",
            "src/**/*.test.js",
          ],
          "extends": "../tsconfig.base.json",
          "files": [
            "../node_modules/@nx/react/typings/styled-jsx.d.ts",
            "../node_modules/@nx/react/typings/cssmodule.d.ts",
            "../node_modules/@nx/react/typings/image.d.ts",
          ],
          "include": [
            "src/**/*.stories.ts",
            "src/**/*.stories.js",
            "src/**/*.stories.jsx",
            "src/**/*.stories.tsx",
            "src/**/*.stories.mdx",
            ".storybook/*.js",
            ".storybook/*.ts",
          ],
          "references": [
            {
              "path": "./tsconfig.lib.json",
            },
          ],
        }
      `);
      });
    });
  });
});
