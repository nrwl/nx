import {
  createProjectGraphAsync,
  ProjectGraphProjectNode,
} from '@nx/devkit/project-graph';
import { logger } from '@nx/devkit/utils';
import { getProjectSourceRoot } from '@nx/js/internal';
import type { NormalizedWebpackExecutorOptions } from '@nx/webpack';
import { applyBaseConfig, applyWebConfig } from '@nx/webpack/internal';
import { existsSync } from 'fs';
import { join } from 'path';
import {
  Configuration,
  DefinePlugin,
  ResolvePluginInstance,
  WebpackPluginInstance,
} from 'webpack';
import { applyReactConfig } from '../nx-react-webpack-plugin/lib/apply-react-config';
import { mergePlugins } from './merge-plugins';

// This is shamelessly taken from CRA and modified for NX use
// https://github.com/facebook/create-react-app/blob/4784997f0682e75eb32a897b4ffe34d735912e6c/packages/react-scripts/config/env.js#L71
function getClientEnvironment(mode: Configuration['mode']) {
  // Grab NODE_ENV and NX_* and STORYBOOK_* environment variables and prepare them to be
  // injected into the application via DefinePlugin in webpack configuration.
  const NX_PREFIX = /^NX_PUBLIC_/i;
  const STORYBOOK_PREFIX = /^STORYBOOK_/i;

  const raw = Object.keys(process.env)
    .filter((key) => NX_PREFIX.test(key) || STORYBOOK_PREFIX.test(key))
    .reduce<Record<string, string | undefined>>(
      (env, key) => {
        env[key] = process.env[key];
        return env;
      },
      {
        // Useful for determining whether we’re running in production mode.
        NODE_ENV: process.env.NODE_ENV || mode,

        // Environment variables for Storybook
        // https://github.com/storybookjs/storybook/blob/bdf9e5ed854b8d34e737eee1a4a05add88265e92/lib/core-common/src/utils/envs.ts#L12-L21
        NODE_PATH: process.env.NODE_PATH || '',
        STORYBOOK: process.env.STORYBOOK || 'true',
        // This is to support CRA's public folder feature.
        // In production we set this to dot(.) to allow the browser to access these assets
        // even when deployed inside a subpath. (like in GitHub pages)
        // In development this is just empty as we always serves from the root.
        PUBLIC_URL: mode === 'production' ? '.' : '',
      }
    );

  // Stringify all values so we can feed into webpack DefinePlugin
  const stringified = Object.keys(raw).reduce(
    (env, key) => {
      env[`process.env.${key}`] = JSON.stringify(raw[key]);
      return env;
    },
    // Provide a fallback for process.env itself to handle cases where code
    // accesses process.env directly (e.g., in Cypress component testing)
    { 'process.env': '({})' } as Record<string, string>
  );

  return { stringified };
}

export const core = (prev: Record<string, unknown>, options: unknown) => ({
  ...prev,
  disableWebpackDefaults: true,
});

interface NxProjectData {
  workspaceRoot: string;
  projectRoot: string;
  sourceRoot: string;
  projectNode?: ProjectGraphProjectNode;
}

const getProjectData = async (
  storybookOptions: any
): Promise<NxProjectData> => {
  const fallbackData = {
    workspaceRoot: storybookOptions.configDir,
    projectRoot: '',
    sourceRoot: '',
  };
  // Edge-case: not running from Nx
  if (!process.env.NX_WORKSPACE_ROOT) return fallbackData;

  const projectGraph = await createProjectGraphAsync();
  const projectName = process.env.NX_TASK_TARGET_PROJECT;
  const projectNode = projectName ? projectGraph.nodes[projectName] : undefined;

  return projectNode
    ? {
        workspaceRoot: process.env.NX_WORKSPACE_ROOT,
        projectRoot: projectNode.data.root,
        sourceRoot: getProjectSourceRoot(projectNode.data),
        projectNode,
      }
    : // Edge-case: missing project node
      fallbackData;
};

const fixBabelConfigurationIfNeeded = (
  webpackConfig: Configuration,
  projectData: NxProjectData
): void => {
  if (!projectData.projectNode) return;

  const targets = projectData.projectNode.data.targets ?? {};
  const isUsingBabelUpwardRootMode = Object.keys(targets).find((k) => {
    const targetConfig = targets[k];
    return (
      targetConfig.executor === '@nx/webpack:webpack' &&
      targetConfig.options?.babelUpwardRootMode
    );
  });

  if (isUsingBabelUpwardRootMode) return;

  let babelrcPath: string | undefined;
  for (const ext of ['', '.json', '.js', '.cjs', '.mjs', '.cts']) {
    const candidate = join(
      projectData.workspaceRoot,
      projectData.projectRoot,
      `.babelrc${ext}`
    );
    if (existsSync(candidate)) {
      babelrcPath = candidate;
      break;
    }
  }

  // Unexpected setup, skip.
  if (!babelrcPath) return;

  let babelRuleOptions: string | Record<string, unknown> | undefined;
  for (const rule of webpackConfig.module?.rules ?? []) {
    if (typeof rule === 'string') continue;
    if (!rule || !Array.isArray(rule.use)) continue;
    for (const item of rule.use) {
      if (
        item &&
        typeof item === 'object' &&
        item.loader?.includes('babel-loader')
      ) {
        babelRuleOptions = item.options;
        break;
      }
    }
  }

  if (babelRuleOptions && typeof babelRuleOptions === 'object') {
    babelRuleOptions.configFile = babelrcPath;
  }
};

export const webpack = async (
  storybookWebpackConfig: Configuration = {},
  options: any
): Promise<Configuration> => {
  logger.info(
    '=> Loading Nx React Storybook Addon from "@nx/react/plugins/storybook"'
  );
  // In case anyone is missing dep and did not run migrations.
  // See: https://github.com/nrwl/nx/issues/14455
  try {
    require.resolve('@nx/webpack');
  } catch {
    throw new Error(
      `'@nx/webpack' package is not installed. Install it and try again.`
    );
  }

  const projectData = await getProjectData(options);
  const tsconfigPath = existsSync(
    join(projectData.projectRoot, 'tsconfig.storybook.json')
  )
    ? join(projectData.projectRoot, 'tsconfig.storybook.json')
    : join(projectData.projectRoot, 'tsconfig.json');
  // The 'tsconfig.json' is mainly for the cypress test to be able to run
  // because it will look into the cypress project dir and it will not find tsconfig.storybook.json

  fixBabelConfigurationIfNeeded(storybookWebpackConfig, projectData);

  if (!projectData.projectNode) {
    throw new Error('Unable to find the Nx project for this Storybook.');
  }

  const builderOptions: NormalizedWebpackExecutorOptions = {
    ...options,
    root: projectData.workspaceRoot,
    projectRoot: projectData.projectRoot,
    sourceRoot: getProjectSourceRoot(projectData.projectNode.data),
    fileReplacements: [],
    sourceMap: true,
    styles: options.styles ?? [],
    optimization: {},
    tsConfig: tsconfigPath,
    extractCss: storybookWebpackConfig.mode === 'production',
    target: 'web',
  };

  const finalConfig: Configuration = {};
  const configOptions = {
    ...builderOptions,
    projectName: undefined,
    targetName: undefined,
    configurationName: undefined,
    projectGraph: undefined,
  };
  applyBaseConfig(
    {
      ...configOptions,
      assets: builderOptions.assets ?? [],
      skipTypeChecking: true,
    },
    finalConfig
  );
  applyWebConfig(configOptions, finalConfig);
  applyReactConfig({}, finalConfig);

  return {
    ...storybookWebpackConfig,
    module: {
      ...storybookWebpackConfig.module,
      rules: [
        ...(storybookWebpackConfig.module?.rules ?? []),
        ...(finalConfig.module?.rules ?? []),
      ],
    },
    resolve: {
      ...storybookWebpackConfig.resolve,
      fallback: {
        ...storybookWebpackConfig.resolve?.fallback,
        // Next.js and other React frameworks may have server-code that uses these modules.
        // They are not meant for client-side components so skip the fallbacks.
        assert: false,
        path: false,
        util: false,
      },
      plugins: mergePlugins(
        ...((storybookWebpackConfig.resolve?.plugins ??
          []) as ResolvePluginInstance[]),
        ...((finalConfig.resolve
          ?.plugins as unknown as ResolvePluginInstance[]) ?? [])
      ) as ResolvePluginInstance[],
    },
    plugins: mergePlugins(
      new DefinePlugin(
        getClientEnvironment(storybookWebpackConfig.mode).stringified
      ),
      ...((storybookWebpackConfig.plugins as WebpackPluginInstance[]) ?? []),
      ...((finalConfig.plugins as WebpackPluginInstance[]) ?? [])
    ) as WebpackPluginInstance[],
  };
};
