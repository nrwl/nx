import { AsyncLocalStorage } from 'node:async_hooks';
import { normalizePath } from '@nx/devkit/utils';
import { parseTargetString, type Target } from '@nx/devkit/executors';
import { readCachedProjectGraph } from '@nx/devkit/project-graph';
import { workspaceRoot } from '@nx/devkit/workspace';
import { getProjectSourceRoot } from '@nx/js/internal';
import { statSync } from 'fs';
import { basename, dirname, join, parse, relative, resolve } from 'path';
import {
  AssetGlobPattern,
  FileReplacement,
  NormalizedNxAppWebpackPluginOptions,
  NxAppWebpackPluginOptions,
} from '../nx-app-webpack-plugin-options';

export const webpackExecutorContext = new AsyncLocalStorage<{
  options: Partial<NxAppWebpackPluginOptions>;
  target: Target;
}>();

export function normalizeOptions(
  options: NxAppWebpackPluginOptions
): NormalizedNxAppWebpackPluginOptions {
  const combinedPluginAndMaybeExecutorOptions: Partial<NormalizedNxAppWebpackPluginOptions> =
    {};
  const isProd = process.env.NODE_ENV === 'production';
  // Since this is invoked by the executor, the graph has already been created and cached.
  const projectGraph = readCachedProjectGraph();

  const executorContext = webpackExecutorContext.getStore();
  const taskDetailsFromBuildTarget =
    executorContext?.target ??
    (process.env.NX_BUILD_TARGET
      ? parseTargetString(process.env.NX_BUILD_TARGET, projectGraph)
      : undefined);
  const projectName = taskDetailsFromBuildTarget
    ? taskDetailsFromBuildTarget.project
    : process.env.NX_TASK_TARGET_PROJECT;
  const targetName = taskDetailsFromBuildTarget
    ? taskDetailsFromBuildTarget.target
    : process.env.NX_TASK_TARGET_TARGET;
  const configurationName = taskDetailsFromBuildTarget
    ? taskDetailsFromBuildTarget.configuration
    : process.env.NX_TASK_TARGET_CONFIGURATION;

  if (projectName === undefined || targetName === undefined) {
    throw new Error(
      'Cannot determine the project and target the Nx webpack plugin runs for.'
    );
  }
  const projectNode = projectGraph.nodes[projectName];
  const targetConfig = projectNode.data.targets?.[targetName];
  if (!targetConfig) {
    throw new Error(
      `Cannot find target "${targetName}" for project "${projectName}".`
    );
  }

  normalizeRelativePaths(projectNode.data.root, options);

  // Merge options from `@nx/webpack:webpack` into plugin options.
  // Options from `@nx/webpack:webpack` take precedence.
  const targetOptions = {
    ...targetConfig.options,
    ...(configurationName
      ? targetConfig.configurations?.[configurationName]
      : undefined),
  };
  Object.assign(combinedPluginAndMaybeExecutorOptions, options, targetOptions);

  const executorOptions = executorContext?.options;
  Object.assign(
    combinedPluginAndMaybeExecutorOptions,
    Object.fromEntries(
      Object.entries(executorOptions ?? {}).filter(
        ([key, value]) =>
          value !== undefined && !isExecutorSchemaDefault(key, value)
      )
    )
  );

  const sourceRoot = getProjectSourceRoot(projectNode.data);

  if (!combinedPluginAndMaybeExecutorOptions.main) {
    throw new Error(
      `Missing "main" option for the entry file. Set this option in your Nx webpack plugin.`
    );
  }

  return {
    ...combinedPluginAndMaybeExecutorOptions,
    assets: combinedPluginAndMaybeExecutorOptions.assets
      ? normalizeAssets(
          combinedPluginAndMaybeExecutorOptions.assets,
          workspaceRoot,
          sourceRoot,
          projectNode.data.root,
          executorOptions?.assets === undefined
        )
      : [],
    baseHref: combinedPluginAndMaybeExecutorOptions.baseHref ?? '/',
    buildLibsFromSource:
      combinedPluginAndMaybeExecutorOptions.buildLibsFromSource ?? true,
    commonChunk: combinedPluginAndMaybeExecutorOptions.commonChunk ?? true,
    compiler: combinedPluginAndMaybeExecutorOptions.compiler ?? 'babel',
    configurationName,
    extractCss: combinedPluginAndMaybeExecutorOptions.extractCss ?? true,
    fileReplacements: normalizeFileReplacements(
      workspaceRoot,
      combinedPluginAndMaybeExecutorOptions.fileReplacements
    ),
    generateIndexHtml:
      combinedPluginAndMaybeExecutorOptions.generateIndexHtml ?? true,
    main: combinedPluginAndMaybeExecutorOptions.main,
    namedChunks: combinedPluginAndMaybeExecutorOptions.namedChunks ?? !isProd,
    optimization: combinedPluginAndMaybeExecutorOptions.optimization ?? isProd,
    outputFileName:
      combinedPluginAndMaybeExecutorOptions.outputFileName ?? 'main.js',
    outputHashing:
      combinedPluginAndMaybeExecutorOptions.outputHashing ??
      (isProd ? 'all' : 'none'),
    outputPath: combinedPluginAndMaybeExecutorOptions.outputPath,
    projectGraph,
    projectName,
    projectRoot: projectNode.data.root,
    root: workspaceRoot,
    runtimeChunk: combinedPluginAndMaybeExecutorOptions.runtimeChunk ?? true,
    scripts: combinedPluginAndMaybeExecutorOptions.scripts ?? [],
    sourceMap: combinedPluginAndMaybeExecutorOptions.sourceMap ?? !isProd,
    sourceRoot,
    styles: combinedPluginAndMaybeExecutorOptions.styles ?? [],
    target: combinedPluginAndMaybeExecutorOptions.target,
    targetName,
    vendorChunk: combinedPluginAndMaybeExecutorOptions.vendorChunk ?? !isProd,
  };
}

export function normalizeAssets(
  assets: any[],
  root: string,
  sourceRoot: string | undefined,
  projectRoot: string,
  resolveRelativePathsToProjectRoot = true
): AssetGlobPattern[] {
  return assets.map((asset) => {
    if (typeof asset === 'string') {
      const assetPath = normalizePath(asset);
      const resolvedAssetPath = resolve(root, assetPath);
      if (sourceRoot === undefined) {
        throw new TypeError(
          `Cannot resolve the ${resolvedAssetPath} asset path without a project source root.`
        );
      }
      const resolvedSourceRoot = resolve(root, sourceRoot);

      if (!resolvedAssetPath.startsWith(resolvedSourceRoot)) {
        throw new Error(
          `The ${resolvedAssetPath} asset path must start with the project source root: ${sourceRoot}`
        );
      }

      const isDirectory = statSync(resolvedAssetPath).isDirectory();
      const input = isDirectory
        ? resolvedAssetPath
        : dirname(resolvedAssetPath);
      const output = relative(resolvedSourceRoot, resolve(root, input));
      const glob = isDirectory ? '**/*' : basename(resolvedAssetPath);
      return {
        input,
        output,
        glob,
      };
    } else {
      if (asset.output.startsWith('..')) {
        throw new Error(
          'An asset cannot be written to a location outside of the output path.'
        );
      }

      const assetPath = normalizePath(asset.input);
      let resolvedAssetPath = resolve(root, assetPath);
      if (resolveRelativePathsToProjectRoot && asset.input.startsWith('.')) {
        const resolvedProjectRoot = resolve(root, projectRoot);
        resolvedAssetPath = resolve(resolvedProjectRoot, assetPath);
      }

      return {
        ...asset,
        input: resolvedAssetPath,
        // Now we remove starting slash to make Webpack place it from the output root.
        output: asset.output.replace(/^\//, ''),
      };
    }
  });
}

export function normalizeFileReplacements(
  root: string,
  fileReplacements: FileReplacement[] | undefined
): FileReplacement[] {
  return fileReplacements
    ? fileReplacements.map((fileReplacement) => ({
        replace: resolve(root, fileReplacement.replace),
        with: resolve(root, fileReplacement.with),
      }))
    : [];
}

function normalizeRelativePaths(
  projectRoot: string,
  options: NxAppWebpackPluginOptions
): void {
  for (const [fieldName, fieldValue] of Object.entries(options)) {
    if (isRelativePath(fieldValue)) {
      Object.assign(options, { [fieldName]: join(projectRoot, fieldValue) });
    } else if (fieldName === 'additionalEntryPoints') {
      for (let i = 0; i < fieldValue.length; i++) {
        const v = fieldValue[i];
        if (isRelativePath(v)) {
          fieldValue[i] = {
            entryName: parse(v).name,
            entryPath: join(projectRoot, v),
          };
        } else if (isRelativePath(v.entryPath)) {
          v.entryPath = join(projectRoot, v.entryPath);
        }
      }
    } else if (Array.isArray(fieldValue)) {
      for (let i = 0; i < fieldValue.length; i++) {
        if (isRelativePath(fieldValue[i])) {
          fieldValue[i] = join(projectRoot, fieldValue[i]);
        }
      }
    }
  }
}

// Executor-style callers pass options with the removed @nx/webpack:webpack
// schema defaults applied. Those defaults must not override the plugin's own
// options; target options still apply above.
const executorSchemaDefaults: Record<string, unknown> = {
  outputFileName: 'main.js',
  standardWebpackConfigFunction: false,
  buildLibsFromSource: true,
};

function isExecutorSchemaDefault(key: string, value: unknown): boolean {
  return key in executorSchemaDefaults && executorSchemaDefaults[key] === value;
}

function isRelativePath(val: unknown): boolean {
  return (
    typeof val === 'string' &&
    (val.startsWith('./') ||
      // Windows
      val.startsWith('.\\'))
  );
}
