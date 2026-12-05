import '@nx/devkit/internal-testing-utils/mock-project-graph';

import {
  joinPathFragments,
  NxJsonConfiguration,
  readJson,
  readProjectConfiguration,
  updateJson,
  Tree,
  updateProjectConfiguration,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import {
  angularDevkitVersion,
  angularVersion,
  expressVersion,
  nxVersion,
  typesExpressVersion,
  webpackMergeVersion,
} from '../../utils/versions';
import { generateTestApplication } from '../utils/testing';
import { setupSsr } from './setup-ssr';
import { PackageJson } from '@nx/devkit/internal';

function readProjectWithTargets(tree: Tree, projectName: string) {
  const project = readProjectConfiguration(tree, projectName);
  const { targets } = project;
  if (!targets) {
    throw new Error(`Project "${projectName}" has no targets.`);
  }
  return { ...project, targets };
}

function readTargetDefaults(tree: Tree) {
  const { targetDefaults } = readJson<NxJsonConfiguration>(tree, 'nx.json');
  if (!targetDefaults) {
    throw new Error('nx.json has no targetDefaults.');
  }
  return targetDefaults;
}

function readDependencies(tree: Tree) {
  const { dependencies, devDependencies } = readJson<PackageJson>(
    tree,
    'package.json'
  );
  if (!dependencies || !devDependencies) {
    throw new Error('package.json is missing dependencies or devDependencies.');
  }
  return { dependencies, devDependencies };
}

describe('setupSSR', () => {
  describe('with application builder', () => {
    it('should create the files correctly for ssr', async () => {
      // ARRANGE
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'app1',
        standalone: false,
        skipFormat: true,
      });

      // ACT
      await setupSsr(tree, { project: 'app1' });

      // ASSERT
      expect(
        readProjectConfiguration(tree, 'app1').targets?.build
      ).toMatchSnapshot();
      expect(tree.read('app1/src/server.ts', 'utf-8')).toMatchSnapshot();
      expect(tree.read('app1/src/main.server.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "export { AppServerModule as default } from './app/app.server.module';
        "
      `);
      expect(tree.read('app1/src/main.ts', 'utf-8')).toMatchInlineSnapshot(`
        "import { platformBrowser } from '@angular/platform-browser';
        import { AppModule } from './app/app-module';

        platformBrowser()
          .bootstrapModule(AppModule)
          .catch((err) => console.error(err));
        "
      `);
      expect(tree.exists('app1/tsconfig.server.json')).toBe(false);
      expect(tree.read('app1/tsconfig.app.json', 'utf-8'))
        .toMatchInlineSnapshot(`
        "{
          "extends": "./tsconfig.json",
          "compilerOptions": {
            "outDir": "../dist/out-tsc",
            "types": ["node"]
          },
          "include": ["src/**/*.ts"],
          "exclude": ["src/**/*.spec.ts", "src/**/*.test.ts"]
        }
        "
      `);
      expect(tree.read('app1/src/app/app.server.module.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { NgModule } from '@angular/core';
        import { provideServerRendering, withRoutes } from '@angular/ssr';
        import { App } from './app';
        import { AppModule } from './app-module';
        import { serverRoutes } from './app.routes.server';

        @NgModule({
          imports: [AppModule],
          providers: [provideServerRendering(withRoutes(serverRoutes))],
          bootstrap: [App],
        })
        export class AppServerModule {}
        "
      `);
      expect(tree.read('app1/src/app/app.routes.server.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { RenderMode, ServerRoute } from '@angular/ssr';

        export const serverRoutes: ServerRoute[] = [
          {
            path: '**',
            renderMode: RenderMode.Prerender,
          },
        ];
        "
      `);
      expect(tree.read('app1/src/app/app-module.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { NgModule, provideBrowserGlobalErrorListeners } from '@angular/core';
        import { BrowserModule, provideClientHydration, withEventReplay } from '@angular/platform-browser';
        import { RouterModule } from '@angular/router';
        import { App } from './app';
        import { appRoutes } from './app.routes';
        import { NxWelcome } from './nx-welcome';

        @NgModule({
          declarations: [App, NxWelcome],
          imports: [BrowserModule, RouterModule.forRoot(appRoutes)],
          providers: [provideBrowserGlobalErrorListeners(), provideClientHydration(withEventReplay())],
          bootstrap: [App],
        })
        export class AppModule {}
        "
      `);
      expect(readTargetDefaults(tree).server).toBeUndefined();
    });

    it('should create the files correctly for ssr when app is standalone', async () => {
      // ARRANGE
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'app1',
        skipFormat: true,
      });

      // ACT
      await setupSsr(tree, { project: 'app1' });

      // ASSERT
      expect(
        readProjectConfiguration(tree, 'app1').targets?.build
      ).toMatchSnapshot();
      expect(tree.read('app1/src/server.ts', 'utf-8')).toMatchSnapshot();
      expect(tree.read('app1/src/main.server.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { BootstrapContext, bootstrapApplication } from '@angular/platform-browser';
        import { App } from './app/app';
        import { config } from './app/app.config.server';

        const bootstrap = (context: BootstrapContext) => bootstrapApplication(App, config, context);

        export default bootstrap;
        "
      `);
      expect(tree.exists('app1/tsconfig.server.json')).toBe(false);
      expect(tree.read('app1/tsconfig.app.json', 'utf-8'))
        .toMatchInlineSnapshot(`
        "{
          "extends": "./tsconfig.json",
          "compilerOptions": {
            "outDir": "../dist/out-tsc",
            "types": ["node"]
          },
          "include": ["src/**/*.ts"],
          "exclude": ["src/**/*.spec.ts", "src/**/*.test.ts"]
        }
        "
      `);
      expect(tree.read('app1/src/app/app.config.server.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { mergeApplicationConfig, ApplicationConfig } from '@angular/core';
        import { provideServerRendering, withRoutes } from '@angular/ssr';
        import { appConfig } from './app.config';
        import { serverRoutes } from './app.routes.server';

        const serverConfig: ApplicationConfig = {
          providers: [provideServerRendering(withRoutes(serverRoutes))],
        };

        export const config = mergeApplicationConfig(appConfig, serverConfig);
        "
      `);
      expect(tree.read('app1/src/app/app.routes.server.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { RenderMode, ServerRoute } from '@angular/ssr';

        export const serverRoutes: ServerRoute[] = [
          {
            path: '**',
            renderMode: RenderMode.Prerender,
          },
        ];
        "
      `);
      expect(readTargetDefaults(tree).server).toBeUndefined();
    });

    it('should configure the allowed hosts', async () => {
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'app1',
        skipFormat: true,
      });

      await setupSsr(tree, { project: 'app1', skipFormat: true });

      expect(
        readProjectConfiguration(tree, 'app1').targets?.build.options.security
      ).toStrictEqual({ allowedHosts: [] });
    });

    it('should not overwrite the configured allowed hosts', async () => {
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'app1',
        skipFormat: true,
      });
      const project = readProjectWithTargets(tree, 'app1');
      project.targets.build.options.security = {
        allowedHosts: ['example.com'],
      };
      updateProjectConfiguration(tree, 'app1', project);

      await setupSsr(tree, { project: 'app1', skipFormat: true });

      expect(
        readProjectConfiguration(tree, 'app1').targets?.build.options.security
      ).toStrictEqual({ allowedHosts: ['example.com'] });
    });

    it('should not configure the allowed hosts when "@angular/ssr" does not support them', async () => {
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'app1',
        skipFormat: true,
      });
      updateJson(tree, 'package.json', (json) => ({
        ...json,
        dependencies: { ...json.dependencies, '@angular/ssr': '21.1.4' },
      }));

      await setupSsr(tree, { project: 'app1', skipFormat: true });

      expect(
        readProjectWithTargets(tree, 'app1').targets.build.options.security
      ).toBeUndefined();
    });

    it('should raise the declared "@angular/ssr" range so the allowed hosts can be configured', async () => {
      const tree = createTreeWithEmptyWorkspace();
      updateJson(tree, 'package.json', (json) => ({
        ...json,
        dependencies: { '@angular/core': '~20.3.0' },
        devDependencies: { '@angular-devkit/build-angular': '~20.3.0' },
      }));
      await generateTestApplication(tree, {
        directory: 'app1',
        skipFormat: true,
      });

      await setupSsr(tree, { project: 'app1', skipFormat: true });

      // the declared range is raised so every version it allows accepts the
      // option, however the package manager resolves it
      expect(readJson(tree, 'package.json').dependencies['@angular/ssr']).toBe(
        '~20.3.17'
      );
      expect(
        readProjectConfiguration(tree, 'app1').targets?.build.options.security
      ).toStrictEqual({ allowedHosts: [] });
    });

    it('should support object output option using a custom "outputPath.browser" and "outputPath.server" values', async () => {
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'app1',
        skipFormat: true,
      });
      const project = readProjectWithTargets(tree, 'app1');
      project.targets.build.options.outputPath = {
        base: project.targets.build.options.outputPath,
        browser: 'public',
        server: 'node-server',
      };
      updateProjectConfiguration(tree, 'app1', project);

      await setupSsr(tree, { project: 'app1' });

      const serverFileContent = tree.read('app1/src/server.ts', 'utf-8');
      expect(serverFileContent).toContain(
        `resolve(serverDistFolder, '../public')`
      );
    });

    it('should update "outputPath" to a string when "outputPath.browser" is an empty string and the only other property set is "outputPath.base"', async () => {
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'app1',
        skipFormat: true,
      });
      const project = readProjectWithTargets(tree, 'app1');
      project.targets.build.options.outputPath = {
        base: project.targets.build.options.outputPath,
        browser: '',
      };
      updateProjectConfiguration(tree, 'app1', project);

      await setupSsr(tree, { project: 'app1' });

      const updatedProject = readProjectConfiguration(tree, 'app1');
      expect(updatedProject.targets?.build.options.outputPath).toBe(
        'dist/app1'
      );
    });

    it('should update "outputPath" to a string when "outputPath.browser" is an empty string and the other properties match their default values', async () => {
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'app1',
        skipFormat: true,
      });
      const project = readProjectWithTargets(tree, 'app1');
      project.targets.build.options.outputPath = {
        base: project.targets.build.options.outputPath,
        browser: '',
        server: 'server',
        media: 'media',
      };
      updateProjectConfiguration(tree, 'app1', project);

      await setupSsr(tree, { project: 'app1' });

      const updatedProject = readProjectConfiguration(tree, 'app1');
      expect(updatedProject.targets?.build.options.outputPath).toBe(
        'dist/app1'
      );
    });

    it('should remove "outputPath.browser" when it is an empty string', async () => {
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'app1',
        skipFormat: true,
      });
      const project = readProjectWithTargets(tree, 'app1');
      project.targets.build.options.outputPath = {
        base: project.targets.build.options.outputPath,
        browser: '',
        server: 'node-server',
      };
      updateProjectConfiguration(tree, 'app1', project);

      await setupSsr(tree, { project: 'app1' });

      const updatedProject = readProjectConfiguration(tree, 'app1');
      expect(updatedProject.targets?.build.options.outputPath).toStrictEqual({
        base: 'dist/app1',
        server: 'node-server',
      });
    });

    it('should update "outputs" when set to "{options.outputPath.base}" and "outputPath" is converted to a string', async () => {
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'app1',
        skipFormat: true,
      });
      const project = readProjectWithTargets(tree, 'app1');
      project.targets.build.outputs = [
        '{options.outputPath.base}',
        '{projectRoot}/some-other-output-dir',
      ];
      project.targets.build.options.outputPath = {
        base: project.targets.build.options.outputPath,
        browser: '',
      };
      updateProjectConfiguration(tree, 'app1', project);

      await setupSsr(tree, { project: 'app1' });

      const updatedProject = readProjectConfiguration(tree, 'app1');
      expect(updatedProject.targets?.build.outputs).toStrictEqual([
        '{options.outputPath}',
        '{projectRoot}/some-other-output-dir',
      ]);
      expect(updatedProject.targets?.build.options.outputPath).toBe(
        'dist/app1'
      );
    });
  });

  describe('with browser builder', () => {
    it('should create the files correctly for ssr', async () => {
      // ARRANGE
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'app1',
        standalone: false,
        bundler: 'webpack',
        skipFormat: true,
      });

      // ACT
      await setupSsr(tree, { project: 'app1', skipFormat: true });

      // ASSERT
      expect(
        readProjectConfiguration(tree, 'app1').targets?.server
      ).toMatchSnapshot();
      expect(tree.read('app1/src/server.ts', 'utf-8')).toMatchSnapshot();
      expect(tree.read('app1/src/main.server.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "export { AppServerModule as default } from './app/app.server.module';
        "
      `);
      expect(tree.read('app1/src/main.ts', 'utf-8')).toMatchInlineSnapshot(`
        "import { platformBrowser } from '@angular/platform-browser';
        import { AppModule } from './app/app-module';

        platformBrowser()
          .bootstrapModule(AppModule)
          .catch((err) => console.error(err));
        "
      `);
      expect(tree.read('app1/tsconfig.server.json', 'utf-8'))
        .toMatchInlineSnapshot(`
        "{
          "extends": "./tsconfig.app.json",
          "compilerOptions": {
            "outDir": "../out-tsc/server",
            "types": [
              "node"
            ]
          },
          "files": [
            "src/main.server.ts",
            "src/server.ts"
          ]
        }
        "
      `);
      expect(tree.read('app1/src/app/app.server.module.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { NgModule } from '@angular/core';
        import { ServerModule } from '@angular/platform-server';

        import { AppModule } from './app-module';
        import { App } from './app';

        @NgModule({
          imports: [
            AppModule,
            ServerModule,
          ],
          bootstrap: [App],
        })
        export class AppServerModule {}
        "
      `);
      expect(tree.read('app1/src/app/app-module.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { NgModule, provideBrowserGlobalErrorListeners } from '@angular/core';
        import { BrowserModule, provideClientHydration, withEventReplay } from '@angular/platform-browser';
        import { RouterModule } from '@angular/router';
        import { App } from './app';
        import { appRoutes } from './app.routes';
        import { NxWelcome } from './nx-welcome';

        @NgModule({
          declarations: [App, NxWelcome],
          imports: [
            BrowserModule,
            RouterModule.forRoot(appRoutes),
          ],
          providers: [provideBrowserGlobalErrorListeners(), provideClientHydration(withEventReplay())],
          bootstrap: [App],
        })
        export class AppModule {}
        "
      `);
      const nxJson = readJson<NxJsonConfiguration>(tree, 'nx.json');
      expect(nxJson.targetDefaults?.server).toHaveProperty('cache', true);
    });

    it('should not import from `zone.js/node` in the server file even when the app is not zoneless', async () => {
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'app1',
        standalone: false,
        bundler: 'webpack',
        zoneless: false,
        skipFormat: true,
      });

      await setupSsr(tree, { project: 'app1' });

      expect(tree.read('app1/src/server.ts', 'utf-8')).not.toContain(
        "import 'zone.js/node';"
      );
    });

    it('should create the files correctly for ssr when app is standalone', async () => {
      // ARRANGE
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'app1',
        bundler: 'webpack',
        skipFormat: true,
      });

      // ACT
      await setupSsr(tree, { project: 'app1', skipFormat: true });

      // ASSERT
      expect(
        readProjectConfiguration(tree, 'app1').targets?.server
      ).toMatchSnapshot();
      expect(tree.read('app1/src/server.ts', 'utf-8')).toMatchSnapshot();
      expect(tree.read('app1/src/main.server.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { BootstrapContext, bootstrapApplication } from '@angular/platform-browser';
        import { App } from './app/app';
        import { config } from './app/app.config.server';

        const bootstrap = (context: BootstrapContext) =>
          bootstrapApplication(App, config, context);

        export default bootstrap;
        "
      `);
      expect(tree.read('app1/tsconfig.server.json', 'utf-8'))
        .toMatchInlineSnapshot(`
        "{
          "extends": "./tsconfig.app.json",
          "compilerOptions": {
            "outDir": "../out-tsc/server",
            "types": [
              "node"
            ]
          },
          "files": [
            "src/main.server.ts",
            "src/server.ts"
          ]
        }
        "
      `);
      expect(tree.read('app1/src/app/app.config.server.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { mergeApplicationConfig, ApplicationConfig } from '@angular/core';
        import { provideServerRendering } from '@angular/ssr';
        import { appConfig } from './app.config';

        const serverConfig: ApplicationConfig = {
          providers: [
            provideServerRendering()
          ]
        };

        export const config = mergeApplicationConfig(appConfig, serverConfig);
        "
      `);
      const nxJson = readJson<NxJsonConfiguration>(tree, 'nx.json');
      expect(nxJson.targetDefaults?.server).toHaveProperty('cache', true);
    });

    it('should update build target output path', async () => {
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'app1',
        standalone: false,
        bundler: 'webpack',
        skipFormat: true,
      });
      // verify default output path
      expect(
        readProjectConfiguration(tree, 'app1').targets?.build.options.outputPath
      ).toBe('dist/app1');

      await setupSsr(tree, { project: 'app1', skipFormat: true });

      expect(
        readProjectConfiguration(tree, 'app1').targets?.build.options.outputPath
      ).toBe('dist/app1/browser');
    });

    it('should add a serve-ssr target that signals readiness', async () => {
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'app1',
        standalone: false,
        bundler: 'webpack',
        skipFormat: true,
      });

      await setupSsr(tree, { project: 'app1', skipFormat: true });

      const serveSsr = readProjectConfiguration(tree, 'app1').targets?.[
        'serve-ssr'
      ];
      expect(serveSsr?.continuous).toBe(true);
      expect(serveSsr?.readyWhen).toStrictEqual({ signal: true });
    });

    it('should reference the server tsconfig with a path relative to the project tsconfig', async () => {
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'apps/app1',
        standalone: false,
        bundler: 'webpack',
        skipFormat: true,
      });

      await setupSsr(tree, { project: 'app1', skipFormat: true });

      const { references } = readJson(tree, 'apps/app1/tsconfig.json');
      const serverReference = references.find((reference: { path: string }) =>
        reference.path.endsWith('tsconfig.server.json')
      );
      expect(serverReference).toStrictEqual({
        path: './tsconfig.server.json',
      });
      expect(
        tree.exists(joinPathFragments('apps/app1', serverReference.path))
      ).toBe(true);
    });
  });

  it('should install the correct dependencies', async () => {
    const tree = createTreeWithEmptyWorkspace();
    await generateTestApplication(tree, {
      directory: 'app1',
      skipFormat: true,
    });

    await setupSsr(tree, { project: 'app1', skipFormat: true });

    const { dependencies, devDependencies } = readDependencies(tree);
    expect(dependencies['@angular/platform-server']).toEqual(angularVersion);
    expect(dependencies['@angular/ssr']).toEqual(angularDevkitVersion);
    expect(dependencies['express']).toEqual(expressVersion);
    expect(dependencies['@nguniversal/express-engine']).toBeUndefined();
    expect(devDependencies['@types/express']).toBe(typesExpressVersion);
    expect(devDependencies['@nguniversal/builders']).toBeUndefined();
    expect(devDependencies['@nx/webpack']).toBeUndefined();
    expect(devDependencies['webpack-merge']).toBeUndefined();
  });

  it('should install webpack dependencies when it creates a webpack server target', async () => {
    const tree = createTreeWithEmptyWorkspace();
    await generateTestApplication(tree, {
      directory: 'app1',
      skipFormat: true,
    });
    const project = readProjectWithTargets(tree, 'app1');
    project.targets.build.executor = '@nx/angular:webpack-browser';
    updateProjectConfiguration(tree, 'app1', project);

    await setupSsr(tree, { project: 'app1', skipFormat: true });

    const { devDependencies } = readJson<PackageJson>(tree, 'package.json');
    expect(devDependencies?.['@nx/webpack']).toBe(nxVersion);
    expect(devDependencies?.['webpack-merge']).toBe(webpackMergeVersion);
  });

  it.each([
    ['the application builder', undefined, nxVersion],
    ['a webpack server target', '@nx/angular:webpack-browser', undefined],
  ])(
    'should add "@nx/js", which the server file imports to report readiness, only for %s',
    async (_, executor, expected) => {
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'app1',
        skipFormat: true,
      });
      if (executor) {
        const project = readProjectWithTargets(tree, 'app1');
        project.targets.build.executor = executor;
        updateProjectConfiguration(tree, 'app1', project);
      }
      updateJson(tree, 'package.json', (json) => {
        delete json.devDependencies['@nx/js'];
        return json;
      });

      await setupSsr(tree, { project: 'app1', skipFormat: true });

      const { devDependencies } = readJson<PackageJson>(tree, 'package.json');
      expect(devDependencies?.['@nx/js']).toBe(expected);
    }
  );

  it('should not install webpack dependencies for a non-webpack build executor', async () => {
    const tree = createTreeWithEmptyWorkspace();
    await generateTestApplication(tree, {
      directory: 'app1',
      skipFormat: true,
    });
    const project = readProjectWithTargets(tree, 'app1');
    project.targets.build.executor = '@example/custom:build';
    updateProjectConfiguration(tree, 'app1', project);

    await setupSsr(tree, { project: 'app1', skipFormat: true });

    const { devDependencies } = readDependencies(tree);
    expect(devDependencies['@nx/webpack']).toBeUndefined();
    expect(devDependencies['webpack-merge']).toBeUndefined();
  });

  it('should resolve a webpack build executor inherited from targetDefaults', async () => {
    const tree = createTreeWithEmptyWorkspace();
    await generateTestApplication(tree, {
      directory: 'app1',
      bundler: 'webpack',
      skipFormat: true,
    });
    const project = readProjectConfiguration(tree, 'app1');
    delete project.targets?.build.executor;
    updateProjectConfiguration(tree, 'app1', project);
    updateJson(tree, 'nx.json', (json) => ({
      ...json,
      targetDefaults: {
        ...json.targetDefaults,
        build: {
          ...json.targetDefaults?.build,
          executor: '@nx/angular:webpack-browser',
        },
      },
    }));

    await setupSsr(tree, { project: 'app1', skipFormat: true });

    expect(
      readProjectConfiguration(tree, 'app1').targets?.server.executor
    ).toBe('@nx/angular:webpack-server');
  });

  it('should resolve the application build executor inherited from targetDefaults', async () => {
    const tree = createTreeWithEmptyWorkspace();
    await generateTestApplication(tree, {
      directory: 'app1',
      skipFormat: true,
    });
    const project = readProjectConfiguration(tree, 'app1');
    const buildExecutor = project.targets?.build.executor;
    delete project.targets?.build.executor;
    updateProjectConfiguration(tree, 'app1', project);
    updateJson(tree, 'nx.json', (json) => ({
      ...json,
      targetDefaults: {
        ...json.targetDefaults,
        build: { ...json.targetDefaults?.build, executor: buildExecutor },
      },
    }));

    await setupSsr(tree, { project: 'app1', skipFormat: true });

    // application builder configures ssr on the build target rather than
    // creating a separate server target
    const build = readProjectConfiguration(tree, 'app1').targets?.build;
    expect(build?.options.outputMode).toBe('server');
    expect(build?.options.ssr).toBeDefined();
  });

  it('should throw when the build target has no resolvable executor', async () => {
    const tree = createTreeWithEmptyWorkspace();
    await generateTestApplication(tree, {
      directory: 'app1',
      skipFormat: true,
    });
    const project = readProjectConfiguration(tree, 'app1');
    delete project.targets?.build.executor;
    updateProjectConfiguration(tree, 'app1', project);

    await expect(
      setupSsr(tree, { project: 'app1', skipFormat: true })
    ).rejects.toThrow(/does not specify an executor/);
  });

  it('should not touch the package.json when run with `--skipPackageJson`', async () => {
    const tree = createTreeWithEmptyWorkspace();
    await generateTestApplication(tree, {
      directory: 'app1',
      skipFormat: true,
    });
    let initialPackageJson;
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {};
      json.devDependencies = {};
      initialPackageJson = json;

      return json;
    });

    await setupSsr(tree, {
      project: 'app1',
      skipFormat: true,
      skipPackageJson: true,
    });

    const packageJson = readJson(tree, 'package.json');
    expect(packageJson).toEqual(initialPackageJson);
  });

  it('should add hydration correctly for NgModule apps', async () => {
    // ARRANGE
    const tree = createTreeWithEmptyWorkspace();

    await generateTestApplication(tree, {
      directory: 'app1',
      standalone: false,
      skipFormat: true,
    });

    // ACT
    await setupSsr(tree, {
      project: 'app1',
      hydration: true,
      skipFormat: true,
    });

    // ASSERT
    expect(tree.read('app1/src/app/app-module.ts', 'utf-8'))
      .toMatchInlineSnapshot(`
      "import { NgModule, provideBrowserGlobalErrorListeners } from '@angular/core';
      import { BrowserModule, provideClientHydration, withEventReplay } from '@angular/platform-browser';
      import { RouterModule } from '@angular/router';
      import { App } from './app';
      import { appRoutes } from './app.routes';
      import { NxWelcome } from './nx-welcome';

      @NgModule({
        declarations: [App, NxWelcome],
        imports: [
          BrowserModule,
          RouterModule.forRoot(appRoutes),
        ],
        providers: [provideBrowserGlobalErrorListeners(), provideClientHydration(withEventReplay())],
        bootstrap: [App],
      })
      export class AppModule {}
      "
    `);
  });

  it('should add hydration correctly to standalone', async () => {
    // ARRANGE
    const tree = createTreeWithEmptyWorkspace();

    await generateTestApplication(tree, {
      directory: 'app1',
      skipFormat: true,
    });

    // ACT
    await setupSsr(tree, {
      project: 'app1',
      hydration: true,
      skipFormat: true,
    });

    // ASSERT
    expect(tree.read('app1/src/app/app.config.ts', 'utf-8'))
      .toMatchInlineSnapshot(`
      "import { ApplicationConfig, provideBrowserGlobalErrorListeners } from '@angular/core';
      import { provideRouter } from '@angular/router';
      import { appRoutes } from './app.routes';
      import { provideClientHydration, withEventReplay } from '@angular/platform-browser';

      export const appConfig: ApplicationConfig = {
        providers: [provideClientHydration(withEventReplay()),
          provideBrowserGlobalErrorListeners(),
          provideRouter(appRoutes)
        ]
      };
      "
    `);

    expect(tree.read('app1/src/app/app.config.server.ts', 'utf-8'))
      .toMatchInlineSnapshot(`
      "import { mergeApplicationConfig, ApplicationConfig } from '@angular/core';
      import { provideServerRendering, withRoutes } from '@angular/ssr';
      import { appConfig } from './app.config';
      import { serverRoutes } from './app.routes.server';

      const serverConfig: ApplicationConfig = {
        providers: [
          provideServerRendering(withRoutes(serverRoutes))
        ]
      };

      export const config = mergeApplicationConfig(appConfig, serverConfig);
      "
    `);
  });

  it('should set "initialNavigation: enabledBlocking" in "RouterModule.forRoot" options when hydration=false', async () => {
    // ARRANGE
    const tree = createTreeWithEmptyWorkspace();
    await generateTestApplication(tree, {
      directory: 'app1',
      standalone: false,
      skipFormat: true,
    });

    await setupSsr(tree, {
      project: 'app1',
      hydration: false,
      skipFormat: true,
    });

    expect(tree.read('app1/src/app/app-module.ts', 'utf-8'))
      .toMatchInlineSnapshot(`
      "import { NgModule, provideBrowserGlobalErrorListeners } from '@angular/core';
      import { BrowserModule } from '@angular/platform-browser';
      import { RouterModule } from '@angular/router';
      import { App } from './app';
      import { appRoutes } from './app.routes';
      import { NxWelcome } from './nx-welcome';

      @NgModule({
        declarations: [App, NxWelcome],
        imports: [
          BrowserModule,
          RouterModule.forRoot(appRoutes, { initialNavigation: 'enabledBlocking' }),
        ],
        providers: [provideBrowserGlobalErrorListeners()],
        bootstrap: [App],
      })
      export class AppModule {}
      "
    `);
  });

  it('should set "withEnabledBlockingInitialNavigation()" in "provideRouter" features when hydration=false', async () => {
    const tree = createTreeWithEmptyWorkspace();
    await generateTestApplication(tree, {
      directory: 'app1',
      skipFormat: true,
    });

    await setupSsr(tree, {
      project: 'app1',
      hydration: false,
      skipFormat: true,
    });

    expect(tree.read('app1/src/app/app.config.ts', 'utf-8'))
      .toMatchInlineSnapshot(`
      "import { ApplicationConfig, provideBrowserGlobalErrorListeners } from '@angular/core';
      import { provideRouter, withEnabledBlockingInitialNavigation } from '@angular/router';
      import { appRoutes } from './app.routes';

      export const appConfig: ApplicationConfig = {
        providers: [
          provideBrowserGlobalErrorListeners(),
          provideRouter(appRoutes, withEnabledBlockingInitialNavigation())
        ]
      };
      "
    `);
  });

  describe('compat', () => {
    it('should use "BootstrapContext" in the main.server.ts file when using an angular v20 version equal or greater than 20.3.0', async () => {
      const tree = createTreeWithEmptyWorkspace();
      updateJson(tree, 'package.json', (json) => ({
        ...json,
        dependencies: { '@angular/core': '20.3.0' },
      }));
      await generateTestApplication(tree, {
        directory: 'app1',
        skipFormat: true,
      });

      await setupSsr(tree, { project: 'app1', skipFormat: true });

      expect(tree.read('app1/src/main.server.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { BootstrapContext, bootstrapApplication } from '@angular/platform-browser';
        import { App } from './app/app';
        import { config } from './app/app.config.server';

        const bootstrap = (context: BootstrapContext) =>
          bootstrapApplication(App, config, context);

        export default bootstrap;
        "
      `);
    });

    it('should not use "BootstrapContext" in the main.server.ts file when using an angular v20 version lower than 20.3.0', async () => {
      const tree = createTreeWithEmptyWorkspace();
      updateJson(tree, 'package.json', (json) => ({
        ...json,
        dependencies: { '@angular/core': '20.2.1' },
      }));
      await generateTestApplication(tree, {
        directory: 'app1',
        skipFormat: true,
      });

      await setupSsr(tree, { project: 'app1', skipFormat: true });

      expect(tree.read('app1/src/main.server.ts', 'utf-8'))
        .toMatchInlineSnapshot(`
        "import { bootstrapApplication } from '@angular/platform-browser';
        import { App } from './app/app';
        import { config } from './app/app.config.server';

        const bootstrap = () => bootstrapApplication(App, config);

        export default bootstrap;
        "
        `);
    });

    it('should not configure the allowed hosts in the server file when "@angular/ssr" does not support them', async () => {
      const tree = createTreeWithEmptyWorkspace();
      await generateTestApplication(tree, {
        directory: 'app1',
        bundler: 'webpack',
        skipFormat: true,
      });
      updateJson(tree, 'package.json', (json) => ({
        ...json,
        dependencies: { ...json.dependencies, '@angular/ssr': '20.3.16' },
      }));

      await setupSsr(tree, { project: 'app1', skipFormat: true });

      expect(tree.read('app1/src/server.ts', 'utf-8')).toContain(
        'const commonEngine = new CommonEngine();'
      );
    });

    it('should import from `zone.js/node` in the server file for the browser builder in angular versions lower than v21', async () => {
      const tree = createTreeWithEmptyWorkspace();
      updateJson(tree, 'package.json', (json) => ({
        ...json,
        dependencies: { '@angular/core': '~20.3.0' },
      }));
      await generateTestApplication(tree, {
        directory: 'app1',
        bundler: 'webpack',
        skipFormat: true,
      });

      await setupSsr(tree, { project: 'app1', skipFormat: true });

      expect(tree.read('app1/src/server.ts', 'utf-8')).toContain(
        "import 'zone.js/node';"
      );
    });
  });
});
