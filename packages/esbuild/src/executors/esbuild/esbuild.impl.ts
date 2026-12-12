import * as pc from 'picocolors';
import type { ExecutorContext } from '@nx/devkit/executors';
import { createAsyncIterable } from '@nx/devkit/internals/utils';
import { TargetProjectLocator } from '@nx/devkit/internals/js';
import { cacheDir } from '@nx/devkit/workspace';
import { logger, stripIndents, writeJsonFile } from '@nx/devkit/utils';
import {
  copyAssets,
  copyPackageJson,
  CopyPackageJsonOptions,
  printDiagnostics,
  runTypeCheck as _runTypeCheck,
  TypeCheckOptions,
} from '@nx/js';
import * as esbuild from 'esbuild';
import { normalizeOptions } from './lib/normalize';

import {
  EsBuildExecutorOptions,
  NormalizedEsBuildExecutorOptions,
} from './schema';
import {
  buildEsbuildOptions,
  getOutExtension,
  getOutfile,
} from './lib/build-esbuild-options';
import { getExtraDependencies } from './lib/get-extra-dependencies';
import { DependentBuildableProjectNode } from '@nx/js/internal';
import { deleteOutputDir } from '../../utils/fs';
import { join, relative } from 'path';

const BUILD_WATCH_FAILED = `[ ${pc.red(
  'watch'
)} ] build finished with errors (see above), watching for changes...`;
const BUILD_WATCH_SUCCEEDED = `[ ${pc.green(
  'watch'
)} ] build succeeded, watching for changes...`;

export async function* esbuildExecutor(
  _options: EsBuildExecutorOptions,
  context: ExecutorContext
) {
  process.env.NODE_ENV ??= context.configurationName ?? 'production';

  const options = await normalizeOptions(_options, context);
  if (options.deleteOutputPath)
    deleteOutputDir(context.root, options.outputPath);

  const assetsResult = await copyAssets(options, context);

  const projectName = context.projectName;
  if (!projectName) {
    throw new Error('The esbuild executor must be run for a project.');
  }

  let targetProjectLocator: TargetProjectLocator;
  const sourceFile = join(
    context.root,
    context.projectGraph.nodes[projectName].data.root,
    'package.json'
  );
  const externalDependencies: DependentBuildableProjectNode[] =
    options.external.reduce<DependentBuildableProjectNode[]>((acc, name) => {
      let externalNode = context.projectGraph.externalNodes?.[`npm:${name}`];
      if (
        (!externalNode || externalNode.data.version.startsWith('link:')) &&
        name.split('/').length === (name.startsWith('@') ? 2 : 1)
      ) {
        targetProjectLocator ??= new TargetProjectLocator(
          context.projectGraph.nodes,
          context.projectGraph.externalNodes
        );
        const target = targetProjectLocator.findNpmProjectFromImport(
          name,
          sourceFile
        );
        externalNode = target
          ? context.projectGraph.externalNodes?.[target]
          : externalNode;
      }
      if (externalNode) {
        acc.push({
          name,
          outputs: [],
          node: externalNode,
        });
      }
      return acc;
    }, []);

  if (!options.thirdParty) {
    const thirdPartyDependencies = getExtraDependencies(
      projectName,
      context.projectGraph
    );
    for (const tpd of thirdPartyDependencies) {
      options.external.push((tpd.node.data as any).packageName);
      externalDependencies.push(tpd);
    }
  }

  let packageJsonResult:
    | Awaited<ReturnType<typeof copyPackageJson>>
    | undefined;
  if (options.generatePackageJson) {
    if (context.projectGraph.nodes[projectName].type !== 'app') {
      logger.warn(
        stripIndents`The project ${context.projectName} is using the 'generatePackageJson' option which is deprecated for library projects. It should only be used for applications.
        For libraries, configure the project to use the '@nx/dependency-checks' ESLint rule instead (https://nx.dev/nx-api/eslint-plugin/documents/dependency-checks).`
      );
    }

    const cpjOptions: CopyPackageJsonOptions = {
      ...options,
      format: options.format,
      // TODO(jack): make types generate with esbuild
      skipTypings: true,
      generateLockfile: true,
      outputFileExtensionForCjs: getOutExtension('cjs', options, context),
      outputFileExtensionForEsm: getOutExtension('esm', options, context),
      excludeLibsInPackageJson: !options.thirdParty,
      // TODO(jack): Remove the need to pass updateBuildableProjectDepsInPackageJson option when overrideDependencies or extraDependencies are passed.
      // Add this back to fix a regression.
      // See: https://github.com/nrwl/nx/issues/19773
      updateBuildableProjectDepsInPackageJson: externalDependencies.length > 0,
    };

    // If we're bundling third-party packages, then any extra deps from external should be the only deps in package.json
    if (options.thirdParty && externalDependencies.length > 0) {
      cpjOptions.overrideDependencies = externalDependencies;
    } else {
      cpjOptions.extraDependencies = externalDependencies;
    }

    packageJsonResult = await copyPackageJson(cpjOptions, context);
  }

  const formats = options.format;
  if (!formats) {
    throw new Error('The esbuild executor requires the "format" option.');
  }

  if (options.watch) {
    return yield* createAsyncIterable<{ success: boolean; outfile?: string }>(
      async ({ next, done }) => {
        let hasTypeErrors = false;
        const disposeFns = await Promise.all(
          formats.map(async (format, idx) => {
            const esbuildOptions = buildEsbuildOptions(
              format,
              options,
              context
            );
            const ctx = await esbuild.context({
              ...esbuildOptions,
              plugins: [
                // Only emit info on one of the watch processes.
                idx === 0
                  ? {
                      name: 'nx-watch-plugin',
                      setup(build: esbuild.PluginBuild) {
                        build.onEnd(async (result: esbuild.BuildResult) => {
                          if (
                            !options.skipTypeCheck ||
                            (options.isTsSolutionSetup && options.declaration)
                          ) {
                            const { errors } = await runTypeCheck(
                              options,
                              context
                            );
                            hasTypeErrors = errors.length > 0;
                          }
                          const success =
                            result.errors.length === 0 && !hasTypeErrors;

                          if (!success) {
                            logger.info(BUILD_WATCH_FAILED);
                          } else {
                            logger.info(BUILD_WATCH_SUCCEEDED);
                          }

                          next({
                            success,
                            // Need to call getOutfile directly in the case of bundle=false and outfile is not set for esbuild.
                            outfile: join(
                              context.root,
                              getOutfile(format, options, context)
                            ),
                          });
                        });
                      },
                    }
                  : null,
                ...(esbuildOptions?.plugins || []),
              ].filter((plugin): plugin is esbuild.Plugin => Boolean(plugin)),
            });

            await ctx.watch();
            return async () => ctx.dispose();
          })
        );

        registerCleanupCallback(() => {
          if (typeof assetsResult?.stop === 'function') assetsResult.stop();

          if (typeof packageJsonResult?.stop === 'function') {
            packageJsonResult.stop();
          }

          disposeFns.forEach(async (fn) => {
            await fn();
          });

          done(); // return from async iterable
        });
      }
    );
  } else {
    // Run type-checks first and bail if they don't pass.
    if (
      !options.skipTypeCheck ||
      (options.isTsSolutionSetup && options.declaration)
    ) {
      const { errors } = await runTypeCheck(options, context);
      if (errors.length > 0) {
        yield { success: false };
        return;
      }
    }

    // Emit a build event for each file format.
    for (let i = 0; i < formats.length; i++) {
      const format = formats[i];
      const esbuildOptions = buildEsbuildOptions(format, options, context);
      const buildResult = await esbuild.build(esbuildOptions);

      if (options.metafile && buildResult.metafile) {
        const filename =
          formats.length === 1 ? 'meta.json' : `meta.${formats[i]}.json`;
        writeJsonFile(
          join(context.root, options.outputPath, filename),
          buildResult.metafile
        );
      }

      yield {
        success: buildResult.errors.length === 0,
        // Need to call getOutfile directly in the case of bundle=false and outfile is not set for esbuild.
        // This field is needed for `@nx/js:node` executor to work.
        outfile: join(context.root, getOutfile(format, options, context)),
      };
    }
  }
}

function getTypeCheckOptions(
  options: NormalizedEsBuildExecutorOptions,
  context: ExecutorContext
) {
  const { watch, tsConfig, outputPath } = options;
  if (!context.projectName) {
    throw new Error('The esbuild executor must be run for a project.');
  }
  const projectRoot = context.projectGraph.nodes[context.projectName].data.root;

  const typeCheckOptions: TypeCheckOptions = {
    ...(options.declaration
      ? {
          mode: 'emitDeclarationOnly',
          outDir: outputPath,
        }
      : {
          mode: 'noEmit',
        }),
    tsConfigPath: relative(process.cwd(), join(context.root, tsConfig)),
    workspaceRoot: context.root,
    rootDir: options.declarationRootDir ?? context.root,
    projectRoot,
  };

  if (watch) {
    typeCheckOptions.incremental = true;
    // Scope the incremental .tsbuildinfo per project (in its own subdir, not
    // alongside Nx's cache files) so concurrent serves don't collide on a
    // single file.
    typeCheckOptions.cacheDir = join(cacheDir, 'esbuild', projectRoot);
  }

  if (options.isTsSolutionSetup && options.skipTypeCheck) {
    typeCheckOptions.ignoreDiagnostics = true;
  }

  return typeCheckOptions;
}

async function runTypeCheck(
  options: NormalizedEsBuildExecutorOptions,
  context: ExecutorContext
) {
  const { errors, warnings } = await _runTypeCheck(
    getTypeCheckOptions(options, context)
  );
  const hasErrors = errors.length > 0;
  const hasWarnings = warnings.length > 0;

  if (hasErrors || hasWarnings) {
    await printDiagnostics(errors, warnings);
  }

  return { errors, warnings };
}

function registerCleanupCallback(callback: () => void) {
  const wrapped = () => {
    callback();
    process.off('SIGINT', wrapped);
    process.off('SIGTERM', wrapped);
    process.off('exit', wrapped);
  };

  process.on('SIGINT', wrapped);
  process.on('SIGTERM', wrapped);
  process.on('exit', wrapped);
}

export default esbuildExecutor;
