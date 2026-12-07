import {
  augmentAppWithServiceWorker,
  checkBudgets,
  ThresholdSeverity,
} from '@angular/build/private';
import {
  buildAndAnalyze,
  createJavaScriptTransformer,
  createJavascriptTransformerCache,
  DiagnosticModes,
  disposeComponentStylesheetBundler,
  type JavaScriptTransformerAdapter,
  SourceFileCache,
  setupCompilationWithAngularCompilation,
  AngularCompilation,
  type JavascriptTransformerCache,
  type StylesheetMetafileInputs,
} from '@nx/angular-rspack-compiler';
import { workspaceRoot } from '@nx/devkit';
import {
  type Compilation,
  type Compiler,
  type RspackOptionsNormalized,
  type RspackPluginInstance,
  sources,
} from '@rspack/core';
import { parse, type ParseError } from 'jsonc-parser';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import {
  basename,
  dirname,
  join,
  normalize,
  relative,
  resolve,
} from 'node:path';
import {
  type I18nOptions,
  NG_RSPACK_SYMBOL_NAME,
  type NgRspackCompilation,
  type NormalizedAngularRspackPluginOptions,
} from '../models';
import { getLocaleBaseHref } from '../utils/get-locale-base-href';
import { addError, addWarning } from '../utils/rspack-diagnostics';
import { assertNever } from '../utils/misc-helpers';
import { rspackStatsLogger, statsErrorsToString } from '../utils/stats';
import { getStatsOptions } from '../config/config-utils/get-stats-options';

const PLUGIN_NAME = 'AngularRspackPlugin';

interface CliCacheConfig {
  enabled?: boolean;
  environment?: 'local' | 'ci' | 'all';
  path?: string;
}

function readWorkspaceCacheConfig(): CliCacheConfig | undefined {
  for (const configFile of ['angular.json', 'nx.json']) {
    const configPath = join(workspaceRoot, configFile);
    if (!existsSync(configPath)) {
      continue;
    }
    try {
      const errors: ParseError[] = [];
      const config = parse(readFileSync(configPath, 'utf-8'), errors, {
        allowTrailingComma: true,
      });
      if (
        errors.length === 0 &&
        config &&
        typeof config === 'object' &&
        config.cli &&
        typeof config.cli === 'object' &&
        config.cli.cache &&
        typeof config.cli.cache === 'object' &&
        !Array.isArray(config.cli.cache)
      ) {
        return config.cli.cache as CliCacheConfig;
      }
    } catch {
      // Ignore unreadable workspace config files and fall back to defaults.
    }
  }
  return undefined;
}

// A project-scoped directory under the Angular CLI cache directory, with an
// `angular-rspack` leaf so the state never collides with @angular/build's own
// cache for the same project.
function getPersistentCachePath(
  options: NormalizedAngularRspackPluginOptions
): string | undefined {
  // Skip disk caching in web containers, where it brings no benefit, costs
  // browser memory, and the lmdb-backed transformer cache is unsupported.
  if (process.versions.webcontainer) {
    return undefined;
  }

  const cacheConfig = readWorkspaceCacheConfig();
  if (cacheConfig?.enabled === false) {
    return undefined;
  }

  // Match Angular CLI's `cli.cache.environment` semantics: default to `'local'`
  // (disabled in CI, where fresh checkouts never reuse it).
  const ci = process.env['CI'];
  const isCI = ci === '1' || ci?.toLowerCase() === 'true';
  const environment =
    cacheConfig?.environment === 'ci' ||
    cacheConfig?.environment === 'all' ||
    cacheConfig?.environment === 'local'
      ? cacheConfig.environment
      : 'local';
  if ((environment === 'local' && isCI) || (environment === 'ci' && !isCI)) {
    return undefined;
  }

  // In Nx workspaces the project name scopes the cache. Outside them (plain
  // programmatic `createConfig` usage) there is no project graph to name the
  // project, so scope by the project root instead of skipping the cache.
  let projectScope = options.projectName;
  if (!projectScope) {
    const relativeRoot = relative(workspaceRoot, options.root);
    projectScope =
      relativeRoot && !relativeRoot.startsWith('..')
        ? relativeRoot.replace(/[\\/]/g, '-')
        : basename(options.root);
  }
  const configuredPath =
    typeof cacheConfig?.path === 'string' && cacheConfig.path.trim().length > 0
      ? cacheConfig.path.trim()
      : join('.angular', 'cache');
  const cacheBasePath = resolve(workspaceRoot, configuredPath);
  const { version } = createRequire(__filename)('@angular/build/package.json');
  return join(cacheBasePath, version, projectScope, 'angular-rspack');
}

export class AngularRspackPlugin implements RspackPluginInstance {
  #_options: NormalizedAngularRspackPluginOptions;
  #i18n: I18nOptions | undefined;
  #sourceFileCache: SourceFileCache;
  #persistentCachePath: string | undefined;
  #javascriptTransformer?: JavaScriptTransformerAdapter;
  #angularCompilation: AngularCompilation | undefined;
  #collectedStylesheetAssets: Array<{ path: string; text: string }> = [];
  // Latest bundled inputs per stylesheet, persisted across rebuilds since
  // only re-bundled stylesheets produce new results.
  #stylesheetMetafileInputsBySource = new Map<
    string,
    StylesheetMetafileInputs['inputs']
  >();
  #stylesheetMetafileInputs: StylesheetMetafileInputs['inputs'] = {};
  #collectedStylesheetMetafileInputs: StylesheetMetafileInputs[] = [];
  #useTypeScriptTranspilation = true;
  #resourceDependencies?: ReadonlyMap<string, readonly string[]>;
  #javascriptTransformerCache?: JavascriptTransformerCache;
  #diagnosticsPromise?: ReturnType<AngularCompilation['diagnoseFiles']>;
  #initializationError: string | undefined;
  #emitError: string | undefined;
  #setupWarnings: string[] = [];

  constructor(
    options: NormalizedAngularRspackPluginOptions,
    i18nOptions?: I18nOptions
  ) {
    this.#_options = options;
    this.#i18n = i18nOptions;
    this.#persistentCachePath = getPersistentCachePath(options);
    this.#sourceFileCache = new SourceFileCache(this.#persistentCachePath);
  }

  #getAngularCompilation(): AngularCompilation {
    if (!this.#angularCompilation) {
      throw new Error('The Angular compilation has not been set up.');
    }
    return this.#angularCompilation;
  }

  // Created on first use: its worker pool would otherwise start whenever the
  // config loads, including when the project graph reads it.
  #getJavascriptTransformer(): JavaScriptTransformerAdapter {
    if (!this.#javascriptTransformer) {
      if (this.#persistentCachePath) {
        this.#javascriptTransformerCache = createJavascriptTransformerCache(
          this.#persistentCachePath
        );
      }
      this.#javascriptTransformer = createJavaScriptTransformer(
        {
          /**
           * Matches https://github.com/angular/angular-cli/blob/33ed6e875e509ebbaa0cbdb57be9e932f9915dff/packages/angular/build/src/tools/esbuild/angular/compiler-plugin.ts#L89
           * where pluginOptions.sourcemap is set https://github.com/angular/angular-cli/blob/61d98fde122468978de9b17bd79761befdbf2fac/packages/angular/build/src/tools/esbuild/compiler-plugin-options.ts#L34
           */
          sourcemap: !!(
            this.#_options.sourceMap.scripts &&
            (this.#_options.sourceMap.hidden ? 'external' : true)
          ),
          thirdPartySourcemaps: this.#_options.sourceMap.vendor,
          advancedOptimizations: this.#_options.advancedOptimizations,
          jit: !this.#_options.aot,
        },
        this.#javascriptTransformerCache?.cache
      );
    }
    return this.#javascriptTransformer;
  }

  apply(compiler: Compiler) {
    const root = this.#_options.root;
    // Both of these are exclusive to each other - only one of them can be used at a time
    // But they will happen before the compiler is created - so we can use them to set up the parallel compilation once
    compiler.hooks.beforeRun.tapAsync(
      PLUGIN_NAME,
      async (compiler, callback) => {
        await this.setupCompilation(root, compiler.options.resolve);

        compiler.hooks.beforeCompile.tapAsync(
          PLUGIN_NAME,
          async (params, callback) => {
            await this.buildAndAnalyze();
            callback();
          }
        );

        callback();
      }
    );

    let currentWatchingModifiedFiles = new Set<string>();
    let watchRunInitialized = false;

    compiler.hooks.compilation.tap(PLUGIN_NAME + '_fileDeps', (compilation) => {
      currentWatchingModifiedFiles.forEach((file) => {
        compilation.fileDependencies.add(file);
      });
      if (this.#_options.hasServer) {
        // Server-only sources must invalidate the browser-owned Angular compilation.
        for (const file of this.#sourceFileCache.referencedFiles ?? []) {
          compilation.fileDependencies.add(normalize(file));
        }
      }
    });

    compiler.hooks.watchRun.tapAsync(
      PLUGIN_NAME,
      async (compiler, callback) => {
        if (!watchRunInitialized) {
          watchRunInitialized = true;
          compiler.hooks.beforeCompile.tapAsync(
            PLUGIN_NAME,
            async (params, callback) => {
              const watchingCompiler = compiler.watching?.compiler;
              const watchingModifiedFiles = new Set(
                watchingCompiler?.modifiedFiles
              );
              const removedFiles = new Set(watchingCompiler?.removedFiles);
              // Removed files invalidate the compilation like modified ones.
              const changedFiles = new Set([
                ...watchingModifiedFiles,
                ...removedFiles,
              ]);

              if (this.#angularCompilation) {
                // The worker-based compilation tracks modified files itself;
                // the in-process one takes them from the host options.
                await this.#angularCompilation.update?.(changedFiles);
                this.#sourceFileCache.invalidate(changedFiles);
                this.#sourceFileCache.prune(removedFiles);
                for (const file of changedFiles) {
                  // Inline styles are keyed `<file>?class=...`; drop those
                  // along with the file's own entry.
                  for (const key of this.#stylesheetMetafileInputsBySource.keys()) {
                    if (key === file || key.startsWith(`${file}?`)) {
                      this.#stylesheetMetafileInputsBySource.delete(key);
                    }
                  }
                }
              }
              await this.setupCompilation(
                root,
                compiler.options.resolve,
                changedFiles.size > 0 ? changedFiles : undefined,
                true
              );

              await this.buildAndAnalyze();

              // Update shared state for compilation hook
              currentWatchingModifiedFiles = watchingModifiedFiles;

              callback();
            }
          );
        }

        callback();
      }
    );

    compiler.hooks.thisCompilation.tap(PLUGIN_NAME, (compilation) => {
      // Surface a failed Angular compilation as a build error instead of an
      // exception that stalls the hooks chain. Watch builds recover on the
      // next rebuild's re-init.
      const angularCompilationError =
        this.#initializationError ?? this.#emitError;
      if (angularCompilationError) {
        addError(compilation, angularCompilationError);
      }

      // Setup warnings describe the one-time compilation setup; repeat them
      // while initialization keeps failing so they also land with the first
      // successful build, then keep rebuilds quiet.
      for (const setupWarning of this.#setupWarnings) {
        addWarning(compilation, setupWarning);
      }
      if (!this.#initializationError) {
        this.#setupWarnings = [];
      }

      compilation.hooks.processAssets.tap(
        {
          name: PLUGIN_NAME,
          stage: compiler.rspack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONS,
        },
        (assets) => {
          // Emit collected stylesheet assets
          if (this.#collectedStylesheetAssets.length > 0) {
            const { RawSource } = compiler.rspack.sources;

            for (const asset of this.#collectedStylesheetAssets) {
              // Normalize the asset path to ensure correct output location
              let assetPath = asset.path;

              // Extract just the media/filename part from the path
              const mediaMatch = assetPath.match(/media\/[^/]+$/);
              if (mediaMatch) {
                assetPath = mediaMatch[0];
              } else {
                // If not a media path, try to make it relative to the project root
                assetPath = assetPath.replace(/^\/+/, '');
                // Remove absolute path prefix if present
                const projectRootIndex = assetPath.lastIndexOf(
                  this.#_options.root
                );
                if (projectRootIndex >= 0) {
                  assetPath = assetPath.substring(
                    projectRootIndex + this.#_options.root.length + 1
                  );
                }
              }

              // Create the asset source
              const source = new RawSource(asset.text);

              // Emit the asset
              compilation.emitAsset(assetPath, source);
            }

            // Clear the collected assets after emission
            this.#collectedStylesheetAssets.length = 0;
          }

          for (const assetName in assets) {
            const asset = compilation.getAsset(assetName);
            if (!asset) {
              continue;
            }
            const assetHash = asset.info?.contenthash?.[0] ?? '';
            const assetNameWithoutHash = assetName.replace(`.${assetHash}`, '');
            if (assetNameWithoutHash !== 'main.js') {
              continue;
            }
            const originalSource = asset.source;
            let setLocaleContent = '';
            if (this.#i18n?.shouldInline) {
              // When inlining, a placeholder is used to allow the post-processing step to inject the $localize locale identifier.
              setLocaleContent +=
                '(globalThis.$localize ??= {}).locale = "___NG_LOCALE_INSERT___";\n';
            } else if (this.#i18n?.hasDefinedSourceLocale) {
              // If not inlining translations and source locale is defined, inject the locale specifier.
              setLocaleContent += `(globalThis.$localize ??= {}).locale = "${
                this.#i18n.sourceLocale
              }";\n`;
            }

            const concatLocaleSource = new sources.ConcatSource(
              setLocaleContent,
              originalSource
            );

            compilation.updateAsset(
              assetName,
              concatLocaleSource,
              (assetInfo) => assetInfo
            );
          }
        }
      );
    });

    compiler.hooks.emit.tapAsync(PLUGIN_NAME, async (compilation, callback) => {
      // Skip diagnostics when the Angular compilation failed to initialize:
      // there is no (or only stale) compilation state to diagnose and the
      // failure is already reported as a compilation error. After an emit
      // failure diagnostics still run since they usually carry the root
      // cause.
      try {
        if (!this.#initializationError) {
          const { errors, warnings } = await (this.#diagnosticsPromise ??
            this.#createDiagnosticsPromise());
          for (const error of errors ?? []) {
            compilation.errors.push({
              name: PLUGIN_NAME,
              message: error.text || '',
              file: error.location?.file,
              ...toRspackLocation(error.location),
              stack: error.text,
            });
          }
          for (const warning of warnings ?? []) {
            compilation.warnings.push({
              name: PLUGIN_NAME,
              message: warning.text || '',
              file: warning.location?.file,
              ...toRspackLocation(warning.location),
              stack: warning.text,
            });
          }
        }
      } catch (error) {
        // A diagnostics failure must not leave the loader callback pending
        // and hang the build. Surface it as a build error instead.
        addError(
          compilation,
          `Angular diagnostics failed.\n${formatError(error)}`
        );
      }

      callback();
    });

    // Store compilation reference for budget checking in done hook
    let currentEmitCompilation: Compilation | undefined;

    compiler.hooks.afterEmit.tap(PLUGIN_NAME, (compilation) => {
      currentEmitCompilation = compilation;
    });

    // Register done hook once - checks budgets using stored compilation
    compiler.hooks.done.tap(PLUGIN_NAME + '_budgets', (statsValue) => {
      if (!currentEmitCompilation) return;

      const budgets = this.#_options.budgets;
      const isPlatformServer = Array.isArray(compiler.options.target)
        ? compiler.options.target.some(
            (target) => target === 'node' || target == 'async-node'
          )
        : compiler.options.target === 'node' ||
          compiler.options.target === 'async-node';

      // Early exit - skip expensive toJson() when budgets not needed
      if (!budgets?.length || isPlatformServer) {
        return;
      }

      // Only serialize what's needed for budget checking
      const stats = statsValue.toJson({
        all: false,
        assets: true,
        chunks: true,
      });

      const budgetFailures = [...checkBudgets(budgets, stats)];
      for (const { severity, message } of budgetFailures) {
        switch (severity) {
          case ThresholdSeverity.Warning:
            addWarning(currentEmitCompilation, {
              message,
              name: PLUGIN_NAME,
              hideStack: true,
            });
            break;
          case ThresholdSeverity.Error:
            addError(currentEmitCompilation, {
              message,
              name: PLUGIN_NAME,
              hideStack: true,
            });
            break;
          default:
            assertNever(severity);
        }
      }
    });

    this.#applyBuildResultReporting(compiler, () => watchRunInitialized);

    // Dispose the shared component stylesheet bundler after a one-shot build so
    // its esbuild service (a child process and sockets, with @angular/build >=
    // 21.2.14) is released and `rspack build` can exit. Safe per-compiler: an
    // SSR build runs the server compiler after the browser one
    // (`dependencies: ['browser']`), never concurrently, and `setupCompilation`
    // lazily recreates the singleton if a later compiler needs it again. Watch
    // builds keep the bundler for incremental rebuilds and tear it down on
    // process shutdown instead.
    compiler.hooks.done.tapAsync(
      `${PLUGIN_NAME}_cleanup`,
      async (_stats, callback) => {
        if (!watchRunInitialized) {
          try {
            await disposeComponentStylesheetBundler();
          } catch {
            // Best-effort cleanup - never fail an otherwise successful build.
          }
        }
        callback();
      }
    );

    // Failed builds skip the done hook, so release the esbuild service here
    // too; disposing the bundler again after a one-shot build is a no-op.
    // The transformer closes only on shutdown: a per-build close would tear
    // down its worker pool on every watch rebuild.
    compiler.hooks.shutdown.tapAsync(
      `${PLUGIN_NAME}_cleanup`,
      async (callback) => {
        // Isolated per close so a failing one cannot skip the rest and leak
        // their resources (an unterminated compilation worker keeps the
        // process alive). Kept sequential: the transformer writes results
        // through the cache store, so its worker pool closes first.
        const closeSafely = async (close: () => unknown) => {
          try {
            await close();
          } catch {
            // Best-effort cleanup that must never fail the compiler teardown.
          }
        };
        await closeSafely(() => this.#javascriptTransformer?.close());
        await closeSafely(() => this.#javascriptTransformerCache?.close());
        // Terminates the worker of a worker-based compilation, which would
        // otherwise keep the process alive.
        await closeSafely(() => this.#angularCompilation?.close?.());
        await closeSafely(() => disposeComponentStylesheetBundler());
        callback();
      }
    );

    this.#applyJitResourceResolution(compiler);

    this.#exposeLoaderState(compiler);

    if (this.#_options.serviceWorker) {
      compiler.hooks.done.tapAsync(
        PLUGIN_NAME,
        async (compilation, callback) => {
          let providedLocales = this.#_options.localize;
          if (!providedLocales) {
            await augmentAppWithServiceWorker(
              this.#_options.root,
              workspaceRoot,
              this.#_options.outputPath.browser,
              this.#_options.baseHref ?? '/',
              this.#_options.ngswConfigPath
            );
          } else if (providedLocales && this.#i18n) {
            if (typeof providedLocales === 'string') {
              providedLocales = [providedLocales];
            } else if (typeof providedLocales === 'boolean') {
              providedLocales = Array.from(this.#i18n.inlineLocales);
            }
            for (const locale of providedLocales) {
              await augmentAppWithServiceWorker(
                this.#_options.root,
                workspaceRoot,
                join(
                  this.#_options.outputPath.browser,
                  this.#i18n.locales[locale]?.subPath ?? locale
                ),
                getLocaleBaseHref(
                  this.#i18n,
                  locale,
                  this.#_options.baseHref
                ) ??
                  this.#_options.baseHref ??
                  '/',
                this.#_options.ngswConfigPath
              );
            }
          }

          callback();
        }
      );
    }
  }

  /**
   * Wires a compiler to consume this plugin instance's compilation state
   * without running an Angular compilation of its own. The server compiler
   * of an SSR build runs after the browser compiler
   * (`dependencies: ['browser']`), whose program already includes the server
   * entry points, so its loaders read the emitted files straight from this
   * instance's caches.
   */
  applyToDependentCompiler(compiler: Compiler) {
    let watchRunInitialized = false;
    let currentWatchingModifiedFiles = new Set<string>();
    // Keeps modified files watched across rebuilds (same invariant as the
    // matching tap in apply()).
    compiler.hooks.compilation.tap(PLUGIN_NAME + '_fileDeps', (compilation) => {
      currentWatchingModifiedFiles.forEach((file) => {
        compilation.fileDependencies.add(file);
      });
    });
    compiler.hooks.watchRun.tap(PLUGIN_NAME, (watchRunCompiler) => {
      watchRunInitialized = true;
      currentWatchingModifiedFiles = new Set(
        watchRunCompiler.watching?.compiler?.modifiedFiles
      );
    });

    // Surface a failed Angular compilation on this compiler too; its loaders
    // emit empty modules in that case.
    compiler.hooks.thisCompilation.tap(PLUGIN_NAME, (compilation) => {
      const angularCompilationError =
        this.#initializationError ?? this.#emitError;
      if (angularCompilationError) {
        addError(compilation, angularCompilationError);
      }
    });

    this.#applyBuildResultReporting(compiler, () => watchRunInitialized);

    this.#applyJitResourceResolution(compiler);

    this.#exposeLoaderState(compiler);
  }

  // Fails the seal of an errored one-shot build and logs the compiler's
  // stats; watch builds stay alive and recover on the next rebuild.
  #applyBuildResultReporting(compiler: Compiler, isWatchRun: () => boolean) {
    compiler.hooks.thisCompilation.tap(PLUGIN_NAME, (compilation) => {
      // Handle errors thrown by loaders that prevent sealing (but ignore for watch mode)
      compilation.hooks.afterSeal.tapAsync(PLUGIN_NAME, (callback) => {
        if (!isWatchRun() && compilation.errors.length > 0) {
          const stats = compilation.getStats();
          const compilationError = statsErrorsToString(
            stats.toJson(),
            getStatsOptions(this.#_options.verbose)
          );
          callback(new Error(compilationError));
        } else {
          callback();
        }
      });
    });

    compiler.hooks.afterDone.tap(PLUGIN_NAME, (stats) => {
      // Despite the typings, stats is undefined when the run fails before
      // producing stats (e.g. the afterSeal hook above fails the seal for a
      // build with errors). Rspack reports that failure itself.
      if (!stats) {
        return;
      }

      // Get stats options - merge defaults with user's config if provided
      const configStats = compiler.options.stats;
      const defaultStatsOptions = getStatsOptions(this.#_options.verbose);
      const statsOptions =
        typeof configStats === 'object' && configStats !== null
          ? { ...defaultStatsOptions, ...configStats }
          : defaultStatsOptions;

      rspackStatsLogger(stats, statsOptions);
      // Don't forcibly exit the process with errors when in watch mode
      if (!isWatchRun() && stats.hasErrors()) {
        process.exit(1);
      }
    });
  }

  #applyJitResourceResolution(compiler: Compiler) {
    compiler.hooks.normalModuleFactory.tap(
      PLUGIN_NAME,
      (normalModuleFactory) => {
        normalModuleFactory.hooks.beforeResolve.tap(PLUGIN_NAME, (data) => {
          if (data.request.startsWith('angular:jit:')) {
            const path = data.request.split(';')[1];
            data.request = `${normalize(
              resolve(dirname(data.contextInfo.issuer), path)
            )}?raw`;
          }
        });
      }
    );
  }

  #exposeLoaderState(compiler: Compiler) {
    compiler.hooks.compilation.tap(PLUGIN_NAME, (compilation) => {
      (compilation as NgRspackCompilation)[NG_RSPACK_SYMBOL_NAME] = () => ({
        javascriptTransformer: this.#getJavascriptTransformer(),
        typescriptFileCache: this.#sourceFileCache.typeScriptFileCache,
        babelFileCache: this.#sourceFileCache.babelFileCache,
        useTypeScriptTranspilation: this.#useTypeScriptTranspilation,
        angularCompilationFailed:
          this.#initializationError !== undefined ||
          this.#emitError !== undefined,
        stylesheetMetafileInputs: this.#stylesheetMetafileInputs,
        resourceDependencies: this.#resourceDependencies,
        i18n: this.#i18n,
      });
    });
  }

  private async setupCompilation(
    root: string,
    resolve: RspackOptionsNormalized['resolve'],
    modifiedFiles?: Set<string>,
    watch = false
  ) {
    this.#initializationError = undefined;
    this.#emitError = undefined;
    const tsConfig = resolve.tsConfig;
    const tsconfigPath = tsConfig
      ? typeof tsConfig === 'string'
        ? tsConfig
        : tsConfig.configFile
      : this.#_options.tsConfig;
    const isInitialSetup = this.#angularCompilation === undefined;
    try {
      const result = await setupCompilationWithAngularCompilation(
        {
          source: {
            tsconfigPath: tsconfigPath,
          },
        },
        {
          root,
          aot: this.#_options.aot,
          tsConfig: tsconfigPath,
          inlineStyleLanguage: this.#_options.inlineStyleLanguage,
          fileReplacements: this.#_options.fileReplacements,
          useTsProjectReferences: this.#_options.useTsProjectReferences,
          hasServer: this.#_options.hasServer,
          includePaths: this.#_options.stylePreprocessorOptions?.includePaths,
          sass: this.#_options.stylePreprocessorOptions?.sass,
          watch,
          sourceMap: this.#_options.sourceMap.scripts,
          minifyStyles: this.#_options.optimization.styles.minify,
          preserveSymlinks: this.#_options.preserveSymlinks,
          // '...' splices rspack's default conditions back in; the rest are
          // the bundler's custom conditions the program must match.
          customConditions: resolve.conditionNames?.filter((c) => c !== '...'),
        },
        this.#sourceFileCache,
        this.#angularCompilation,
        modifiedFiles
      );
      this.#angularCompilation = result.angularCompilation;
      this.#collectedStylesheetAssets = result.collectedStylesheetAssets;
      this.#collectedStylesheetMetafileInputs =
        result.collectedStylesheetMetafileInputs ?? [];
      this.#useTypeScriptTranspilation =
        result.useTypeScriptTranspilation ?? true;
      this.#resourceDependencies = result.resourceDependencies;
      if (isInitialSetup) {
        this.#setupWarnings = result.setupWarnings ?? [];
      }
    } catch (error) {
      if (isInitialSetup) {
        this.#setupWarnings =
          (error as { setupWarnings?: string[] } | null)?.setupWarnings ?? [];
      }
      this.#initializationError = `Angular compilation initialization failed.\n${formatError(
        error
      )}`;
    }
  }

  // Starts diagnostics collection for this build.
  #createDiagnosticsPromise(): ReturnType<AngularCompilation['diagnoseFiles']> {
    const angularCompilation = this.#getAngularCompilation();
    if (!this.#_options.skipTypeChecking) {
      return angularCompilation.diagnoseFiles(DiagnosticModes.All);
    }

    // Surface everything except Semantic (type-checking) diagnostics.
    const surfacedDiagnostics = angularCompilation.diagnoseFiles(
      (DiagnosticModes.All & ~DiagnosticModes.Semantic) as DiagnosticModes
    );

    // Angular records state needed for incremental emission during semantic diagnostics.
    // Start both calls together, but discard the semantic result or rejection.
    const silentSemanticWarmup = angularCompilation
      .diagnoseFiles(DiagnosticModes.Semantic)
      .then(
        () => undefined,
        () => undefined
      );

    return Promise.all([surfacedDiagnostics, silentSemanticWarmup]).then(
      ([result]) => result
    );
  }

  private async buildAndAnalyze() {
    this.#diagnosticsPromise = undefined;
    if (this.#initializationError) {
      return;
    }
    try {
      await buildAndAnalyze(
        this.#getAngularCompilation(),
        this.#sourceFileCache.typeScriptFileCache,
        this.#getJavascriptTransformer()
      );
    } catch (error) {
      this.#emitError = `Angular compilation emit failed.\n${formatError(
        error
      )}`;
    }
    this.#mergeStylesheetMetafileInputs();

    // Start diagnostics now so they overlap with bundling; with the
    // worker-based compilation it runs off the main thread and the emit hook
    // only waits for what is left. Diagnostics still run after an emit
    // failure since they usually carry the root cause.
    const diagnosticsPromise = this.#createDiagnosticsPromise();
    // Failed builds skip the emit hook that reports the result; don't
    // leave the rejection unhandled.
    diagnosticsPromise.catch(() => {});
    this.#diagnosticsPromise = diagnosticsPromise;
  }

  // Fold this build's stylesheet bundling results into the persistent
  // per-stylesheet map and refresh the flattened view exposed to plugins.
  #mergeStylesheetMetafileInputs() {
    for (const { source, inputs } of this.#collectedStylesheetMetafileInputs) {
      this.#stylesheetMetafileInputsBySource.set(source, inputs);
    }
    const flattened: StylesheetMetafileInputs['inputs'] = {};
    for (const inputs of this.#stylesheetMetafileInputsBySource.values()) {
      Object.assign(flattened, inputs);
    }
    this.#stylesheetMetafileInputs = flattened;
  }
}

function toRspackLocation(
  location: { line?: number; column?: number } | null | undefined
): { loc?: { start: { line: number; column?: number } } } {
  if (location?.line === undefined) {
    return {};
  }
  // Angular's columns are 0-based, rspack's `loc` columns are 1-based.
  const column =
    location.column === undefined ? undefined : location.column + 1;
  return { loc: { start: { line: location.line, column } } };
}

function formatError(error: unknown): string {
  return error instanceof Error
    ? (error.stack ?? error.message)
    : String(error);
}
