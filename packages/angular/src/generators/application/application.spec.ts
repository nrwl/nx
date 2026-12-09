import type { MockInstance } from 'vitest';
import { getInstalledCypressMajorVersion } from '@nx/cypress/internal';
import * as devkit from '@nx/devkit';
import {
  NxJsonConfiguration,
  readJson,
  readNxJson,
  readProjectConfiguration,
  TargetConfiguration,
  Tree,
  updateJson,
  updateNxJson,
} from '@nx/devkit';
import { withPnpm } from '@nx/devkit/internal-testing-utils';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { backwardCompatibleVersions } from '../../utils/backward-compatible-versions';
import { E2eTestRunner, UnitTestRunner } from '../../utils/test-runners';
import { angularDevkitVersion, angularVersion } from '../../utils/versions';
import { generateTestApplication } from '../utils/testing';
import type { Schema } from './schema';

// need to mock cypress otherwise it'll use installed version in this repo's package.json
vi.mock('@nx/cypress/internal', async () => ({
  ...(await vi.importActual<any>('@nx/cypress/internal')),
  getInstalledCypressMajorVersion: vi.fn(),
}));

function readTargets(tree: Tree, projectName: string) {
  const { targets } = readProjectConfiguration(tree, projectName);
  if (!targets) {
    throw new Error(`Project "${projectName}" has no targets.`);
  }
  return targets;
}

function readConfigurations(target: TargetConfiguration) {
  if (!target.configurations) {
    throw new Error('Target has no configurations.');
  }
  return target.configurations;
}

function readGenerators(tree: Tree) {
  const { generators } = readJson<NxJsonConfiguration>(tree, 'nx.json');
  if (!generators) {
    throw new Error('nx.json has no generators.');
  }
  return generators;
}

type TsConfigJson = {
  compilerOptions: { outDir?: string };
  exclude?: string[];
};

type TsConfigReference = { path: string };

type JsonValueCheck = {
  path: string;
  lookupFn: (json: TsConfigJson) => unknown;
  expectedValue: unknown;
};

describe('app', () => {
  let appTree: Tree;
  let envBackup: string | undefined;
  const mockedInstalledCypressVersion = vi.mocked(
    getInstalledCypressMajorVersion
  );

  beforeEach(() => {
    envBackup = process.env.ESLINT_USE_FLAT_CONFIG;
    delete process.env.ESLINT_USE_FLAT_CONFIG;
    mockedInstalledCypressVersion.mockReturnValue(null);
    appTree = createTreeWithEmptyWorkspace();
  });

  afterEach(() => {
    if (envBackup === undefined) {
      delete process.env.ESLINT_USE_FLAT_CONFIG;
    } else {
      process.env.ESLINT_USE_FLAT_CONFIG = envBackup;
    }
  });

  it('should record the build script decisions the angular build tooling pulls in', async () => {
    await withPnpm(appTree, '11.2.2', () =>
      generateApp(appTree, 'my-app', {
        e2eTestRunner: E2eTestRunner.None,
        unitTestRunner: UnitTestRunner.None,
      })
    );

    const pnpmWorkspace = appTree.read('pnpm-workspace.yaml', 'utf-8');
    expect(pnpmWorkspace).toMatch(/['"]?esbuild['"]?: false/);
    expect(pnpmWorkspace).toMatch(/['"]?lmdb['"]?: false/);
    expect(pnpmWorkspace).toMatch(/['"]?msgpackr-extract['"]?: false/);
    expect(pnpmWorkspace).toMatch(/['"]@parcel\/watcher['"]: false/);
  });

  it('should record the build script decision for less when styling with it', async () => {
    await withPnpm(appTree, '11.2.2', () =>
      generateApp(appTree, 'my-app', {
        style: 'less',
        e2eTestRunner: E2eTestRunner.None,
        unitTestRunner: UnitTestRunner.None,
      })
    );

    expect(appTree.read('pnpm-workspace.yaml', 'utf-8')).toMatch(
      /['"]?less['"]?: false/
    );
  });

  it('should add angular dependencies', async () => {
    // ACT
    await generateApp(appTree);

    // ASSERT
    const { dependencies, devDependencies } = readJson(appTree, 'package.json');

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
    expect(devDependencies['@angular/build']).toBe(angularDevkitVersion);
    // applications are zoneless by default
    expect(dependencies['zone.js']).toBeUndefined();
  });

  it('should add both packages for builders when using rspack bundler', async () => {
    await generateApp(appTree, 'my-app', { bundler: 'rspack' });

    const { devDependencies } = readJson(appTree, 'package.json');
    expect(devDependencies['@angular/build']).toBe(angularDevkitVersion);
    expect(devDependencies['@angular-devkit/build-angular']).toBe(
      angularDevkitVersion
    );
  });

  it('should not generate a tsconfig.editor.json', async () => {
    await generateApp(appTree);

    expect(appTree.exists('my-app/tsconfig.editor.json')).toBe(false);
  });

  it('should not touch the package.json when run with `--skipPackageJson`', async () => {
    let initialPackageJson;
    updateJson(appTree, 'package.json', (json) => {
      json.dependencies = {};
      json.devDependencies = {};
      initialPackageJson = json;

      return json;
    });

    await generateApp(appTree, 'my-app', { skipPackageJson: true });

    const packageJson = readJson(appTree, 'package.json');
    expect(packageJson).toEqual(initialPackageJson);
  });

  it('should set emitDecoratorMetadata to false when it is true in the root tsconfig', async () => {
    updateJson(appTree, 'tsconfig.base.json', (json) => ({
      ...json,
      compilerOptions: {
        ...json.compilerOptions,
        emitDecoratorMetadata: true,
        experimentalDecorators: true,
      },
    }));

    await generateApp(appTree, 'my-app', { skipFormat: true });

    const appTsConfig = readJson(appTree, 'my-app/tsconfig.json');
    expect(appTsConfig.compilerOptions.emitDecoratorMetadata).toBe(false);
  });

  it('should not set emitDecoratorMetadata when it is not true in the root tsconfig', async () => {
    await generateApp(appTree, 'my-app', { skipFormat: true });

    const appTsConfig = readJson(appTree, 'my-app/tsconfig.json');
    expect(appTsConfig.compilerOptions.emitDecoratorMetadata).toBeUndefined();
  });

  describe('not nested', () => {
    it('should create project configs', async () => {
      // ACT
      await generateApp(appTree);

      expect(readProjectConfiguration(appTree, 'my-app')).toMatchSnapshot();
      expect(readProjectConfiguration(appTree, 'my-app-e2e')).toMatchSnapshot();
    });

    it('should not produce tests when UnitTestRunner = none', async () => {
      // ACT
      await generateApp(appTree, 'my-app', {
        unitTestRunner: UnitTestRunner.None,
      });
      expect(readTargets(appTree, 'my-app').test).toBeFalsy();
      expect(appTree.exists('my-app/src/app/app.spec.ts')).toBeFalsy();
    });

    it('should remove the e2e target on the application', async () => {
      // ACT
      await generateApp(appTree);

      // ASSERT
      expect(readTargets(appTree, 'my-app').e2e).not.toBeDefined();
    });

    it('should update tags + implicit dependencies', async () => {
      // ACT
      await generateApp(appTree, 'my-app', { tags: 'one,two,my-app' });

      // ASSERT
      const projects = devkit.getProjects(appTree);
      expect(projects).toEqual(
        new Map(
          Object.entries({
            'my-app': expect.objectContaining({
              tags: ['one', 'two', 'my-app'],
            }),
            'my-app-e2e': expect.objectContaining({
              implicitDependencies: ['my-app'],
              tags: [],
            }),
          })
        )
      );
    });

    it('should generate files', async () => {
      await generateApp(appTree);

      expect(appTree.exists('my-app/jest.config.cts')).toBeTruthy();
      expect(appTree.exists('my-app/src/main.ts')).toBeTruthy();
      expect(appTree.exists('my-app/src/app/app-module.ts')).toBeTruthy();
      expect(appTree.exists('my-app/src/app/app.ts')).toBeTruthy();
      expect(appTree.read('my-app/src/app/app-module.ts', 'utf-8')).toContain(
        'class AppModule'
      );

      expect(readJson(appTree, 'my-app/tsconfig.json')).toMatchSnapshot(
        'tsconfig.json'
      );

      const tsconfigApp = readJson(appTree, 'my-app/tsconfig.app.json');
      expect(tsconfigApp).toMatchSnapshot('tsconfig.app.json');

      expect(appTree.exists('my-app/eslint.config.mjs')).toBeTruthy();

      expect(appTree.exists('my-app-e2e/cypress.config.ts')).toBeTruthy();
      const tsconfigE2E = readJson(appTree, 'my-app-e2e/tsconfig.json');
      expect(tsconfigE2E).toMatchSnapshot('e2e tsconfig.json');
    });

    it('should generate the module file respecting the "typeSeparator" generator default', async () => {
      const nxJson = readJson<NxJsonConfiguration>(appTree, 'nx.json');
      nxJson.generators = {
        '@nx/angular:module': {
          typeSeparator: '.',
        },
      };
      updateNxJson(appTree, nxJson);

      await generateApp(appTree);

      expect(appTree.exists('my-app/src/app/app.module.ts')).toBeTruthy();
      expect(appTree.read('my-app/src/main.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { platformBrowser } from '@angular/platform-browser';
        import { AppModule } from './app/app.module';

        platformBrowser()
          .bootstrapModule(AppModule)
          .catch((err) => console.error(err));
        "
      `);
    });

    it('should setup playwright', async () => {
      await generateApp(appTree, 'playwright-app', {
        e2eTestRunner: E2eTestRunner.Playwright,
      });

      expect(
        appTree.exists('playwright-app-e2e/playwright.config.mts')
      ).toBeTruthy();
      expect(
        appTree.exists('playwright-app-e2e/src/example.spec.ts')
      ).toBeTruthy();
      const config = appTree.read(
        'playwright-app-e2e/playwright.config.mts',
        'utf-8'
      );
      expect(config).toContain(
        `command: isCI ? 'npx nx run playwright-app:serve-static' : 'npx nx run playwright-app:serve'`
      );
      expect(config).toContain(`url: getReadyUrl('http://localhost:4200')`);
    });

    it('should setup jest with serializers', async () => {
      await generateApp(appTree);

      const jestConfig = appTree.read('my-app/jest.config.cts', 'utf-8');
      expect(jestConfig).toContain(
        `'jest-preset-angular/build/serializers/no-ng-attributes'`
      );
      expect(jestConfig).toContain(
        `'jest-preset-angular/build/serializers/ng-snapshot'`
      );
      expect(jestConfig).toContain(
        `'jest-preset-angular/build/serializers/html-comment'`
      );
    });

    it('should support a root tsconfig.json instead of tsconfig.base.json', async () => {
      // ARRANGE
      appTree.rename('tsconfig.base.json', 'tsconfig.json');

      // ACT
      await generateApp(appTree, 'app');

      // ASSERT
      const appTsConfig = readJson(appTree, 'app/tsconfig.json');
      expect(appTsConfig.extends).toBe('../tsconfig.json');
    });

    it('should not overwrite default project if already set', async () => {
      // ARRANGE
      const nxJson = readJson<NxJsonConfiguration>(appTree, 'nx.json');
      nxJson.defaultProject = 'some-awesome-project';
      devkit.updateNxJson(appTree, nxJson);

      // ACT
      await generateApp(appTree);

      // ASSERT
      const { defaultProject } = readJson<NxJsonConfiguration>(
        appTree,
        'nx.json'
      );
      expect(defaultProject).toBe('some-awesome-project');
    });

    it('should use node10 moduleResolution in e2e tsconfig on TypeScript < 6', async () => {
      updateJson(appTree, 'package.json', (json) => ({
        ...json,
        devDependencies: { ...json.devDependencies, typescript: '~5.9.2' },
      }));
      await generateApp(appTree);

      const tsconfigE2E = readJson(appTree, 'my-app-e2e/tsconfig.json');
      expect(tsconfigE2E.compilerOptions.moduleResolution).toEqual('node10');
    });
  });

  describe('nested', () => {
    it('should create project configs', async () => {
      await generateApp(appTree, 'my-dir/my-app');
      expect(readProjectConfiguration(appTree, 'my-app')).toMatchSnapshot();
      expect(readProjectConfiguration(appTree, 'my-app-e2e')).toMatchSnapshot();
    });

    it('should update tags + implicit dependencies', async () => {
      await generateApp(appTree, 'my-dir/my-app', {
        tags: 'one,two,my-app',
      });
      const projects = devkit.getProjects(appTree);
      expect(projects).toEqual(
        new Map(
          Object.entries({
            'my-app': expect.objectContaining({
              tags: ['one', 'two', 'my-app'],
            }),
            'my-app-e2e': expect.objectContaining({
              implicitDependencies: ['my-app'],
              tags: [],
            }),
          })
        )
      );
    });

    it('should generate files', async () => {
      const hasJsonValue = ({
        path,
        expectedValue,
        lookupFn,
      }: JsonValueCheck) => {
        const content = readJson<TsConfigJson>(appTree, path);

        expect(lookupFn(content)).toEqual(expectedValue);
      };
      await generateApp(appTree, 'my-dir/my-app');

      const appModulePath = 'my-dir/my-app/src/app/app-module.ts';
      expect(appTree.read(appModulePath, 'utf-8')).toContain('class AppModule');

      // Make sure these exist
      [
        `my-dir/my-app/jest.config.cts`,
        'my-dir/my-app/src/main.ts',
        'my-dir/my-app/src/app/app-module.ts',
        'my-dir/my-app/src/app/app.ts',
        'my-dir/my-app/eslint.config.mjs',
        'my-dir/my-app-e2e/cypress.config.ts',
      ].forEach((path) => {
        expect(appTree.exists(path)).toBeTruthy();
      });

      // Make sure these have properties
      (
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
              'jest.config.ts',
              'jest.config.cts',
              'src/test-setup.ts',
            ],
          },
        ] satisfies JsonValueCheck[]
      ).forEach(hasJsonValue);
    });

    it('should extend from tsconfig.base.json', async () => {
      // ACT
      await generateApp(appTree, 'my-dir/app');

      // ASSERT
      const appTsConfig = readJson(appTree, 'my-dir/app/tsconfig.json');
      expect(appTsConfig.extends).toBe('../../tsconfig.base.json');
    });

    it('should support a root tsconfig.json instead of tsconfig.base.json', async () => {
      // ARRANGE
      appTree.rename('tsconfig.base.json', 'tsconfig.json');

      // ACT
      await generateApp(appTree, 'my-dir/app');

      // ASSERT
      const appTsConfig = readJson(appTree, 'my-dir/app/tsconfig.json');
      expect(appTsConfig.extends).toBe('../../tsconfig.json');
    });
  });

  describe('at the root', () => {
    beforeEach(() => {
      appTree = createTreeWithEmptyWorkspace();
      updateJson(appTree, 'nx.json', (json) => ({
        ...json,
        workspaceLayout: { appsDir: '' },
      }));
    });

    it('should accept numbers in the path', async () => {
      // ACT
      await generateApp(appTree, 'src/9-websites/my-app');

      // ASSERT

      expect(
        readProjectConfiguration(appTree, 'my-app').root
      ).toMatchSnapshot();
    });

    it('should generate files', async () => {
      const hasJsonValue = ({
        path,
        expectedValue,
        lookupFn,
      }: JsonValueCheck) => {
        const content = readJson<TsConfigJson>(appTree, path);

        expect(lookupFn(content)).toEqual(expectedValue);
      };
      await generateApp(appTree, 'my-dir/my-app');

      const appModulePath = 'my-dir/my-app/src/app/app-module.ts';
      expect(appTree.read(appModulePath, 'utf-8')).toContain('class AppModule');

      // Make sure these exist
      [
        'my-dir/my-app/jest.config.cts',
        'my-dir/my-app/src/main.ts',
        'my-dir/my-app/src/app/app-module.ts',
        'my-dir/my-app/src/app/app.ts',
        'my-dir/my-app/eslint.config.mjs',
        'my-dir/my-app-e2e/cypress.config.ts',
      ].forEach((path) => {
        expect(appTree.exists(path)).toBeTruthy();
      });

      // Make sure these have properties
      (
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
              'jest.config.ts',
              'jest.config.cts',
              'src/test-setup.ts',
            ],
          },
        ] satisfies JsonValueCheck[]
      ).forEach(hasJsonValue);
    });
  });

  describe('routing', () => {
    it('should include RouterModule', async () => {
      await generateApp(appTree, 'my-dir/my-app', {
        name: 'myApp',
      });
      expect(
        appTree.read('my-dir/my-app/src/app/app-module.ts', 'utf-8')
      ).toContain('RouterModule.forRoot');
      expect(
        appTree.read('my-dir/my-app/src/app/app.spec.ts', 'utf-8')
      ).toContain('imports: [RouterModule.forRoot([])]');
    });

    it('should not modify tests when --skip-tests is set', async () => {
      await generateApp(appTree, 'mydir/my-app', {
        name: 'myApp',
        skipTests: true,
      });
      expect(appTree.exists('my-dir/my-app/src/app/app.spec.ts')).toBeFalsy();
    });
  });

  describe('template generation mode', () => {
    it('should create Nx specific `app.html` template', async () => {
      await generateApp(appTree, 'my-dir/my-app');
      expect(appTree.read('my-dir/my-app/src/app/app.html', 'utf-8')).toContain(
        '<app-nx-welcome></app-nx-welcome>'
      );
    });

    it("should update `template`'s property of App component with Nx content", async () => {
      await generateApp(appTree, 'my-dir/my-app', {
        inlineTemplate: true,
      });
      expect(appTree.read('my-dir/my-app/src/app/app.ts', 'utf-8')).toContain(
        '<app-nx-welcome></app-nx-welcome>'
      );
    });

    it('should create Nx specific `nx-welcome.ts` file', async () => {
      await generateApp(appTree, 'my-dir/my-app');

      const nxWelcomeComponentText = appTree.read(
        'my-dir/my-app/src/app/nx-welcome.ts',
        'utf-8'
      );
      expect(nxWelcomeComponentText).not.toContain('standalone: true');
      expect(nxWelcomeComponentText).toContain('standalone: false');
      expect(nxWelcomeComponentText).toContain('Hello there');
    });

    it('should update the App component spec to target Nx content', async () => {
      await generateApp(appTree, 'my-dir/my-app', {
        inlineTemplate: true,
      });
      const testFileContent = appTree.read(
        'my-dir/my-app/src/app/app.spec.ts',
        'utf-8'
      );

      expect(testFileContent).toContain(`querySelector('h1')`);
      expect(testFileContent).toContain('Welcome my-app');
    });

    it('should respect the "type" configured in the component generator defaults', async () => {
      const nxJson = readJson<NxJsonConfiguration>(appTree, 'nx.json');
      nxJson.generators = {
        ...nxJson.generators,
        '@nx/angular:component': { type: 'component' },
      };
      updateNxJson(appTree, nxJson);

      await generateApp(appTree, 'myapp', { standalone: true });

      expect(appTree.exists('myapp/src/app/app.component.ts')).toBe(true);
      expect(
        appTree.read('myapp/src/app/app.component.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(appTree.exists('myapp/src/app/app.component.html')).toBe(true);
      expect(
        appTree.read('myapp/src/app/app.component.html', 'utf-8')
      ).toMatchSnapshot();
      expect(appTree.exists('myapp/src/app/app.component.css')).toBe(true);
      expect(appTree.exists('myapp/src/app/app.component.spec.ts')).toBe(true);
      expect(
        appTree.read('myapp/src/app/app.component.spec.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(appTree.exists('myapp/src/app/nx-welcome.component.ts')).toBe(
        true
      );
      expect(
        appTree.read('myapp/src/app/nx-welcome.component.ts', 'utf-8')
      ).toContain('export class NxWelcomeComponent {}');
      expect(appTree.read('myapp/src/main.ts', 'utf-8')).toMatchSnapshot();
    });
  });

  describe('--style scss', () => {
    it('should generate scss styles', async () => {
      await generateApp(appTree, 'my-app', { style: 'scss' });
      expect(appTree.exists('my-app/src/app/app.scss')).toEqual(true);
    });

    it('should generate nx-welcome component with CSS syntax for scss', async () => {
      await generateApp(appTree, 'my-app', { style: 'scss' });
      const nxWelcomeContent = appTree.read(
        'my-app/src/app/nx-welcome.ts',
        'utf-8'
      );
      const styleMatch = nxWelcomeContent?.match(/<style>([\s\S]*?)<\/style>/);
      expect(styleMatch).toBeTruthy();
      const styleContent = styleMatch?.[1];
      // CSS/SCSS syntax should contain { and }
      expect(styleContent).toContain('{');
      expect(styleContent).toContain('}');
    });
  });

  describe('--style sass', () => {
    it('should generate sass styles', async () => {
      await generateApp(appTree, 'my-app', { style: 'sass' });
      expect(appTree.exists('my-app/src/app/app.sass')).toEqual(true);
    });

    it('should generate nx-welcome component with SASS indented syntax', async () => {
      await generateApp(appTree, 'my-app', { style: 'sass' });
      const nxWelcomeContent = appTree.read(
        'my-app/src/app/nx-welcome.ts',
        'utf-8'
      );
      const styleMatch = nxWelcomeContent?.match(/<style>([\s\S]*?)<\/style>/);
      expect(styleMatch).toBeTruthy();
      const styleContent = styleMatch?.[1];
      // SASS indented syntax should not contain { or }
      expect(styleContent).not.toContain('{');
      expect(styleContent).not.toContain('}');
      // SASS indented syntax should not contain ; at end of property lines
      expect(styleContent).not.toMatch(/;\s*$/m);
      // Should contain valid SASS selectors
      expect(styleContent).toContain('html');
      expect(styleContent).toContain('body');
    });
  });

  describe('--style less', () => {
    it('should generate less styles', async () => {
      await generateApp(appTree, 'my-app', { style: 'less' });
      expect(appTree.exists('my-app/src/app/app.less')).toEqual(true);
    });
  });

  describe('format files', () => {
    let formatFilesSpy: MockInstance;

    beforeEach(() => {
      formatFilesSpy = vi.spyOn(devkit, 'formatFiles');
    });

    afterAll(() => {
      vi.restoreAllMocks();
    });

    it('should format files', async () => {
      await generateApp(appTree, 'my-app', { skipFormat: false });

      expect(formatFilesSpy).toHaveBeenCalled();
      expect(
        appTree.read('my-app/src/app/app-module.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(appTree.read('my-app/src/app/app.ts', 'utf-8')).toMatchSnapshot();
      expect(
        appTree.read('my-app/src/app/app.spec.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(
        appTree.read('my-app/src/app/app.routes.ts', 'utf-8')
      ).toMatchSnapshot();
    });
  });

  describe('--linter', () => {
    // `linter` has neither a schema default nor an in-code default, so leaving
    // it unset follows the workspace instead of hardcoding ESLint.
    describe('workspace detection', () => {
      const installOxlint = () =>
        updateJson(appTree, 'package.json', (json) => {
          json.devDependencies = {
            ...json.devDependencies,
            oxlint: '^1.70.0',
          };
          return json;
        });

      // The key must be ABSENT, not `undefined`. `normalizeOptions` spreads the
      // caller's options over its defaults, so a present-but-undefined `linter`
      // bypasses the very default under test.
      const generateAppWithoutLinter = () =>
        generateTestApplication(appTree, {
          directory: 'my-app',
          skipFormat: true,
          e2eTestRunner: E2eTestRunner.Cypress,
          unitTestRunner: UnitTestRunner.Jest,
          standalone: false,
        } as Schema);

      it('should set up oxlint when the workspace already uses it', async () => {
        installOxlint();

        await generateAppWithoutLinter();

        expect(appTree.exists('my-app/.oxlintrc.json')).toBe(true);
        // The lint files land either way, because `addLintingToProject`
        // resolves the linter again on its own. The value this generator
        // records in nx.json is what its own resolution controls.
        expect(
          readJson(appTree, 'nx.json').generators['@nx/angular:application']
            .linter
        ).toBe('oxlint');
      });

      it('should set up eslint when the workspace already uses it', async () => {
        updateJson(appTree, 'package.json', (json) => {
          json.devDependencies = { ...json.devDependencies, eslint: '^9.0.0' };
          return json;
        });

        await generateAppWithoutLinter();

        expect(appTree.exists('my-app/.oxlintrc.json')).toBe(false);
        expect(
          readJson(appTree, 'package.json').devDependencies['@nx/eslint']
        ).toBeDefined();
      });

      // `detectLinters` comes back empty for a workspace with no linter, so an
      // opt-out is preserved rather than having ESLint inferred for it.
      it('should set up no linter when the workspace has none', async () => {
        await generateAppWithoutLinter();

        expect(appTree.exists('my-app/.oxlintrc.json')).toBe(false);
        const { devDependencies = {} } = readJson(appTree, 'package.json');
        expect(devDependencies['@nx/eslint']).toBeUndefined();
      });
    });

    describe('eslint', () => {
      it('should rely on the inferred lint target for the application', async () => {
        await generateApp(appTree, 'my-app', { linter: 'eslint' });
        expect(readTargets(appTree, 'my-app').lint).toBeUndefined();
      });

      it('should add eslint plugin and no lint target to e2e project', async () => {
        await generateApp(appTree, 'my-app', { linter: 'eslint' });

        const nxJson = readNxJson(appTree);
        expect(nxJson?.plugins).toMatchInlineSnapshot(`
          [
            {
              "options": {
                "targetName": "lint",
              },
              "plugin": "@nx/eslint/plugin",
            },
            {
              "options": {
                "targetName": "test",
              },
              "plugin": "@nx/jest/plugin",
            },
            {
              "options": {
                "ciTargetName": "e2e-ci",
                "componentTestingTargetName": "component-test",
                "openTargetName": "open-cypress",
                "targetName": "e2e",
              },
              "plugin": "@nx/cypress/plugin",
            },
          ]
        `);
        expect(readTargets(appTree, 'my-app-e2e').lint).toBeUndefined();
      });

      it('should not add the cypress plugin when no e2e test runner', async () => {
        await generateApp(appTree, 'my-app', {
          linter: 'eslint',
          e2eTestRunner: E2eTestRunner.None,
        });

        const plugins = readNxJson(appTree)?.plugins?.map((p) =>
          typeof p === 'string' ? p : p.plugin
        );
        expect(plugins).toContain('@nx/eslint/plugin');
        expect(plugins).not.toContain('@nx/cypress/plugin');
      });

      it('should add valid eslint JSON configuration which extends from Nx presets', async () => {
        process.env.ESLINT_USE_FLAT_CONFIG = 'false';
        await generateApp(appTree, 'my-app', { linter: 'eslint' });

        const eslintConfig = readJson(appTree, 'my-app/.eslintrc.json');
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
                      "prefix": "app",
                      "style": "kebab-case",
                      "type": "element",
                    },
                  ],
                  "@angular-eslint/directive-selector": [
                    "error",
                    {
                      "prefix": "app",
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
        await generateApp(appTree, 'my-app', {
          linter: 'eslint',
          enableTypedLinting: true,
        });

        const eslintConfig = readJson(appTree, 'my-app/.eslintrc.json');
        expect(eslintConfig.overrides[0].parserOptions.project).toEqual([
          'my-app/tsconfig.*?.json',
        ]);
      });

      it('should enable typed linting via projectService (flat config)', async () => {
        appTree.write('eslint.config.cjs', '');

        await generateApp(appTree, 'my-app', {
          linter: 'eslint',
          enableTypedLinting: true,
        });

        const eslintConfig = appTree.read('my-app/eslint.config.cjs', 'utf-8');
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
                              prefix: "app",
                              style: "camelCase"
                          }
                      ],
                      "@angular-eslint/component-selector": [
                          "error",
                          {
                              type: "element",
                              prefix: "app",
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
    });

    describe('none', () => {
      it('should add no lint target', async () => {
        await generateApp(appTree, 'my-app', { linter: 'none' });
        expect(readTargets(appTree, 'my-app').lint).toBeUndefined();
      });
    });
  });

  describe('--unit-test-runner', () => {
    describe('default (jest)', () => {
      it('should generate jest.config.ts with serializers', async () => {
        await generateApp(appTree);

        const jestConfig = appTree.read('my-app/jest.config.cts', 'utf-8');

        expect(jestConfig).toContain(
          `'jest-preset-angular/build/serializers/no-ng-attributes'`
        );
        expect(jestConfig).toContain(
          `'jest-preset-angular/build/serializers/ng-snapshot'`
        );
        expect(jestConfig).toContain(
          `'jest-preset-angular/build/serializers/html-comment'`
        );
      });

      it('should add reference to tsconfig.spec.json to tsconfig.json', async () => {
        await generateApp(appTree);

        const { references } = readJson(appTree, 'my-app/tsconfig.json');
        expect(
          references.find((r: TsConfigReference) =>
            r.path.includes('tsconfig.spec.json')
          )
        ).toBeTruthy();
      });

      it('should not override tsconfig.spec.json with legacy commonjs/node10 module settings', async () => {
        await generateApp(appTree);

        const { compilerOptions: appCompilerOptions } = readJson(
          appTree,
          'my-app/tsconfig.json'
        );
        expect(appCompilerOptions.module).toEqual('preserve');
        expect(appCompilerOptions.moduleResolution).toEqual('bundler');

        // tsconfig.spec.json extends tsconfig.json, so it should not repeat
        // matching values, and it should never fall back to the legacy
        // commonjs/node10 pair (https://github.com/nrwl/nx/issues/34653)
        const { compilerOptions: specCompilerOptions } = readJson(
          appTree,
          'my-app/tsconfig.spec.json'
        );
        expect(specCompilerOptions.module).toBeUndefined();
        expect(specCompilerOptions.moduleResolution).toBeUndefined();
      });

      it('should exclude src/test-setup.ts in tsconfig.app.json', async () => {
        await generateApp(appTree, 'my-app', {
          unitTestRunner: UnitTestRunner.Jest,
        });

        const tsConfig = readJson(appTree, 'my-app/tsconfig.app.json');
        expect(tsConfig.exclude).toContain('src/test-setup.ts');
      });
    });

    describe('vitest-angular', () => {
      it('should setup test target with @angular/build:unit-test and configure target defaults', async () => {
        await generateApp(appTree, 'my-app', {
          unitTestRunner: UnitTestRunner.VitestAngular,
        });

        const project = readProjectConfiguration(appTree, 'my-app');
        expect(project.targets?.test).toStrictEqual({
          executor: '@angular/build:unit-test',
          options: {
            watch: false,
          },
        });
        const nxJson = readNxJson(appTree);
        expect(
          nxJson?.targetDefaults?.['@angular/build:unit-test']
        ).toStrictEqual({
          cache: true,
          inputs: ['default', '^default'],
        });
      });

      it('should install vitest, jsdom and @angular/build packages', async () => {
        await generateApp(appTree, 'my-app', {
          unitTestRunner: UnitTestRunner.VitestAngular,
        });

        const { devDependencies } = readJson(appTree, 'package.json');
        expect(devDependencies['vitest']).toBeDefined();
        expect(devDependencies['jsdom']).toBeDefined();
        expect(devDependencies['@angular/build']).toBeDefined();
        // should not install packages related to the older setup with @analogjs
        expect(
          devDependencies['@analogjs/vite-plugin-angular']
        ).toBeUndefined();
        expect(devDependencies['@analogjs/vitest-angular']).toBeUndefined();
      });

      it('should configure typescript correctly', async () => {
        await generateApp(appTree, 'my-app', {
          unitTestRunner: UnitTestRunner.VitestAngular,
        });

        const tsconfigSpec = appTree.read('my-app/tsconfig.spec.json', 'utf-8');
        expect(tsconfigSpec).toMatchInlineSnapshot(`
          "{
            "extends": "./tsconfig.json",
            "compilerOptions": {
              "outDir": "../dist/out-tsc",
              "types": [
                "vitest/globals"
              ]
            },
            "include": [
              "src/**/*.ts",
              "src/**/*.d.ts"
            ]
          }
          "
        `);
        const { references } = readJson(appTree, 'my-app/tsconfig.json');
        expect(references).toContainEqual({
          path: './tsconfig.spec.json',
        });
      });
    });

    describe('none', () => {
      it('should not generate test configuration', async () => {
        await generateApp(appTree, 'my-app', {
          unitTestRunner: UnitTestRunner.None,
        });
        expect(appTree.exists('my-app/src/test-setup.ts')).toBeFalsy();
        expect(appTree.exists('my-app/src/test.ts')).toBeFalsy();
        expect(appTree.exists('my-app/tsconfig.spec.json')).toBeFalsy();
        expect(appTree.exists('my-app/jest.config.ts')).toBeFalsy();
        expect(appTree.exists('my-app/karma.config.js')).toBeFalsy();
        expect(appTree.exists('my-app/src/app/app.spec.ts')).toBeFalsy();
        expect(readTargets(appTree, 'my-app').test).toBeUndefined();
        // check tsconfig.spec.json is not referenced
        const { references } = readJson(appTree, 'my-app/tsconfig.json');
        expect(
          references.every(
            (r: TsConfigReference) => !r.path.includes('tsconfig.spec.json')
          )
        ).toBe(true);
      });
    });
  });

  describe('--e2e-test-runner', () => {
    describe('none', () => {
      it('should not generate test configuration', async () => {
        await generateApp(appTree, 'my-app', {
          e2eTestRunner: E2eTestRunner.None,
        });
        expect(appTree.exists('my-app-e2e')).toBeFalsy();
      });
    });
  });

  describe('--backend-project', () => {
    describe('with a backend project', () => {
      it('should add a proxy.conf.json to app', async () => {
        await generateApp(appTree, 'customer-ui', {
          backendProject: 'customer-api',
        });

        const proxyConfContent = JSON.stringify(
          {
            '/customer-api': {
              target: 'http://localhost:3333',
              secure: false,
            },
          },
          null,
          2
        );

        expect(appTree.exists('customer-ui/proxy.conf.json')).toBeTruthy();
        expect(appTree.read('customer-ui/proxy.conf.json', 'utf-8')).toContain(
          proxyConfContent
        );
      });
    });

    describe('with no backend project', () => {
      it('should not generate a proxy.conf.json', async () => {
        await generateApp(appTree, 'customer-ui');

        expect(appTree.exists('customer-ui/proxy.conf.json')).toBeFalsy();
      });
    });
  });

  describe('--strict', () => {
    it('should enable strict type checking', async () => {
      await generateApp(appTree, 'my-app', { strict: true });

      const appTsConfig = readJson(appTree, 'my-app/tsconfig.json');
      expect(appTsConfig).toMatchSnapshot('app tsconfig.json');
      const e2eTsConfig = readJson(appTree, 'my-app-e2e/tsconfig.json');
      expect(e2eTsConfig).toMatchSnapshot('e2e tsconfig.json');

      // should not update workspace configuration since --strict=true is the default
      expect(
        readGenerators(appTree)['@nx/angular:application'].strict
      ).not.toBeDefined();
    });

    it('should set defaults when --strict=false', async () => {
      await generateApp(appTree, 'my-app', { strict: false });

      // check to see if the workspace configuration has been updated to turn off
      // strict mode by default in future applications
      const nxJson = readJson<NxJsonConfiguration>(appTree, 'nx.json');
      expect(nxJson.generators?.['@nx/angular:application'].strict).toBe(false);
    });
  });

  describe('--standalone', () => {
    it('should generate a standalone app correctly with routing', async () => {
      // ACT
      await generateApp(appTree, 'standalone', {
        standalone: true,
      });

      // ASSERT
      expect(appTree.read('standalone/src/main.ts', 'utf-8')).toMatchSnapshot();
      expect(
        appTree.read('standalone/src/app/app.config.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(
        appTree.read('standalone/src/app/app.routes.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(
        appTree.read('standalone/src/app/app.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(
        appTree.read('standalone/src/app/app.spec.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(appTree.exists('standalone/src/app/app-module.ts')).toBeFalsy();
      const nxWelcomeComponentText = appTree.read(
        'standalone/src/app/nx-welcome.ts',
        'utf-8'
      );
      expect(nxWelcomeComponentText).not.toContain('standalone: true');
      expect(nxWelcomeComponentText).not.toContain('standalone: false');
    });

    it('should generate a standalone app correctly without routing', async () => {
      // ACT
      await generateApp(appTree, 'standalone', {
        standalone: true,
        routing: false,
      });

      // ASSERT
      expect(appTree.read('standalone/src/main.ts', 'utf-8')).toMatchSnapshot();
      expect(
        appTree.read('standalone/src/app/app.config.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(
        appTree.read('standalone/src/app/app.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(
        appTree.read('standalone/src/app/app.spec.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(appTree.exists('standalone/src/app/app-module.ts')).toBeFalsy();
      const nxWelcomeComponentText = appTree.read(
        'standalone/src/app/nx-welcome.ts',
        'utf-8'
      );
      expect(nxWelcomeComponentText).not.toContain('standalone: true');
      expect(nxWelcomeComponentText).not.toContain('standalone: false');
    });
  });

  it('should generate correct main.ts', async () => {
    // ACT
    await generateApp(appTree, 'myapp');

    // ASSERT
    expect(appTree.read('myapp/src/main.ts', 'utf-8')).toMatchInlineSnapshot(`
      "import { platformBrowser } from '@angular/platform-browser';
      import { AppModule } from './app/app-module';

      platformBrowser()
        .bootstrapModule(AppModule)
        .catch((err) => console.error(err));
      "
    `);
  });

  describe('--directory="." (--root-project)', () => {
    it('should create files at the root', async () => {
      await generateApp(appTree, '.', {
        name: 'my-app',
      });

      expect(appTree.exists('src/main.ts')).toBe(true);
      expect(appTree.exists('src/app/app-module.ts')).toBe(true);
      expect(appTree.exists('src/app/app.ts')).toBe(true);
      expect(appTree.exists('e2e/cypress.config.ts')).toBe(true);
      expect(readJson(appTree, 'tsconfig.json').extends).toBeUndefined();
      const project = readProjectConfiguration(appTree, 'my-app');
      expect(project.targets?.build.options['outputPath']).toBe('dist/my-app');
    });

    it('should generate playwright with root project', async () => {
      await generateApp(appTree, '.', {
        e2eTestRunner: E2eTestRunner.Playwright,
        name: 'root-app',
      });
      expect(appTree.exists('e2e/playwright.config.mts')).toBeTruthy();
      expect(appTree.exists('e2e/src/example.spec.ts')).toBeTruthy();
    });

    it('should keep skipLibCheck in tsconfig.json when there is no tsconfig.base.json', async () => {
      appTree.delete('tsconfig.base.json');

      await generateApp(appTree, '.', {
        name: 'my-app',
      });

      const tsconfig = readJson(appTree, 'tsconfig.json');
      expect(tsconfig.compilerOptions.skipLibCheck).toBe(true);
    });
  });

  describe('--minimal', () => {
    it('should skip "nx-welcome.ts" file and references for non-standalone apps without routing', async () => {
      await generateApp(appTree, 'plain', { minimal: true, routing: false });

      expect(appTree.exists('plain/src/app/nx-welcome.ts')).toBeFalsy();
      expect(
        appTree.read('plain/src/app/app-module.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(appTree.read('plain/src/app/app.ts', 'utf-8')).toMatchSnapshot();
      expect(
        appTree.read('plain/src/app/app.spec.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(appTree.read('plain/src/app/app.html', 'utf-8')).toMatchSnapshot();
    });

    it('should skip "nx-welcome.ts" file and references for non-standalone apps with routing', async () => {
      await generateApp(appTree, 'plain', { minimal: true });

      expect(appTree.exists('plain/src/app/nx-welcome.ts')).toBeFalsy();
      expect(
        appTree.read('plain/src/app/app-module.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(appTree.read('plain/src/app/app.ts', 'utf-8')).toMatchSnapshot();
      expect(
        appTree.read('plain/src/app/app.spec.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(appTree.read('plain/src/app/app.html', 'utf-8')).toMatchSnapshot();
    });

    it('should skip "nx-welcome.ts" file and references for standalone apps without routing', async () => {
      await generateApp(appTree, 'plain', {
        minimal: true,
        standalone: true,
        routing: false,
      });

      expect(appTree.exists('plain/src/app/nx-welcome.ts')).toBeFalsy();
      expect(appTree.read('plain/src/app/app.ts', 'utf-8')).toMatchSnapshot();
      expect(
        appTree.read('plain/src/app/app.spec.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(appTree.read('plain/src/app/app.html', 'utf-8')).toMatchSnapshot();
    });

    it('should skip "nx-welcome.ts" file and references for standalone apps with routing', async () => {
      await generateApp(appTree, 'plain', {
        minimal: true,
        standalone: true,
      });

      expect(appTree.exists('plain/src/app/nx-welcome.ts')).toBeFalsy();
      expect(appTree.read('plain/src/app/app.ts', 'utf-8')).toMatchSnapshot();
      expect(
        appTree.read('plain/src/app/app.spec.ts', 'utf-8')
      ).toMatchSnapshot();
      expect(appTree.read('plain/src/app/app.html', 'utf-8')).toMatchSnapshot();
    });

    it('should generate a correct build target for --bundler=esbuild', async () => {
      await generateApp(appTree, 'ngesbuild', {
        bundler: 'esbuild',
      });

      const project = readProjectConfiguration(appTree, 'ngesbuild');
      expect(project.targets?.build.executor).toEqual(
        '@angular/build:application'
      );
      const { development } = readConfigurations(
        readTargets(appTree, 'ngesbuild').build
      );
      expect(development.buildOptimizer).toBeUndefined();
      expect(development.namedChunks).toBeUndefined();
      expect(development.vendorChunks).toBeUndefined();
      expect(project.targets?.build.configurations?.production.budgets)
        .toMatchInlineSnapshot(`
        [
          {
            "maximumError": "1mb",
            "maximumWarning": "500kb",
            "type": "initial",
          },
          {
            "maximumError": "8kb",
            "maximumWarning": "4kb",
            "type": "anyComponentStyle",
          },
        ]
      `);
    });

    it('should generate a correct build target for --bundler=webpack', async () => {
      await generateApp(appTree, 'app1', {
        bundler: 'webpack',
      });

      const project = readProjectConfiguration(appTree, 'app1');
      expect(project.targets?.build.executor).toEqual(
        '@angular-devkit/build-angular:browser'
      );
      expect(
        project.targets?.build.configurations?.development.buildOptimizer
      ).toBe(false);
      expect(
        project.targets?.build.configurations?.development.namedChunks
      ).toBe(true);
      expect(
        project.targets?.build.configurations?.development.vendorChunk
      ).toBe(true);
      expect(project.targets?.build.configurations?.production.budgets)
        .toMatchInlineSnapshot(`
        [
          {
            "maximumError": "1mb",
            "maximumWarning": "500kb",
            "type": "initial",
          },
          {
            "maximumError": "8kb",
            "maximumWarning": "4kb",
            "type": "anyComponentStyle",
          },
        ]
      `);
    });

    it('should generate a correct setup when --bundler=rspack including a correct config file and no build target', async () => {
      await generateApp(appTree, 'app1', {
        bundler: 'rspack',
      });

      expect(readTargets(appTree, 'app1').build).not.toBeDefined();
      expect(appTree.exists('app1/rspack.config.ts')).toBeTruthy();
      expect(appTree.read('app1/rspack.config.ts', 'utf-8')).toMatchSnapshot();
    });

    it('should generate a correct setup when --bundler=rspack and ssr', async () => {
      await generateApp(appTree, 'app2', {
        bundler: 'rspack',
        ssr: true,
      });

      expect(appTree.exists('app2/rspack.config.ts')).toBeTruthy();
      expect(appTree.read('app2/rspack.config.ts', 'utf-8')).toMatchSnapshot();
      expect(appTree.read('app2/src/server.ts', 'utf-8')).toMatchSnapshot();
    });

    it('should not leave the server builder tsconfig setup behind when --bundler=rspack and ssr', async () => {
      await generateApp(appTree, 'app1', {
        bundler: 'rspack',
        ssr: true,
        standalone: true,
      });

      expect(appTree.exists('app1/tsconfig.server.json')).toBe(false);
      expect(
        readJson(appTree, 'app1/tsconfig.json').references
      ).not.toContainEqual({ path: './tsconfig.server.json' });
      const tsConfigApp = readJson(appTree, 'app1/tsconfig.app.json');
      expect(tsConfigApp.exclude).not.toContain('src/main.server.ts');
      expect(tsConfigApp.exclude).not.toContain('src/server.ts');
      expect(tsConfigApp.exclude).not.toContain('src/app/app.config.server.ts');
      expect(tsConfigApp.compilerOptions.types).toContain('node');
    });

    it('should not add the server builder dependencies when --bundler=rspack and ssr', async () => {
      await generateApp(appTree, 'app1', { bundler: 'rspack', ssr: true });

      const { devDependencies } = readJson(appTree, 'package.json');
      expect(devDependencies['browser-sync']).toBeUndefined();
      expect(devDependencies['@nx/webpack']).toBeUndefined();
    });

    it('should not add a serve-ssr target when --bundler=rspack and ssr', async () => {
      // A matching default makes the conversion keep the target, so only the ssr setup can leave it out
      const nxJson = readJson<NxJsonConfiguration>(appTree, 'nx.json');
      nxJson.targetDefaults = {
        ...nxJson.targetDefaults,
        'serve-ssr': { cache: false },
      };
      updateNxJson(appTree, nxJson);

      await generateApp(appTree, 'app1', { bundler: 'rspack', ssr: true });

      expect(readTargets(appTree, 'app1')['serve-ssr']).toBeUndefined();
    });

    it('should scaffold the application engine when --bundler=rspack and ssr', async () => {
      await generateApp(appTree, 'app1', {
        bundler: 'rspack',
        ssr: true,
        standalone: true,
      });

      const server = appTree.read('app1/src/server.ts', 'utf-8');
      expect(server).toContain('new AngularNodeAppEngine()');
      expect(server).not.toContain('CommonEngine');
      expect(appTree.exists('app1/src/app/app.routes.server.ts')).toBe(true);
      expect(
        appTree.read('app1/src/app/app.config.server.ts', 'utf-8')
      ).toContain('provideServerRendering(withRoutes(serverRoutes))');
    });

    it('should configure the allowed hosts when --bundler=rspack and ssr', async () => {
      await generateApp(appTree, 'app1', { bundler: 'rspack', ssr: true });

      expect(appTree.read('app1/rspack.config.ts', 'utf-8')).toContain(
        '"allowedHosts": []'
      );
    });

    it('should not configure the allowed hosts when "@angular/ssr" does not support them', async () => {
      updateJson(appTree, 'package.json', (json) => ({
        ...json,
        dependencies: { ...json.dependencies, '@angular/ssr': '21.1.4' },
      }));

      await generateApp(appTree, 'app1', { bundler: 'rspack', ssr: true });

      expect(appTree.read('app1/rspack.config.ts', 'utf-8')).not.toContain(
        'allowedHosts'
      );
    });

    it('should generate use crystal jest when --bundler=rspack', async () => {
      await generateApp(appTree, 'app1', {
        bundler: 'rspack',
        unitTestRunner: UnitTestRunner.Jest,
      });

      expect(readTargets(appTree, 'app1').test).not.toBeDefined();

      const nxJson = readNxJson(appTree);
      const jestPlugin = nxJson?.plugins?.find(
        (p) =>
          (typeof p === 'string' && p === '@nx/jest/plugin') ||
          (typeof p !== 'string' && p.plugin === '@nx/jest/plugin')
      );
      expect(jestPlugin).toBeDefined();
    });

    it('should use crystal vitest when --bundler=rspack and vitest-analog', async () => {
      await generateApp(appTree, 'app1', {
        bundler: 'rspack',
        unitTestRunner: UnitTestRunner.VitestAnalog,
      });

      expect(readTargets(appTree, 'app1').test).not.toBeDefined();

      const nxJson = readNxJson(appTree);
      const vitestPlugin = nxJson?.plugins?.find(
        (p) =>
          (typeof p === 'string' && p === '@nx/vitest') ||
          (typeof p !== 'string' && p.plugin === '@nx/vitest')
      );
      expect(vitestPlugin).toBeDefined();
    });

    it('should generate target options "browser" and "buildTarget"', async () => {
      await generateApp(appTree, 'my-app', { standalone: true });

      const project = readProjectConfiguration(appTree, 'my-app');
      expect(project.targets?.build.options.browser).toBeDefined();
      expect(
        project.targets?.serve.configurations?.development.buildTarget
      ).toBeDefined();
    });
  });

  describe('--ssr', () => {
    it('should generate with ssr set up', async () => {
      await generateApp(appTree, 'app1', { ssr: true });

      expect(appTree.exists('app1/src/main.server.ts')).toBe(true);
      expect(appTree.exists('app1/src/server.ts')).toBe(true);
    });
  });

  describe('angular compat support', () => {
    beforeEach(() => {
      appTree = createTreeWithEmptyWorkspace();
      updateJson(appTree, 'package.json', (json) => ({
        ...json,
        dependencies: {
          ...json.dependencies,
          '@angular/core': '~20.0.0',
        },
      }));
    });

    it('should add "extract-i18n" target for Angular v20 (removed in v21+)', async () => {
      updateJson(appTree, 'package.json', (json) => ({
        ...json,
        dependencies: {
          ...json.dependencies,
          '@angular/core': '~20.0.0',
        },
      }));

      await generateApp(appTree, 'my-app', { bundler: 'esbuild' });

      const project = readProjectConfiguration(appTree, 'my-app');
      expect(project.targets?.['extract-i18n']).toBeDefined();
      expect(project.targets?.['extract-i18n'].executor).toBe(
        '@angular/build:extract-i18n'
      );
    });

    it('should set "typeCheckHostBindings" to true when strict is enabled for Angular v20 only', async () => {
      updateJson(appTree, 'package.json', (json) => ({
        ...json,
        dependencies: {
          ...json.dependencies,
          '@angular/core': '~20.0.0',
        },
      }));

      await generateApp(appTree, 'my-app', { strict: true });

      const appTsConfig = readJson(appTree, 'my-app/tsconfig.json');
      expect(appTsConfig.angularCompilerOptions).toMatchInlineSnapshot(`
        {
          "enableI18nLegacyMessageIdFormat": false,
          "strictInjectionParameters": true,
          "strictInputAccessModifiers": true,
          "strictTemplates": true,
          "typeCheckHostBindings": true,
        }
      `);
    });

    it('should setup zone.js correctly by default for a standalone application in versions lower than v21', async () => {
      updateJson(appTree, 'package.json', (json) => ({
        ...json,
        dependencies: {
          ...json.dependencies,
          '@angular/core': '~20.3.0',
        },
      }));

      await generateApp(appTree, 'my-app', {
        standalone: true,
        skipFormat: true,
      });

      const project = readProjectConfiguration(appTree, 'my-app');
      expect(project.targets?.build.options.polyfills).toStrictEqual([
        'zone.js',
      ]);
      expect(appTree.read('my-app/src/app/app.config.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { ApplicationConfig, provideBrowserGlobalErrorListeners, provideZoneChangeDetection } from '@angular/core';
        import { provideRouter } from '@angular/router';
        import { appRoutes } from './app.routes';

        export const appConfig: ApplicationConfig = {
          providers: [
            provideBrowserGlobalErrorListeners(),
            provideZoneChangeDetection({ eventCoalescing: true }),
            provideRouter(appRoutes)
          ]
        };
        "
      `);
    });

    it('should setup zone.js correctly by default for a non-standalone application in versions lower than v21', async () => {
      updateJson(appTree, 'package.json', (json) => ({
        ...json,
        dependencies: {
          ...json.dependencies,
          '@angular/core': '~20.3.0',
        },
      }));

      await generateApp(appTree, 'my-app', { skipFormat: true });

      const project = readProjectConfiguration(appTree, 'my-app');
      expect(project.targets?.build.options.polyfills).toStrictEqual([
        'zone.js',
      ]);
      expect(appTree.read('my-app/src/main.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { platformBrowser } from '@angular/platform-browser';
        import { AppModule } from './app/app-module';

        platformBrowser()
          .bootstrapModule(AppModule, { ngZoneEventCoalescing: true })
          .catch((err) => console.error(err));
        "
      `);
    });

    it('should install vitest v3 when using vitest-analog with Angular v20', async () => {
      updateJson(appTree, 'package.json', (json) => ({
        ...json,
        dependencies: {
          ...json.dependencies,
          '@angular/core': '~20.3.0',
        },
      }));

      await generateApp(appTree, 'my-app', {
        unitTestRunner: UnitTestRunner.VitestAnalog,
      });

      const { devDependencies } = readJson(appTree, 'package.json');
      expect(devDependencies['vitest']).toBe(
        backwardCompatibleVersions[20].vitestVersion
      );
      expect(devDependencies['jsdom']).toBe(
        backwardCompatibleVersions[20].jsdomVersion
      );
    });

    describe('vitest-analog & angular < 21', () => {
      beforeEach(() => {
        updateJson(appTree, 'package.json', (json) => ({
          ...json,
          dependencies: {
            ...json.dependencies,
            '@angular/core': '~20.3.0',
          },
        }));
      });

      it('should generate vite.config.mts', async () => {
        await generateApp(appTree, 'my-app', {
          skipFormat: false,
          unitTestRunner: UnitTestRunner.VitestAnalog,
        });

        expect(
          appTree.read('my-app/vite.config.mts', 'utf-8')
        ).toMatchSnapshot();
      });

      it('should generate src/test-setup.ts', async () => {
        await generateApp(appTree, 'my-app', {
          unitTestRunner: UnitTestRunner.VitestAnalog,
        });

        expect(
          appTree.read('my-app/src/test-setup.ts', 'utf-8')
        ).toMatchSnapshot();
      });

      it('should exclude src/test-setup.ts in tsconfig.app.json', async () => {
        await generateApp(appTree, 'my-app', {
          unitTestRunner: UnitTestRunner.VitestAnalog,
        });

        const tsConfig = readJson(appTree, 'my-app/tsconfig.app.json');
        expect(tsConfig.exclude).toContain('src/test-setup.ts');
      });

      it('should add tsconfig.spec.json', async () => {
        await generateApp(appTree, 'my-app', {
          unitTestRunner: UnitTestRunner.VitestAnalog,
        });

        expect(
          appTree.read('my-app/tsconfig.spec.json', 'utf-8')
        ).toMatchSnapshot();
      });

      it('should add a reference to tsconfig.spec.json in tsconfig.json', async () => {
        await generateApp(appTree, 'my-app', {
          unitTestRunner: UnitTestRunner.VitestAnalog,
        });

        const { references } = readJson(appTree, 'my-app/tsconfig.json');
        expect(references).toContainEqual({
          path: './tsconfig.spec.json',
        });
      });

      it('should add @nx/vitest dependency', async () => {
        await generateApp(appTree, 'my-app', {
          unitTestRunner: UnitTestRunner.VitestAnalog,
        });

        const { devDependencies } = readJson(appTree, 'package.json');
        expect(devDependencies['@nx/vitest']).toBeDefined();
      });

      it('should add vitest-angular', async () => {
        await generateApp(appTree, 'my-app', {
          unitTestRunner: UnitTestRunner.VitestAnalog,
        });

        const { devDependencies } = readJson(appTree, 'package.json');
        expect(devDependencies['@analogjs/vite-plugin-angular']).toBeDefined();
        expect(devDependencies['@analogjs/vitest-angular']).toBeDefined();
      });

      it('should not override build configuration when using vitest-analog as a test runner', async () => {
        await generateApp(appTree, 'my-app', {
          unitTestRunner: UnitTestRunner.VitestAnalog,
        });
        const { targets } = readProjectConfiguration(appTree, 'my-app');
        expect(targets?.build.executor).toBe('@angular/build:application');
      });

      it('should not override serve configuration when using vitest-analog as a test runner', async () => {
        await generateApp(appTree, 'my-app', {
          unitTestRunner: UnitTestRunner.VitestAnalog,
        });
        const { targets } = readProjectConfiguration(appTree, 'my-app');
        expect(targets?.serve.executor).toBe('@angular/build:dev-server');
      });

      it('should use crystal vitest when --bundler=rspack', async () => {
        await generateApp(appTree, 'app1', {
          bundler: 'rspack',
          unitTestRunner: UnitTestRunner.VitestAnalog,
        });

        expect(readTargets(appTree, 'app1').test).not.toBeDefined();

        const nxJson = readNxJson(appTree);
        const vitestPlugin = nxJson?.plugins?.find(
          (p) =>
            (typeof p === 'string' && p === '@nx/vitest') ||
            (typeof p !== 'string' && p.plugin === '@nx/vitest')
        );
        expect(vitestPlugin).toBeDefined();
      });
    });
  });
});

async function generateApp(
  appTree: Tree,
  name: string = 'my-app',
  options: Partial<Schema> = {}
) {
  await generateTestApplication(appTree, {
    directory: name,
    skipFormat: true,
    e2eTestRunner: E2eTestRunner.Cypress,
    unitTestRunner: UnitTestRunner.Jest,
    linter: 'eslint',
    standalone: false,
    ...options,
  });
}
