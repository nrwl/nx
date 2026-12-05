import * as path from 'path';
import type {
  Configuration,
  EntryObject,
  WebpackOptionsNormalized,
  WebpackPluginInstance,
} from 'webpack';
import { getRootTsConfigPath } from '@nx/js';

import { StatsJsonPlugin } from '../../stats-json-plugin';
import { GeneratePackageJsonPlugin } from '../../generate-package-json-plugin';
import { getOutputHashFormat } from '../../../utils/hash-format';
import { NxTsconfigPathsWebpackPlugin } from '../../nx-typescript-webpack-plugin/nx-tsconfig-paths-webpack-plugin';
import { getTerserEcmaVersion } from './get-terser-ecma-version';
import { createLoaderFromCompiler } from './compiler-loaders';
import { ApplyConfigOptions } from '../nx-app-webpack-plugin-options';
import { isUsingTsSolutionSetup } from '@nx/js/internal';
import { getNonBuildableLibs } from './utils';
import { ExecutorContext } from '@nx/devkit';

const IGNORED_WEBPACK_WARNINGS = [
  /The comment file/i,
  /could not find any license/i,
];

const extensionAlias = {
  '.js': ['.ts', '.tsx', '.js', '.jsx'],
  '.mjs': ['.mts', '.mjs'],
  '.cjs': ['.cts', '.cjs'],
  '.jsx': ['.tsx', '.jsx'],
};
const extensions = ['.ts', '.tsx', '.mjs', '.js', '.jsx'];
const mainFields = ['module', 'main'];

/**
 * `withNx` builds a raw config that webpack validates, and only the boolean is
 * schema-valid before 5.110. `NxAppWebpackPlugin` instead mutates options that
 * are already normalized, which 5.110 fills by setting `.javascript` on
 * `minimize`, so a boolean throws there.
 */
function setMinimizeValue(
  optimization: NonNullable<Configuration['optimization']>,
  shouldMinify: boolean,
  configIsNormalized: boolean
): void {
  if (!shouldMinify) {
    optimization.minimize = false;
    return;
  }
  if (configIsNormalized) {
    optimization.minimize = {};
    return;
  }
  optimization.minimize = true;
}

export function applyBaseConfig(
  options: ApplyConfigOptions,
  config: Partial<WebpackOptionsNormalized | Configuration> = {},
  {
    useNormalizedEntry,
  }: {
    // webpack.Configuration allows arrays to be set on a single entry
    // webpack then normalizes them to { import: "..." } objects
    // This option allows use to preserve existing composePlugins behavior where entry.main is an array.
    useNormalizedEntry?: boolean;
  } = {}
): void {
  // Defaults that was applied from executor schema previously.
  options.compiler ??= 'babel';
  options.externalDependencies ??= 'all';
  options.fileReplacements ??= [];
  options.memoryLimit ??= 2048;
  options.transformers ??= [];

  applyNxIndependentConfig(options, config, !!useNormalizedEntry);

  // Some of the options only work during actual tasks, not when reading the webpack config during CreateNodes.
  if (global.NX_GRAPH_CREATION) return;

  applyNxDependentConfig(options, config, { useNormalizedEntry });
}

function applyNxIndependentConfig(
  options: ApplyConfigOptions,
  config: Partial<WebpackOptionsNormalized | Configuration>,
  configIsNormalized: boolean
): void {
  const TerserPlugin =
    require('terser-webpack-plugin') as typeof import('terser-webpack-plugin');

  const hashFormat = getOutputHashFormat(options.outputHashing as string);
  config.context = path.join(options.root, options.projectRoot);
  config.target ??= options.target;
  config.node = false;
  config.mode =
    // When the target is Node avoid any optimizations, such as replacing `process.env.NODE_ENV` with build time value.
    config.target === 'node'
      ? 'none'
      : // Otherwise, make sure it matches `process.env.NODE_ENV`.
        // When mode is development or production, webpack will automatically
        // configure DefinePlugin to replace `process.env.NODE_ENV` with the
        // build-time value. Thus, we need to make sure it's the same value to
        // avoid conflicts.
        //
        // When the NODE_ENV is something else (e.g. test), then set it to none
        // to prevent extra behavior from webpack.
        process.env.NODE_ENV === 'development' ||
          process.env.NODE_ENV === 'production'
        ? (process.env.NODE_ENV as 'development' | 'production')
        : 'none';
  // When target is Node, the Webpack mode will be set to 'none' which disables in memory caching and causes a full rebuild on every change.
  // So to mitigate this we enable in memory caching when target is Node and in watch mode.
  config.cache =
    'cache' in options
      ? options.cache
      : options.target === 'node' && options.watch
        ? { type: 'memory' }
        : undefined;

  config.devtool =
    options.sourceMap === true ? 'source-map' : options.sourceMap;

  config.output = {
    ...config.output,
    libraryTarget: (() => {
      const existingOutputConfig = config.output as Configuration['output'];
      const existingLibraryTarget = existingOutputConfig?.libraryTarget;
      const existingLibraryType =
        typeof existingOutputConfig?.library === 'object' &&
        'type' in existingOutputConfig?.library
          ? existingOutputConfig?.library?.type
          : undefined;

      // If user is using modern library.type, don't set the deprecated libraryTarget
      if (existingLibraryType !== undefined) {
        return undefined;
      }

      // If user has set libraryTarget explicitly, use it
      if (existingLibraryTarget !== undefined) {
        return existingLibraryTarget;
      }

      // Set defaults based on target when user hasn't configured anything
      if (options.target === 'node') return 'commonjs';
      if (options.target === 'async-node') return 'commonjs-module';
      return undefined;
    })(),
    path:
      config.output?.path ??
      (options.outputPath
        ? // If path is relative, it is relative from project root (aka cwd).
          // Otherwise, it is relative to workspace root (legacy behavior).
          options.outputPath.startsWith('.')
          ? path.join(options.root, options.projectRoot, options.outputPath)
          : path.join(options.root, options.outputPath)
        : undefined),
    filename:
      config.output?.filename ??
      (options.outputHashing ? `[name]${hashFormat.script}.js` : '[name].js'),
    chunkFilename:
      config.output?.chunkFilename ??
      (options.outputHashing ? `[name]${hashFormat.chunk}.js` : '[name].js'),
    hashFunction: config.output?.hashFunction ?? 'xxhash64',
    // Disabled for performance
    pathinfo: config.output?.pathinfo ?? false,
    // Use CJS for Node since it has the widest support.
    scriptType:
      config.output?.scriptType ??
      (options.target === 'node' ? undefined : 'module'),
  };

  config.watch = options.watch;

  config.watchOptions = {
    poll: options.poll,
  };

  config.profile = options.statsJson;

  config.performance = {
    ...config.performance,
    hints: false,
  };

  config.experiments = { ...config.experiments, cacheUnaffected: true };

  config.ignoreWarnings = [
    (x) =>
      IGNORED_WEBPACK_WARNINGS.some((r) =>
        typeof x === 'string' ? r.test(x) : r.test(x.message)
      ),
    ...(config.ignoreWarnings ?? []),
  ];

  const shouldMinify =
    typeof options.optimization === 'object'
      ? !!options.optimization.scripts
      : !!options.optimization;

  config.optimization = {
    ...config.optimization,
    sideEffects: true,
    minimizer: [
      options.compiler !== 'swc'
        ? new TerserPlugin({
            parallel: true,
            terserOptions: {
              keep_classnames: true,
              ecma: getTerserEcmaVersion(
                path.join(options.root, options.projectRoot)
              ),
              safari10: true,
              format: {
                ascii_only: true,
                comments: false,
                webkit: true,
              },
            },
            extractComments: false,
          })
        : new TerserPlugin({
            minify: TerserPlugin.swcMinify,
            // terser-webpack-plugin 5.6+ forwards `extractComments` into swc's
            // minify options, which rejects it as an unknown field. Disable it
            // like the babel branch does above.
            extractComments: false,
            // `terserOptions` options will be passed to `swc`
            terserOptions: {
              module: true,
              mangle: false,
            },
          }),
    ],
    runtimeChunk: false,
    concatenateModules: true,
  };

  setMinimizeValue(config.optimization, shouldMinify, configIsNormalized);

  config.stats = {
    hash: true,
    timings: false,
    cached: false,
    cachedAssets: false,
    modules: false,
    warnings: true,
    errors: true,
    colors: !options.verbose && !options.statsJson,
    chunks: !!options.verbose,
    assets: !!options.verbose,
    chunkOrigins: !!options.verbose,
    chunkModules: !!options.verbose,
    children: !!options.verbose,
    reasons: !!options.verbose,
    version: !!options.verbose,
    errorDetails: !!options.verbose,
    moduleTrace: !!options.verbose,
    usedExports: !!options.verbose,
  };

  /**
   * Initialize properties that get set when webpack is used during task execution.
   * These properties may be used by consumers who expect them to not be undefined.
   *
   * When @nx/webpack/plugin resolves the config, it is not during a task, and therefore
   * these values are not set, which can lead to errors being thrown when reading
   * the webpack options from the resolved file.
   */
  config.entry ??= {};
  config.resolve ??= {};
  config.module ??= {};
  config.plugins ??= [];
  config.externals ??= [];
}

function applyNxDependentConfig(
  options: ApplyConfigOptions,
  config: Partial<WebpackOptionsNormalized | Configuration>,
  { useNormalizedEntry }: { useNormalizedEntry?: boolean } = {}
): void {
  const { ProgressPlugin } = require('webpack') as typeof import('webpack');
  const { LicenseWebpackPlugin } =
    require('license-webpack-plugin') as typeof import('license-webpack-plugin');
  const CopyWebpackPlugin =
    require('copy-webpack-plugin') as typeof import('copy-webpack-plugin');
  const nodeExternals =
    require('webpack-node-externals') as typeof import('webpack-node-externals');

  const tsConfigOption = options.tsConfig ?? getRootTsConfigPath();
  // Resolve a relative tsConfig against the workspace root once, so every
  // consumer (type checker, tsconfig paths, package.json generation) reads
  // the same file regardless of the process working directory.
  const tsConfig = path.isAbsolute(tsConfigOption)
    ? tsConfigOption
    : path.join(options.root, tsConfigOption);
  const plugins: WebpackPluginInstance[] = [];

  const executorContext: Partial<ExecutorContext> = {
    projectName: options.projectName,
    targetName: options.targetName,
    projectGraph: options.projectGraph,
    configurationName: options.configurationName,
    root: options.root,
  };

  const isUsingTsSolution = isUsingTsSolutionSetup();
  options.useTsconfigPaths ??= !isUsingTsSolution;

  // If the project is using ts solutions setup, the paths are not in tsconfig and we should not use the plugin's paths.
  if (options.useTsconfigPaths) {
    plugins.push(
      new NxTsconfigPathsWebpackPlugin({
        ...options,
        tsConfig: tsConfig ?? undefined,
      })
    );
  }

  // Normalize typeCheckOptions from deprecated skipTypeChecking for backward compatibility
  const defaultTypeCheckOptions = { async: true };

  let typeCheckOptions: boolean | { async: boolean };
  if (options.typeCheckOptions !== undefined) {
    if (options.typeCheckOptions === true) {
      typeCheckOptions = defaultTypeCheckOptions;
    } else if (options.typeCheckOptions === false) {
      typeCheckOptions = false;
    } else {
      typeCheckOptions = options.typeCheckOptions;
    }
  } else if (options.skipTypeChecking) {
    typeCheckOptions = false;
  } else {
    typeCheckOptions = defaultTypeCheckOptions;
  }

  // New TS Solution already has a typecheck target but allow it to run during serve
  const shouldTypeCheck =
    typeCheckOptions !== false &&
    (!isUsingTsSolution || process.env['WEBPACK_SERVE']);

  if (shouldTypeCheck) {
    if (tsConfig === null) {
      throw new Error(
        `Missing "tsConfig" option. Set this option in your Nx webpack plugin.`
      );
    }
    const ForkTsCheckerWebpackPlugin = require('fork-ts-checker-webpack-plugin');
    plugins.push(
      new ForkTsCheckerWebpackPlugin({
        ...typeCheckOptions,
        typescript: {
          configFile: tsConfig,
          memoryLimit: options.memoryLimit || 2018,
        },
      })
    );
  }
  const entries: Array<{ name: string; import: string[] }> = [];

  if (options.main) {
    const mainEntry = options.outputFileName
      ? path.parse(options.outputFileName).name
      : 'main';
    entries.push({
      name: mainEntry,
      import: [path.resolve(options.root, options.main)],
    });
  }

  if (options.additionalEntryPoints) {
    for (const { entryName, entryPath } of options.additionalEntryPoints) {
      entries.push({
        name: entryName,
        import: [path.resolve(options.root, entryPath)],
      });
    }
  }

  if (options.polyfills) {
    entries.push({
      name: 'polyfills',
      import: [path.resolve(options.root, options.polyfills)],
    });
  }

  const configEntry = (config.entry ??= {}) as EntryObject;
  entries.forEach((entry) => {
    if (useNormalizedEntry) {
      configEntry[entry.name] = { import: entry.import };
    } else {
      configEntry[entry.name] = entry.import;
    }
  });

  if (options.progress) {
    plugins.push(new ProgressPlugin({ profile: options.verbose }));
  }

  if (options.extractLicenses) {
    plugins.push(
      new LicenseWebpackPlugin({
        stats: {
          warnings: false,
          errors: false,
        },
        perChunkOutput: false,
        outputFilename: `3rdpartylicenses.txt`,
      }) as unknown as WebpackPluginInstance
    );
  }

  if (Array.isArray(options.assets) && options.assets.length > 0) {
    plugins.push(
      new CopyWebpackPlugin({
        patterns: options.assets.map((asset) => {
          return {
            context: asset.input,
            // Now we remove starting slash to make Webpack place it from the output root.
            to: asset.output,
            from: asset.glob,
            globOptions: {
              ignore: [
                '.gitkeep',
                '**/.DS_Store',
                '**/Thumbs.db',
                ...(asset.ignore ?? []),
              ],
              dot: true,
            },
            noErrorOnMissing: true,
          };
        }),
      })
    );
  }
  if (options.generatePackageJson && executorContext) {
    const { projectName, targetName, projectGraph } = options;
    if (!projectName || !targetName || !projectGraph) {
      throw new Error(
        'Generating a package.json requires a project graph, project name and target name.'
      );
    }
    plugins.push(
      new GeneratePackageJsonPlugin({
        ...options,
        projectName,
        targetName,
        projectGraph,
        tsConfig,
      })
    );
  }

  if (options.statsJson) {
    plugins.push(new StatsJsonPlugin());
  }

  const externals =
    options.mergeExternals && Array.isArray(config.externals)
      ? [...config.externals]
      : [];
  if (options.target === 'node' && options.externalDependencies === 'all') {
    const modulesDir = `${options.root}/node_modules`;

    const graph = options.projectGraph;
    const projectName = options.projectName;

    // Collect non-buildable TS project references so that they are bundled
    // in the final output. This is needed for projects that are not buildable
    // but are referenced by buildable projects.

    const nonBuildableWorkspaceLibs = isUsingTsSolution
      ? getNonBuildableLibs(graph, projectName)
      : [];

    externals.push(
      nodeExternals({ modulesDir, allowlist: nonBuildableWorkspaceLibs })
    );
  } else if (Array.isArray(options.externalDependencies)) {
    const externalDependencies = options.externalDependencies;
    externals.push(function (ctx, callback: Function) {
      if (externalDependencies.includes(ctx.request)) {
        // not bundled
        return callback(null, `commonjs ${ctx.request}`);
      }
      // bundled
      callback();
    });
  }

  config.resolve = {
    ...config.resolve,
    extensions: [...(config?.resolve?.extensions ?? []), ...extensions],
    extensionAlias: {
      ...(config.resolve?.extensionAlias ?? {}),
      ...extensionAlias,
    },
    alias: {
      ...(config.resolve?.alias ?? {}),
      ...(options.fileReplacements?.reduce(
        (aliases, replacement) => ({
          ...aliases,
          [replacement.replace]: replacement.with,
        }),
        {}
      ) ?? {}),
    },
    mainFields: config.resolve?.mainFields ?? mainFields,
  };

  config.externals = externals;

  config.module = {
    ...config.module,
    // Enabled for performance
    unsafeCache: true,
    rules: [
      ...(config?.module?.rules ?? []),
      options.sourceMap && {
        test: /\.js$/,
        enforce: 'pre' as const,
        loader: require.resolve('source-map-loader'),
      },
      {
        // There's an issue resolving paths without fully specified extensions
        // See: https://github.com/graphql/graphql-js/issues/2721
        // TODO(jack): Add a flag to turn this option on like Next.js does via experimental flag.
        // See: https://github.com/vercel/next.js/pull/29880
        test: /\.m?jsx?$/,
        resolve: {
          fullySpecified: false,
        },
      },
      // There's an issue when using buildable libs and .js files (instead of .ts files),
      // where the wrong type is used (commonjs vs esm) resulting in export-imports throwing errors.
      // See: https://github.com/nrwl/nx/issues/10990
      {
        test: /\.js$/,
        type: 'javascript/auto',
      },
      createLoaderFromCompiler(options),
    ].filter((r) => !!r),
  };

  config.plugins ??= [];
  config.plugins.push(...plugins);
}
