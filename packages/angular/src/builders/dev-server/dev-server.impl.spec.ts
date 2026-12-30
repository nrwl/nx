import { firstValueFrom, of } from 'rxjs';

const mocks = vi.hoisted(() => ({
  angularBuildLoadCount: 0,
  buildAngularLoadCount: 0,
  executeAngularBuildDevServer: vi.fn(),
  executeBuildAngularDevServer: vi.fn(),
  parseTargetString: vi.fn(),
  readCachedProjectConfiguration: vi.fn(),
  assertPackageIsInstalled: vi.fn(),
}));

vi.mock('@angular-devkit/architect', () => ({
  createBuilder: vi.fn((handler) => handler),
}));

vi.mock('@nx/devkit', () => ({
  joinPathFragments: (...parts: string[]) => parts.join('/'),
  normalizePath: (path: string) => path,
  parseTargetString: mocks.parseTargetString,
  readCachedProjectGraph: vi.fn(() => ({})),
  readProjectsConfigurationFromProjectGraph: vi.fn(() => ({ projects: {} })),
  stripIndents: (strings: TemplateStringsArray, ...values: string[]) =>
    strings.reduce(
      (result, part, index) => result + part + (values[index] ?? ''),
      ''
    ),
  workspaceRoot: '/workspace',
}));

vi.mock('@nx/devkit/internal', () => ({
  getInstalledPackageVersion: vi.fn(() => '22.3.0'),
  isNpmProject: vi.fn(() => false),
  readCachedProjectConfiguration: mocks.readCachedProjectConfiguration,
  readNxJsonFromDisk: vi.fn(() => ({})),
}));

vi.mock('@nx/js', () => ({
  getRootTsConfigPath: vi.fn(() => undefined),
}));

vi.mock('@nx/js/internal', () => ({
  calculateProjectDependencies: vi.fn(),
  createTmpTsConfig: vi.fn(),
  loadTsFile: vi.fn(),
}));

vi.mock('../../executors/utilities/builder-package', () => ({
  assertPackageIsInstalled: mocks.assertPackageIsInstalled,
}));

vi.mock('../../executors/utilities/esbuild-extensions', () => ({
  loadIndexHtmlTransformer: vi.fn(),
  loadMiddleware: vi.fn().mockResolvedValue([]),
  loadPlugins: vi.fn().mockResolvedValue([]),
}));

describe('executeDevServerBuilder', () => {
  const buildTarget = {
    project: 'app',
    target: 'build',
    configuration: 'development',
  };
  let buildTargetExecutor: string;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    mocks.angularBuildLoadCount = 0;
    mocks.buildAngularLoadCount = 0;

    mocks.executeAngularBuildDevServer.mockReturnValue(of({ success: true }));
    mocks.executeBuildAngularDevServer.mockReturnValue(of({ success: true }));
    mocks.parseTargetString.mockReturnValue(buildTarget);
  });

  it('uses @angular/build for an esbuild build target without loading @angular-devkit/build-angular', async () => {
    setBuildTargetExecutor('@nx/angular:application');

    await runDevServer();

    expect(mocks.executeAngularBuildDevServer).toHaveBeenCalledTimes(1);
    expect(mocks.executeBuildAngularDevServer).not.toHaveBeenCalled();
    expect(mocks.angularBuildLoadCount).toBe(1);
    expect(mocks.buildAngularLoadCount).toBe(0);
    expect(mocks.assertPackageIsInstalled).toHaveBeenCalledWith(
      '@angular/build',
      '@nx/angular:dev-server'
    );
    expect(mocks.assertPackageIsInstalled).not.toHaveBeenCalledWith(
      '@angular-devkit/build-angular',
      '@nx/angular:dev-server'
    );
  });

  it('converts browser-esbuild target options for @angular/build', async () => {
    setBuildTargetExecutor('@nx/angular:browser-esbuild');

    const context = await runDevServer({
      main: 'src/main.ts',
      outputPath: 'dist/app',
      polyfills: 'src/polyfills.ts',
      resourcesOutputPath: 'assets',
      serviceWorker: false,
      tsConfig: 'tsconfig.app.json',
      vendorChunk: true,
    });

    expect(mocks.executeAngularBuildDevServer).toHaveBeenCalledTimes(1);
    expect(mocks.executeBuildAngularDevServer).not.toHaveBeenCalled();
    await expect(context.getBuilderNameForTarget(buildTarget)).resolves.toBe(
      '@angular/build:application'
    );
    await expect(context.getTargetOptions(buildTarget)).resolves.toEqual({
      browser: 'src/main.ts',
      outputPath: {
        base: 'dist/app',
        browser: '',
        server: '',
        media: 'assets',
      },
      polyfills: ['src/polyfills.ts'],
      serviceWorker: false,
      tsConfig: 'tsconfig.app.json',
    });
  });

  it('uses @angular-devkit/build-angular for a webpack build target', async () => {
    setBuildTargetExecutor('@nx/angular:webpack-browser');

    await runDevServer();

    expect(mocks.executeBuildAngularDevServer).toHaveBeenCalledTimes(1);
    expect(mocks.executeAngularBuildDevServer).not.toHaveBeenCalled();
    expect(mocks.buildAngularLoadCount).toBe(1);
    expect(mocks.angularBuildLoadCount).toBe(0);
    expect(mocks.assertPackageIsInstalled).toHaveBeenCalledWith(
      '@angular-devkit/build-angular',
      '@nx/angular:dev-server'
    );
  });

  function setBuildTargetExecutor(executor: string): void {
    buildTargetExecutor = executor;
    mocks.readCachedProjectConfiguration.mockReturnValue({
      targets: {
        build: {
          executor,
          options: {
            tsConfig: 'tsconfig.app.json',
          },
          configurations: {
            development: {},
          },
          defaultConfiguration: 'development',
        },
      },
    });
  }

  async function runDevServer(
    targetOptions: Record<string, unknown> = { tsConfig: 'tsconfig.app.json' }
  ): Promise<any> {
    vi.doMock('@angular-devkit/build-angular', () => {
      mocks.buildAngularLoadCount++;
      return {
        executeDevServerBuilder: mocks.executeBuildAngularDevServer,
      };
    });
    vi.doMock('@angular/build', () => {
      mocks.angularBuildLoadCount++;
      return {
        executeDevServerBuilder: mocks.executeAngularBuildDevServer,
      };
    });

    const { executeDevServerBuilder } = await import('./dev-server.impl.js');
    const context = {
      target: { project: 'app', target: 'serve' },
      currentDirectory: '/workspace',
      workspaceRoot: '/workspace',
      getBuilderNameForTarget: vi.fn().mockResolvedValue(buildTargetExecutor),
      getTargetOptions: vi.fn().mockResolvedValue(targetOptions),
      logger: {
        warn: vi.fn(),
      },
    };

    await firstValueFrom(
      executeDevServerBuilder(
        { buildTarget: 'app:build:development' },
        context as any
      ) as any
    );

    return context;
  }
});
