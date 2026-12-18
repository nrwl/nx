import {
  AggregateCreateNodesError,
  type CreateNodesContext,
  createNodesFromFiles,
  type CreateNodesResult,
  type CreateNodesResultArray,
  type CreateNodes,
} from '@nx/devkit/create-nodes';
import {
  calculateHashesForCreateNodes,
  getNamedInputs,
} from '@nx/devkit/internals/create-nodes';
import { hashObject } from '@nx/devkit/internals/hash';
import { getInstalledPackageVersion } from '@nx/devkit/internals/installed-packages';
import { getLockFileName } from '@nx/devkit/internals/lock-file-name';
import {
  PluginCache,
  workspaceDataDirectory,
} from '@nx/devkit/internals/plugin-cache';
import { getReadyCheckReadyWhen } from '@nx/devkit/internals/ready-when';
import {
  detectPackageManager,
  getPackageManagerCommand,
  type PackageManager,
} from '@nx/devkit/package-manager';
import {
  joinPathFragments,
  workspaceRoot,
  normalizePath,
} from '@nx/devkit/path';
import type {
  ProjectConfiguration,
  TargetConfiguration,
} from '@nx/devkit/project-configuration';
import { addBuildAndWatchDepsTargets } from '@nx/js/internals/build-and-watch-deps';
import {
  BUN_INSTALL_SETTINGS_INPUTS,
  pnpmInstallSettingsInputsForInferredTarget,
  shouldIncludeBunInstallSettingsInputs,
  shouldIncludePnpmMajorRuntimeInput,
} from '@nx/js/internals/install-settings';
import {
  isUsingTsSolutionSetup,
  TS_SOLUTION_SETUP_TSCONFIG_INPUT,
} from '@nx/js/internals/ts-solution';
import { getRootTsConfigPath } from '@nx/js/internals/tsconfig';
import { sendsReadySignal } from '../utils/dev-server-ready-signal';
import { readdirSync } from 'fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'path';
import { gte, major } from 'semver';
import { readWebpackOptions } from '../utils/webpack/read-webpack-options';
import { resolveUserDefinedWebpackConfig } from '../utils/webpack/resolve-user-defined-webpack-config';
export interface WebpackPluginOptions {
  buildTargetName?: string;
  serveTargetName?: string;
  serveStaticTargetName?: string;
  previewTargetName?: string;
  buildDepsTargetName?: string;
  watchDepsTargetName?: string;
}

type WebpackTargets = Pick<ProjectConfiguration, 'targets' | 'metadata'>;

const webpackConfigGlob = '**/webpack.config.{js,ts,mjs,cjs}';

export const createNodes: CreateNodes<WebpackPluginOptions> = [
  webpackConfigGlob,
  async (configFilePaths, options, context) => {
    const optionsHash = hashObject(options);
    const cachePath = join(
      workspaceDataDirectory,
      `webpack-${optionsHash}.hash`
    );
    const targetsCache = new PluginCache<WebpackTargets>(cachePath);
    const normalizedOptions = normalizeOptions(options);
    const isTsSolutionSetup = isUsingTsSolutionSetup();
    const packageManager = detectPackageManager(context.workspaceRoot);
    const pmc = getPackageManagerCommand(packageManager);
    const lockFileName = getLockFileName(packageManager);
    const includePnpmMajorRuntimeInput = shouldIncludePnpmMajorRuntimeInput(
      packageManager,
      context.workspaceRoot
    );
    const includeBunInstallSettingsInputs =
      shouldIncludeBunInstallSettingsInputs(
        packageManager,
        context.workspaceRoot
      );

    try {
      const { entries, preErrors } = await filterWebpackConfigs(
        configFilePaths,
        context
      );

      const projectHashes = await calculateHashesForCreateNodes(
        entries.map((e) => e.projectRoot),
        {
          ...normalizedOptions,
          includePnpmMajorRuntimeInput,
          includeBunInstallSettingsInputs,
        },
        context,
        entries.map(() => [lockFileName])
      );

      let results: CreateNodesResultArray = [];
      let nodeErrors: Array<[string | null, Error]> = [];
      try {
        results = await createNodesFromFiles(
          (configFile, _opts, ctx, idx) =>
            createNodesInternal(
              configFile,
              normalizedOptions,
              ctx,
              targetsCache,
              isTsSolutionSetup,
              packageManager,
              pmc,
              includePnpmMajorRuntimeInput,
              includeBunInstallSettingsInputs,
              projectHashes[idx]
            ),
          entries.map((e) => e.configFile),
          normalizedOptions,
          context
        );
      } catch (e) {
        if (e instanceof AggregateCreateNodesError) {
          results = e.partialResults ?? [];
          nodeErrors = e.errors;
        } else {
          throw e;
        }
      }

      const allErrors = [...preErrors, ...nodeErrors];
      if (allErrors.length > 0) {
        throw new AggregateCreateNodesError(allErrors, results);
      }
      return results;
    } finally {
      targetsCache.writeToDisk();
    }
  },
];

export const createNodesV2 = createNodes;

async function createNodesInternal(
  configFilePath: string,
  options: Required<WebpackPluginOptions>,
  context: CreateNodesContext,
  targetsCache: PluginCache<WebpackTargets>,
  isTsSolutionSetup: boolean,
  packageManager: PackageManager,
  pmc: ReturnType<typeof getPackageManagerCommand>,
  includePnpmMajorRuntimeInput: boolean,
  includeBunInstallSettingsInputs: boolean,
  hash: string
): Promise<CreateNodesResult> {
  const projectRoot = dirname(configFilePath);

  let webpackTargets = targetsCache.get(hash);
  if (!webpackTargets) {
    webpackTargets = await createWebpackTargets(
      configFilePath,
      projectRoot,
      options,
      context,
      isTsSolutionSetup,
      packageManager,
      pmc,
      includePnpmMajorRuntimeInput,
      includeBunInstallSettingsInputs
    );
    targetsCache.set(hash, webpackTargets);
  }

  const { targets, metadata } = webpackTargets;

  return {
    projects: {
      [projectRoot]: {
        projectType: 'application',
        targets,
        metadata,
      },
    },
  };
}

async function createWebpackTargets(
  configFilePath: string,
  projectRoot: string,
  options: Required<WebpackPluginOptions>,
  context: CreateNodesContext,
  isTsSolutionSetup: boolean,
  packageManager: PackageManager,
  pmc: ReturnType<typeof getPackageManagerCommand>,
  includePnpmMajorRuntimeInput: boolean,
  includeBunInstallSettingsInputs: boolean
): Promise<WebpackTargets> {
  const namedInputs = getNamedInputs(projectRoot, context);

  const webpackConfig = resolveUserDefinedWebpackConfig(
    join(context.workspaceRoot, configFilePath),
    getRootTsConfigPath(),
    true
  );

  const webpackOptions = await readWebpackOptions(webpackConfig);

  const outputs = [];
  for (const config of webpackOptions) {
    if (config.output?.path) {
      outputs.push(normalizeOutputPath(config.output.path, projectRoot));
    }
  }

  const targets: Record<string, TargetConfiguration> = {};

  const buildInputs: TargetConfiguration['inputs'] = [
    ...('production' in namedInputs
      ? ['production', '^production']
      : ['default', '^default']),
    {
      externalDependencies: ['webpack-cli'],
    },
    TS_SOLUTION_SETUP_TSCONFIG_INPUT,
  ];

  targets[options.buildTargetName] = {
    command: `webpack-cli build`,
    options: { cwd: projectRoot, env: { NODE_ENV: 'production' } },
    configurations: {
      development: {
        env: { NODE_ENV: 'development' },
      },
    },
    cache: true,
    dependsOn: [`^${options.buildTargetName}`],
    inputs: [
      ...buildInputs,
      // A dependency consumed as built is read from its build's outputs.
      { dependentTasksOutputFiles: '**/*', transitive: true },
      // The build can emit a pruned pnpm or Bun deploy output
      // (NxAppWebpackPlugin with generatePackageJson), whose install settings
      // come from these otherwise-unhashed root sources.
      ...(packageManager === 'pnpm'
        ? pnpmInstallSettingsInputsForInferredTarget(
            includePnpmMajorRuntimeInput
          )
        : []),
      ...(includeBunInstallSettingsInputs ? BUN_INSTALL_SETTINGS_INPUTS : []),
    ],
    outputs,
    metadata: {
      technologies: ['webpack'],
      description: 'Runs Webpack build',
      help: {
        command: `${pmc.exec} webpack-cli build --help`,
        example: {
          options: {
            json: 'stats.json',
          },
          args: ['--profile'],
        },
      },
    },
  };

  const devServerReadyWhen = getDevServerReadyWhen(
    configFilePath,
    webpackOptions,
    join(context.workspaceRoot, projectRoot)
  );

  targets[options.serveTargetName] = {
    continuous: true,
    inputs: [...buildInputs],
    command: `webpack-cli serve`,
    options: {
      cwd: projectRoot,
      env: { NODE_ENV: 'development' },
    },
    readyWhen: devServerReadyWhen,
    metadata: {
      technologies: ['webpack'],
      description: 'Starts Webpack dev server',
      help: {
        command: `${pmc.exec} webpack-cli serve --help`,
        example: {
          options: {
            args: ['--client-progress', '--history-api-fallback '],
          },
        },
      },
    },
  };

  targets[options.previewTargetName] = {
    continuous: true,
    inputs: [...buildInputs],
    command: `webpack-cli serve`,
    options: {
      cwd: projectRoot,
      env: { NODE_ENV: 'production' },
    },
    readyWhen: devServerReadyWhen,
    metadata: {
      technologies: ['webpack'],
      description: 'Starts Webpack dev server in production mode',
      help: {
        command: `${pmc.exec} webpack-cli serve --help`,
        example: {
          options: {
            args: ['--client-progress', '--history-api-fallback '],
          },
        },
      },
    },
  };

  targets[options.serveStaticTargetName] = {
    continuous: true,
    inputs: [...buildInputs],
    dependsOn: [options.buildTargetName],
    executor: '@nx/web:file-server',
    options: {
      buildTarget: options.buildTargetName,
      spa: true,
    },
    readyWhen: { signal: true },
  };

  // for `convert-to-inferred` we need to leave the port undefined or the options will not match
  if (webpackConfig.devServer?.port && webpackConfig.devServer?.port !== 4200) {
    targets[options.serveStaticTargetName].options.port =
      webpackConfig.devServer.port;
  }

  if (isTsSolutionSetup) {
    targets[options.buildTargetName].syncGenerators = [
      '@nx/js:typescript-sync',
    ];
    targets[options.serveTargetName].syncGenerators = [
      '@nx/js:typescript-sync',
    ];
    targets[options.previewTargetName].syncGenerators = [
      '@nx/js:typescript-sync',
    ];
    targets[options.serveStaticTargetName].syncGenerators = [
      '@nx/js:typescript-sync',
    ];
  }

  addBuildAndWatchDepsTargets(
    context.workspaceRoot,
    projectRoot,
    targets,
    options,
    pmc
  );

  return { targets, metadata: {} };
}

function normalizeOutputPath(
  outputPath: string | undefined,
  projectRoot: string
): string {
  if (!outputPath) {
    // If outputPath is undefined, use webpack's default `dist` directory.
    if (projectRoot === '.') {
      return `{projectRoot}/dist`;
    } else {
      return `{workspaceRoot}/dist/{projectRoot}`;
    }
  } else {
    if (isAbsolute(outputPath)) {
      /**
       * If outputPath is absolute, we need to resolve it relative to the workspaceRoot first.
       * After that, we can use the relative path to the workspaceRoot token {workspaceRoot} to generate the output path.
       */
      return `{workspaceRoot}/${normalizePath(
        relative(workspaceRoot, resolve(workspaceRoot, outputPath))
      )}`;
    } else {
      if (outputPath.startsWith('..')) {
        return joinPathFragments('{workspaceRoot}', projectRoot, outputPath);
      } else {
        return joinPathFragments('{projectRoot}', outputPath);
      }
    }
  }
}

interface WebpackEntry {
  configFile: string;
  projectRoot: string;
}

async function filterWebpackConfigs(
  configFiles: readonly string[],
  context: CreateNodesContext
): Promise<{
  entries: WebpackEntry[];
  preErrors: Array<[string, Error]>;
}> {
  const preErrors: Array<[string, Error]> = [];
  const candidates = await Promise.all(
    configFiles.map(async (configFile): Promise<WebpackEntry | null> => {
      try {
        const projectRoot = dirname(configFile);
        const siblingFiles = readdirSync(
          join(context.workspaceRoot, projectRoot)
        );
        if (
          !siblingFiles.includes('package.json') &&
          !siblingFiles.includes('project.json')
        ) {
          return null;
        }
        return { configFile, projectRoot };
      } catch (e) {
        preErrors.push([configFile, e as Error]);
        return null;
      }
    })
  );
  return {
    entries: candidates.filter((c): c is WebpackEntry => c !== null),
    preErrors,
  };
}

function normalizeOptions(
  options: WebpackPluginOptions | undefined
): Required<WebpackPluginOptions> {
  return {
    buildTargetName: options?.buildTargetName ?? 'build',
    serveTargetName: options?.serveTargetName ?? 'serve',
    serveStaticTargetName: options?.serveStaticTargetName ?? 'serve-static',
    previewTargetName: options?.previewTargetName ?? 'preview',
    buildDepsTargetName: 'build-deps',
    watchDepsTargetName: 'watch-deps',
  };
}

// A dev server whose config loads NxAppWebpackPlugin or NxReadySignalPlugin reports
// when it listens. Otherwise the check reads the config when the task runs,
// with the task's env and options, and waits for the dev server's port.
function getDevServerReadyWhen(
  configFilePath: string,
  configs: { devServer?: unknown; plugins?: unknown[] }[],
  projectRoot: string
): TargetConfiguration['readyWhen'] {
  // webpack-cli starts a dev server for each config with devServer. Only the
  // first one to listen would signal, so several get the check that waits
  // for each of them.
  const withDevServer = configs.filter((config) => config.devServer);
  const signals =
    withDevServer.length === 1 &&
    sendsReadySignal(withDevServer[0]) &&
    (configs.length === 1 || !runsDevServerAsPlugin(projectRoot));
  return signals
    ? { signal: true }
    : getReadyCheckReadyWhen(
        '@nx/webpack/ready-check',
        basename(configFilePath)
      );
}

// With several configs, webpack-cli 7.3+ applies webpack-dev-server 6+ to the
// combined compiler as a plugin, out of reach of the configs' own plugins
function runsDevServerAsPlugin(projectRoot: string): boolean {
  const server = getInstalledPackageVersion('webpack-dev-server', [
    projectRoot,
  ]);
  if (server === null || major(server) < 6) {
    return false;
  }
  const cli = getInstalledPackageVersion('webpack-cli', [projectRoot]);
  return cli !== null && gte(cli, '7.3.0');
}
