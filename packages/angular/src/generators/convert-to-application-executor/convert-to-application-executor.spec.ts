import {
  addProjectConfiguration,
  readProjectConfiguration,
  updateJson,
  type Tree,
} from '@nx/devkit/generators';
import { logger } from '@nx/devkit/utils';
import { type TargetConfiguration } from '@nx/devkit/workspace';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { convertToApplicationExecutor } from './convert-to-application-executor';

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

describe('convert-to-application-executor generator', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
    vi.spyOn(logger, 'info').mockImplementation(() => {});
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
  });

  it.each`
    executor                                           | expected
    ${'@angular-devkit/build-angular:browser'}         | ${'@angular/build:application'}
    ${'@angular-devkit/build-angular:browser-esbuild'} | ${'@angular/build:application'}
    ${'@nx/angular:webpack-browser'}                   | ${'@nx/angular:application'}
    ${'@nx/angular:browser-esbuild'}                   | ${'@nx/angular:application'}
  `(
    'should replace "$executor" with "$expected"',
    async ({ executor, expected }) => {
      addProjectConfiguration(tree, 'app1', {
        root: 'app1',
        projectType: 'application',
        targets: { build: { executor } },
      });

      await convertToApplicationExecutor(tree, {});

      const project = readProjectConfiguration(tree, 'app1');
      expect(project.targets?.build.executor).toBe(expected);
    }
  );

  it('should not convert the target when using a custom webpack config', async () => {
    addProjectConfiguration(tree, 'app1', {
      root: 'app1',
      projectType: 'application',
      targets: {
        build: {
          executor: '@nx/angular:webpack-browser',
          options: {
            customWebpackConfig: {
              path: 'app1/webpack.config.js',
            },
          },
        },
      },
    });

    await convertToApplicationExecutor(tree, {});

    const project = readProjectConfiguration(tree, 'app1');
    expect(project.targets?.build.executor).toBe('@nx/angular:webpack-browser');
    expect(project.targets?.build.options.customWebpackConfig).toStrictEqual({
      path: 'app1/webpack.config.js',
    });
  });

  it('should rename "main" to "browser"', async () => {
    addProjectConfiguration(tree, 'app1', {
      root: 'app1',
      projectType: 'application',
      targets: {
        build: {
          executor: '@angular-devkit/build-angular:browser',
          options: {
            main: 'app1/main.ts',
          },
        },
      },
    });

    await convertToApplicationExecutor(tree, {});

    const { build } = readTargets(tree, 'app1');
    expect(build.options.browser).toBe('app1/main.ts');
    expect(build.options.main).toBeUndefined();
  });

  it.each([
    [
      { serviceWorker: true, ngswConfigPath: 'app1/custom-ngsw.json' },
      undefined,
      'app1/custom-ngsw.json',
      undefined,
    ],
    [{ serviceWorker: true }, undefined, 'app1/ngsw-config.json', undefined],
    [
      { ngswConfigPath: 'app1/custom-ngsw.json' },
      { serviceWorker: true },
      undefined,
      'app1/custom-ngsw.json',
    ],
    [
      { serviceWorker: false, ngswConfigPath: 'app1/custom-ngsw.json' },
      undefined,
      false,
      undefined,
    ],
    [
      { serviceWorker: true },
      { ngswConfigPath: 'app1/ngsw-config.prod.json' },
      'app1/ngsw-config.json',
      'app1/ngsw-config.prod.json',
    ],
  ])(
    'should convert the service worker options %j with production %j to "serviceWorker" %j and %j',
    async (
      options,
      production,
      expectedServiceWorker,
      expectedProductionServiceWorker
    ) => {
      addProjectConfiguration(tree, 'app1', {
        root: 'app1',
        projectType: 'application',
        targets: {
          build: {
            executor: '@angular-devkit/build-angular:browser',
            options,
            ...(production ? { configurations: { production } } : {}),
          },
        },
      });

      await convertToApplicationExecutor(tree, {});

      const { build } = readTargets(tree, 'app1');
      expect(build.options.serviceWorker).toBe(expectedServiceWorker);
      expect(build.options.ngswConfigPath).toBeUndefined();
      expect(build.configurations?.production?.serviceWorker).toBe(
        expectedProductionServiceWorker
      );
      expect(build.configurations?.production?.ngswConfigPath).toBeUndefined();
    }
  );

  it.each([
    ['@angular-devkit/build-angular:browser', false],
    ['build', undefined],
  ])(
    'should convert the service worker enabled by the "%s" target defaults',
    async (targetDefaultsKey, expectedDevelopmentServiceWorker) => {
      updateJson(tree, 'nx.json', (json) => {
        json.targetDefaults = {
          [targetDefaultsKey]: {
            options: { serviceWorker: true },
            configurations: {
              development: { serviceWorker: false },
              staging: { serviceWorker: true },
            },
          },
        };
        return json;
      });
      addProjectConfiguration(tree, 'app1', {
        root: 'app1',
        projectType: 'application',
        targets: {
          build: {
            executor: '@angular-devkit/build-angular:browser',
            options: { ngswConfigPath: 'app1/custom-ngsw.json' },
            configurations: {
              production: { ngswConfigPath: 'app1/ngsw-config.prod.json' },
              development: { optimization: false },
              staging: { serviceWorker: false },
            },
          },
        },
      });

      await convertToApplicationExecutor(tree, {});

      const { build } = readTargets(tree, 'app1');
      const configurations = readConfigurations(build);
      expect(build.options.serviceWorker).toBe('app1/custom-ngsw.json');
      expect(configurations.production.serviceWorker).toBe(
        'app1/ngsw-config.prod.json'
      );
      expect(configurations.development.serviceWorker).toBe(
        expectedDevelopmentServiceWorker
      );
      expect(configurations.staging.serviceWorker).toBe(false);
    }
  );

  it('should not enable a service worker that only the target defaults enable', async () => {
    updateJson(tree, 'nx.json', (json) => {
      json.targetDefaults = {
        '@angular-devkit/build-angular:browser': {
          options: {
            serviceWorker: true,
            ngswConfigPath: 'app1/ngsw-config.json',
          },
          configurations: { offline: { serviceWorker: false } },
        },
      };
      return json;
    });
    addProjectConfiguration(tree, 'app1', {
      root: 'app1',
      projectType: 'application',
      targets: {
        build: {
          executor: '@angular-devkit/build-angular:browser',
          options: { optimization: true },
        },
      },
    });

    await convertToApplicationExecutor(tree, {});

    const { build } = readTargets(tree, 'app1');
    expect(build.options.serviceWorker).toBeUndefined();
  });

  it('should keep the service worker disabled for browser-esbuild targets without a config path', async () => {
    addProjectConfiguration(tree, 'app1', {
      root: 'app1',
      projectType: 'application',
      targets: {
        build: {
          executor: '@angular-devkit/build-angular:browser-esbuild',
          options: { serviceWorker: true },
        },
      },
    });

    await convertToApplicationExecutor(tree, {});

    const { build } = readTargets(tree, 'app1');
    expect(build.options.serviceWorker).toBe(false);
  });

  it('should convert a string value for "polyfills" to an array', async () => {
    addProjectConfiguration(tree, 'app1', {
      root: 'app1',
      projectType: 'application',
      targets: {
        build: {
          executor: '@angular-devkit/build-angular:browser',
          options: {
            polyfills: 'zone.js',
          },
        },
      },
    });

    await convertToApplicationExecutor(tree, {});

    const project = readProjectConfiguration(tree, 'app1');
    expect(project.targets?.build.options.polyfills).toStrictEqual(['zone.js']);
  });

  it('should update "outputs"', async () => {
    addProjectConfiguration(tree, 'app1', {
      root: 'app1',
      projectType: 'application',
      targets: {
        build: {
          executor: '@angular-devkit/build-angular:browser',
          outputs: ['{options.outputPath}'],
          options: {
            outputPath: 'dist/app1',
            resourcesOutputPath: 'media',
          },
        },
      },
    });

    await convertToApplicationExecutor(tree, {});

    const project = readProjectConfiguration(tree, 'app1');
    expect(project.targets?.build.outputs).toStrictEqual([
      '{options.outputPath.base}',
    ]);
  });

  it('should replace "outputPath" to string if "resourcesOutputPath" is set to "media"', async () => {
    addProjectConfiguration(tree, 'app1', {
      root: 'app1',
      projectType: 'application',
      targets: {
        build: {
          executor: '@angular-devkit/build-angular:browser',
          options: {
            outputPath: 'dist/app1',
            resourcesOutputPath: 'media',
          },
        },
      },
    });

    await convertToApplicationExecutor(tree, {});

    const project = readProjectConfiguration(tree, 'app1');
    const { outputPath, resourcesOutputPath } = project.targets?.build?.options;
    expect(outputPath).toStrictEqual({ base: 'dist/app1' });
    expect(resourcesOutputPath).toBeUndefined();
  });

  it('should set "outputPath.media" if "resourcesOutputPath" is set and is not "media"', async () => {
    addProjectConfiguration(tree, 'app1', {
      root: 'app1',
      projectType: 'application',
      targets: {
        build: {
          executor: '@angular-devkit/build-angular:browser',
          options: {
            outputPath: 'dist/app1',
            resourcesOutputPath: 'resources',
          },
        },
      },
    });

    await convertToApplicationExecutor(tree, {});

    const project = readProjectConfiguration(tree, 'app1');
    const { outputPath, resourcesOutputPath } = project.targets?.build?.options;
    expect(outputPath).toStrictEqual({ base: 'dist/app1', media: 'resources' });
    expect(resourcesOutputPath).toBeUndefined();
  });

  it('should remove "browser" portion from "outputPath"', async () => {
    addProjectConfiguration(tree, 'app1', {
      root: 'app1',
      projectType: 'application',
      targets: {
        build: {
          executor: '@angular-devkit/build-angular:browser',
          options: {
            outputPath: 'dist/app1/browser',
            resourcesOutputPath: 'resources',
          },
        },
      },
    });

    await convertToApplicationExecutor(tree, {});

    const project = readProjectConfiguration(tree, 'app1');
    expect(project.targets?.build.options.outputPath).toStrictEqual({
      base: 'dist/app1',
      media: 'resources',
    });
  });

  it('should remove unsupported options', async () => {
    addProjectConfiguration(tree, 'app1', {
      root: 'app1',
      projectType: 'application',
      targets: {
        build: {
          executor: '@angular-devkit/build-angular:browser',
          options: {},
          configurations: {
            development: {
              buildOptimizer: false,
              vendorChunk: true,
              commonChunk: true,
            },
          },
        },
      },
    });

    await convertToApplicationExecutor(tree, {});

    const { development } = readConfigurations(readTargets(tree, 'app1').build);
    expect(development.buildOptimizer).toBeUndefined();
    expect(development.vendorChunk).toBeUndefined();
    expect(development.commonChunk).toBeUndefined();
  });
});
