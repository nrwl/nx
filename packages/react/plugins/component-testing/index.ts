import {
  nxBaseCypressPreset,
  NxComponentTestingOptions,
} from '@nx/cypress/plugins/cypress-preset';
import {
  createExecutorContext,
  type CypressExecutorOptions,
  getProjectConfigByPath,
} from '@nx/cypress/internal';
import {
  ExecutorContext,
  parseTargetString,
  readTargetOptions,
  Target,
} from '@nx/devkit/executors';
import { joinPathFragments, logger, stripIndents } from '@nx/devkit/utils';
import { readCachedProjectGraph } from '@nx/devkit/project-graph';
import { workspaceRoot } from '@nx/devkit/workspace';

import { loadConfigFile } from '@nx/devkit/internals/graph-plugins';
import { getProjectSourceRoot } from '@nx/js/internal';
import { existsSync, statSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import type { Compiler, Configuration } from 'webpack';

type ViteDevServer = {
  framework: 'react';
  bundler: 'vite';
  viteConfig?: any;
};

type WebpackDevServer = {
  framework: 'react';
  bundler: 'webpack';
  webpackConfig?: any;
};

/**
 * React nx preset for Cypress Component Testing
 *
 * This preset contains the base configuration
 * for your component tests that nx recommends.
 * including a devServer that supports nx workspaces.
 * you can easily extend this within your cypress config via spreading the preset
 * @example
 * export default defineConfig({
 *   component: {
 *     ...nxComponentTestingPreset(__dirname)
 *     // add your own config here
 *   }
 * })
 *
 * @param pathToConfig will be used for loading project options and to construct the output paths for videos and screenshots
 * @param options override options
 */
export function nxComponentTestingPreset(
  pathToConfig: string,
  options?: NxComponentTestingOptions
): {
  specPattern: string;
  devServer: ViteDevServer | WebpackDevServer;
  videosFolder: string;
  screenshotsFolder: string;
  chromeWebSecurity: boolean;
} {
  const basePresetSettings = nxBaseCypressPreset(pathToConfig, {
    testingType: 'component',
  });

  if (global.NX_GRAPH_CREATION) {
    // this is only used by plugins, so we don't need the component testing
    // options, cast to any to avoid type errors
    return basePresetSettings as any;
  }

  pathToConfig = pathToConfig.startsWith('file://')
    ? fileURLToPath(pathToConfig)
    : pathToConfig;
  const normalizedProjectRootPath = statSync(pathToConfig).isDirectory()
    ? pathToConfig
    : dirname(pathToConfig);

  if (options?.bundler === 'vite') {
    return {
      ...basePresetSettings,
      specPattern: 'src/**/*.cy.{js,jsx,ts,tsx}',
      devServer: {
        ...({ framework: 'react', bundler: 'vite' } as const),
        viteConfig: async () => {
          const viteConfigPath = findViteConfig(normalizedProjectRootPath);

          // TODO(jack): Remove this cast when @nx/react switches to
          // moduleResolution: "nodenext". Vite 8 ships ESM-only type
          // declarations (.d.mts) not resolvable under moduleResolution: "node".
          const { mergeConfig, loadConfigFromFile, searchForWorkspaceRoot } =
            await (Function('return import("vite")')() as Promise<any>);

          const resolved = await loadConfigFromFile(
            {
              mode: 'watch',
              command: 'serve',
            },
            viteConfigPath
          );
          return mergeConfig(resolved.config, {
            server: {
              fs: {
                allow: [
                  searchForWorkspaceRoot(normalizedProjectRootPath),
                  workspaceRoot,
                  joinPathFragments(workspaceRoot, 'node_modules/vite'),
                ],
              },
            },
          });
        },
      },
    };
  }

  let webpackConfig: any = null;
  try {
    const graph = readCachedProjectGraph();
    const { targets: ctTargets, name: ctProjectName } = getProjectConfigByPath(
      graph,
      pathToConfig
    );
    const ctTargetName = options?.ctTargetName || 'component-test';
    const ctConfigurationName = process.env.NX_CYPRESS_TARGET_CONFIGURATION;
    if (!ctProjectName || !ctTargets) {
      throw new Error(`Unable to find the project for ${pathToConfig}`);
    }

    const ctExecutorContext = createExecutorContext(
      graph,
      ctTargets,
      ctProjectName,
      ctTargetName,
      ctConfigurationName
    );

    let buildTarget: string | undefined = options?.buildTarget;
    if (!buildTarget) {
      const ctExecutorOptions = readTargetOptions<CypressExecutorOptions>(
        {
          project: ctProjectName,
          target: ctTargetName,
          configuration: ctConfigurationName,
        },
        ctExecutorContext
      );

      buildTarget = ctExecutorOptions.devServerTarget;
    }

    if (!buildTarget) {
      throw new Error(
        `Unable to find the 'devServerTarget' executor option in the '${ctTargetName}' target of the '${ctProjectName}' project`
      );
    }

    webpackConfig = buildTargetWebpack(
      ctExecutorContext,
      buildTarget,
      ctProjectName
    );
  } catch (e) {
    if (e instanceof InvalidExecutorError) {
      throw e;
    }

    logger.warn(
      stripIndents`Unable to build a webpack config with the project graph. 
      Falling back to default webpack config.`
    );
    logger.warn(e);
  }

  // Fallback config
  if (!webpackConfig) {
    const { buildBaseWebpackConfig } = require('./webpack-fallback');
    webpackConfig = buildBaseWebpackConfig({
      tsConfigPath: findTsConfig(normalizedProjectRootPath),
      compiler: options?.compiler || 'babel',
    });
  }

  return {
    ...basePresetSettings,
    specPattern: 'src/**/*.cy.{js,jsx,ts,tsx}',
    devServer: {
      // cypress uses string union type,
      // need to use const to prevent typing to string
      // but don't want to use as const on webpackConfig
      // so it is still user modifiable
      ...({ framework: 'react', bundler: 'webpack' } as const),
      webpackConfig,
    },
  };
}

/**
 * apply the schema.json defaults from the @nx/web:webpack executor to the target options
 */
function withSchemaDefaults(target: Target, context: ExecutorContext) {
  const options = readTargetOptions(target, context);

  options.compiler ??= 'babel';
  options.deleteOutputPath ??= true;
  options.vendorChunk ??= true;
  options.commonChunk ??= true;
  options.runtimeChunk ??= true;
  options.sourceMap ??= true;
  options.assets ??= [];
  options.scripts ??= [];
  options.styles ??= [];
  options.budgets ??= [];
  options.namedChunks ??= true;
  options.outputHashing ??= 'none';
  options.extractCss ??= true;
  options.memoryLimit ??= 2048;
  options.maxWorkers ??= 2;
  options.fileReplacements ??= [];
  options.buildLibsFromSource ??= true;
  return options;
}

function buildTargetWebpack(
  ctx: ExecutorContext,
  buildTarget: string,
  componentTestingProjectName: string
) {
  const graph = ctx.projectGraph;
  const parsed = parseTargetString(buildTarget, graph);

  const buildableProjectConfig = graph.nodes[parsed.project]?.data;
  const ctProjectConfig = graph.nodes[componentTestingProjectName]?.data;

  if (!buildableProjectConfig || !ctProjectConfig) {
    throw new Error(stripIndents`Unable to load project configs from graph. 
    Using build target '${buildTarget}'
    Has build config? ${!!buildableProjectConfig}
    Has component config? ${!!ctProjectConfig}
    `);
  }

  const buildableTargets = buildableProjectConfig.targets;
  if (!buildableTargets) {
    throw new Error(`The '${parsed.project}' project has no targets.`);
  }
  const buildConfig = buildableTargets[parsed.target];
  if (buildConfig.metadata?.technologies?.includes('webpack')) {
    return async () => {
      const configPath = ['js', 'cjs', 'mjs', 'ts', 'cts', 'mts']
        .map((ext) =>
          join(
            workspaceRoot,
            buildableProjectConfig.root,
            `webpack.config.${ext}`
          )
        )
        .find((path) => existsSync(path));
      if (!configPath)
        throw new Error(`Cannot find webpack config for ${buildTarget}`);
      const previousBuildTarget = process.env.NX_BUILD_TARGET;
      process.env.NX_BUILD_TARGET = buildTarget;
      try {
        const exported = await loadConfigFile(configPath);
        const config =
          typeof exported === 'function'
            ? await exported({}, { mode: 'development' })
            : exported;
        // Cypress runs its own dev server; the app's port and history
        // fallback would collide with it and replace its spec page.
        const { devServer: _devServer, ...ctConfig } = config;
        return ctConfig;
      } finally {
        if (previousBuildTarget === undefined)
          delete process.env.NX_BUILD_TARGET;
        else process.env.NX_BUILD_TARGET = previousBuildTarget;
      }
    };
  }

  if (
    buildConfig.executor !== '@nx/webpack:webpack' &&
    buildConfig.executor !== '@nx/rspack:rspack'
  ) {
    throw new InvalidExecutorError(
      `The '${parsed.target}' target of the '${parsed.project}' project is not a Webpack build target. ` +
        `Cypress Component Testing needs a build target inferred by '@nx/webpack/plugin'.`
    );
  }

  const context = createExecutorContext(
    graph,
    buildableTargets,
    parsed.project,
    parsed.target,
    parsed.configuration
  );

  const {
    resolveUserDefinedWebpackConfig,
    webpackExecutorContext,
  } = require('@nx/webpack/internal');
  const { normalizeOptions } = require('@nx/webpack');

  const options = normalizeOptions(
    withSchemaDefaults(parsed, context),
    workspaceRoot,
    buildableProjectConfig.root!,
    getProjectSourceRoot(buildableProjectConfig)
  );

  if (!options.webpackConfig) {
    return null;
  }

  return () =>
    webpackExecutorContext.run(
      {
        target: parsed,
        options: {
          ...options,
          // Cypress supplies component-index.html and builds library sources.
          generateIndexHtml: false,
          extractLicenses: false,
        },
      },
      async () => {
        const customWebpack = await resolveUserDefinedWebpackConfig(
          options.webpackConfig,
          options.tsConfig.startsWith(context.root)
            ? options.tsConfig
            : join(context.root, options.tsConfig)
        );
        // Unmigrated `composePlugins(...)` configs are inert, so CT uses its fallback config.
        if (
          customWebpack &&
          require('@nx/webpack').isNxWebpackComposablePlugin(customWebpack) // using inline since @nx/webpack may not be installed when using vite so top-level import would error
        ) {
          const { buildBaseWebpackConfig } = require('./webpack-fallback');
          return buildBaseWebpackConfig({
            tsConfigPath: findTsConfig(
              join(workspaceRoot, ctProjectConfig.root)
            ),
            compiler: options.compiler || 'babel',
          });
        } else if (
          typeof customWebpack === 'object' ||
          typeof customWebpack === 'function'
        ) {
          const config: Configuration =
            typeof customWebpack === 'function'
              ? await customWebpack({}, { mode: 'development' })
              : customWebpack;
          const {
            NxAppWebpackPlugin,
          }: typeof import('@nx/webpack/app-plugin') = require('@nx/webpack/app-plugin');
          config.plugins = config.plugins?.map((plugin) =>
            plugin instanceof NxAppWebpackPlugin
              ? {
                  apply(compiler: Compiler) {
                    // Cypress installs its harness after this config is returned.
                    const entry = { ...compiler.options.entry };
                    const output = { ...compiler.options.output };
                    const devtool = compiler.options.devtool;
                    const optimization = {
                      ...compiler.options.optimization,
                    };
                    const mode = compiler.options.mode;
                    const watchOptions = compiler.options.watchOptions;
                    const context = compiler.options.context;
                    plugin.apply(compiler);
                    compiler.options.entry = entry;
                    compiler.options.output = output;
                    compiler.options.devtool = devtool;
                    compiler.options.optimization = optimization;
                    compiler.options.mode = mode;
                    compiler.options.watchOptions = watchOptions;
                    compiler.options.context = context;
                    if (context !== undefined) {
                      compiler.context = context;
                    }
                  },
                }
              : plugin
          );
          return config;
        }

        return null;
      }
    );
}

function findViteConfig(projectRootFullPath: string): string | undefined {
  const allowsExt = ['js', 'mjs', 'ts', 'cjs', 'mts', 'cts'];

  for (const ext of allowsExt) {
    if (existsSync(join(projectRootFullPath, `vite.config.${ext}`))) {
      return join(projectRootFullPath, `vite.config.${ext}`);
    }
  }
}

function findTsConfig(projectRoot: string) {
  const potentialConfigs = [
    'cypress/tsconfig.json',
    'cypress/tsconfig.cy.json',
    'tsconfig.cy.json',
  ];

  for (const config of potentialConfigs) {
    if (existsSync(join(projectRoot, config))) {
      return join(projectRoot, config);
    }
  }
}

class InvalidExecutorError extends Error {
  constructor(public message: string) {
    super(message);
    this.name = 'InvalidExecutorError';
  }
}
