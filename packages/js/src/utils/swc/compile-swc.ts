import { cacheDir } from '@nx/devkit/workspace';
import { ExecutorContext } from '@nx/devkit/executors';
import { logger } from '@nx/devkit/utils';
import { createAsyncIterable } from '@nx/devkit/internals/utils';
import { exec, execSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { NormalizedSwcExecutorOptions } from '../schema';
import { printDiagnostics } from '../typescript/print-diagnostics';
import { runTypeCheck, TypeCheckOptions } from '../typescript/run-type-check';
import { relative } from 'path';

export function getSwcCmd(
  {
    swcCliOptions: { swcrcPath, destPath, stripLeadingPaths },
    root,
    projectRoot,
    sourceRoot,
    main,
  }: NormalizedSwcExecutorOptions,
  watch = false
) {
  const swcCLI = require.resolve('@swc/cli/bin/swc.js');
  let inputDir: string;

  if (sourceRoot) {
    // A main entry outside sourceRoot (e.g. Next.js custom server at <projectRoot>/server)
    // is only emitted when compiling from the project root.
    inputDir = relative(sourceRoot, main).startsWith('..')
      ? '.'
      : relative(projectRoot, sourceRoot);
  } else {
    // If sourceRoot is not provided, check if `src` exists and use that instead.
    // This is important for root projects to avoid compiling too many directories.
    inputDir = existsSync(join(requireRoot(root), projectRoot, 'src'))
      ? 'src'
      : '.';
  }

  let swcCmd = `node ${swcCLI} ${
    inputDir || '.'
  } -d ${destPath} --config-file=${swcrcPath} ${
    stripLeadingPaths ? '--strip-leading-paths' : ''
  }`;
  return watch ? swcCmd.concat(' --watch') : swcCmd;
}

export function getTypeCheckOptions(
  normalizedOptions: NormalizedSwcExecutorOptions
): TypeCheckOptions {
  const { sourceRoot, projectRoot, watch, tsConfig, outputPath } =
    normalizedOptions;
  const root = requireRoot(normalizedOptions.root);
  const inputDir =
    // If `--strip-leading-paths` SWC option is used, we need to transpile from `src` directory.
    !normalizedOptions.swcCliOptions.stripLeadingPaths
      ? projectRoot
      : sourceRoot
        ? sourceRoot
        : existsSync(join(root, projectRoot, 'src'))
          ? join(projectRoot, 'src')
          : projectRoot;

  const typeCheckOptions: TypeCheckOptions = {
    mode: 'emitDeclarationOnly',
    tsConfigPath: tsConfig,
    outDir: outputPath,
    workspaceRoot: root,
    rootDir: join(root, inputDir),
  };

  if (watch) {
    typeCheckOptions.incremental = true;
    // Scope the incremental .tsbuildinfo per project (in its own subdir, not
    // alongside Nx's cache files) so concurrent watch type-checks don't collide
    // on a single file.
    typeCheckOptions.cacheDir = join(cacheDir, 'swc', projectRoot);
  }

  if (normalizedOptions.isTsSolutionSetup && normalizedOptions.skipTypeCheck) {
    typeCheckOptions.ignoreDiagnostics = true;
  }

  return typeCheckOptions;
}

export async function compileSwc(
  context: ExecutorContext,
  normalizedOptions: NormalizedSwcExecutorOptions,
  postCompilationCallback: () => Promise<void>
) {
  logger.log(`Compiling with SWC for ${context.projectName}...`);

  if (normalizedOptions.clean) {
    rmSync(normalizedOptions.outputPath, { recursive: true, force: true });
  }

  try {
    const swcCmdLog = execSync(getSwcCmd(normalizedOptions), {
      encoding: 'utf8',
      cwd: normalizedOptions.swcCliOptions.swcCwd,
      windowsHide: true,
      stdio: 'pipe',
    });
    logger.log(swcCmdLog.replace(/\n/, ''));
  } catch (error) {
    logger.error(
      `SWC compilation failed: ${error instanceof Error ? error.message : error}`
    );
    if (
      typeof error === 'object' &&
      error !== null &&
      'stderr' in error &&
      error.stderr
    ) {
      logger.error(String(error.stderr));
    }
    if (
      typeof error === 'object' &&
      error !== null &&
      'stdout' in error &&
      error.stdout
    ) {
      logger.error(String(error.stdout));
    }
    return { success: false };
  }

  if (normalizedOptions.skipTypeCheck && !normalizedOptions.isTsSolutionSetup) {
    await postCompilationCallback();
    return { success: true };
  }

  const { errors, warnings } = await runTypeCheck(
    getTypeCheckOptions(normalizedOptions)
  );
  const hasErrors = errors.length > 0;
  const hasWarnings = warnings.length > 0;

  if (hasErrors || hasWarnings) {
    await printDiagnostics(errors, warnings);
  }

  await postCompilationCallback();
  return {
    success: !hasErrors,
    outfile: normalizedOptions.mainOutputPath,
  };
}

export async function* compileSwcWatch(
  context: ExecutorContext,
  normalizedOptions: NormalizedSwcExecutorOptions,
  postCompilationCallback: () => Promise<void>
) {
  const getResult = (success: boolean) => ({
    success,
    outfile: normalizedOptions.mainOutputPath,
  });

  let typeCheckOptions: TypeCheckOptions | undefined;
  let initialPostCompile = true;

  if (normalizedOptions.clean) {
    rmSync(normalizedOptions.outputPath, { recursive: true, force: true });
  }

  return yield* createAsyncIterable<{ success: boolean; outfile: string }>(
    async ({ next, done }) => {
      let processOnExit: () => void;
      let handleCallback: (type: string, data: string) => void;
      let stdoutOnData: (data: string) => void;
      let stderrOnData: (err: string) => void;
      let watcherOnExit: () => void;

      const swcWatcher = exec(getSwcCmd(normalizedOptions, true), {
        cwd: normalizedOptions.swcCliOptions.swcCwd,
        windowsHide: true,
      });

      processOnExit = () => {
        swcWatcher.kill();
        done();
        process.off('SIGINT', processOnExit);
        process.off('SIGTERM', processOnExit);
        process.off('exit', processOnExit);
      };

      handleCallback = async (type: string, data: string) => {
        if (type === 'stdout' || data.includes('Successfully')) {
          process.stdout.write(data);
          if (!data.startsWith('Watching')) {
            const swcStatus = data.includes('Successfully');

            if (initialPostCompile) {
              await postCompilationCallback();
              initialPostCompile = false;
            }

            if (
              normalizedOptions.skipTypeCheck ||
              normalizedOptions.isTsSolutionSetup
            ) {
              next(getResult(swcStatus));
              return;
            }

            if (!typeCheckOptions) {
              typeCheckOptions = getTypeCheckOptions(normalizedOptions);
            }

            const delayed = delay(5000);
            next(
              getResult(
                await Promise.race([
                  delayed
                    .start()
                    .then(() => ({ tscStatus: false, type: 'timeout' })),
                  runTypeCheck(typeCheckOptions).then(
                    ({ errors, warnings }) => {
                      const hasErrors = errors.length > 0;
                      if (hasErrors) {
                        printDiagnostics(errors, warnings);
                      }
                      return {
                        tscStatus: !hasErrors,
                        type: 'tsc',
                      };
                    }
                  ),
                ]).then(({ type, tscStatus }) => {
                  if (type === 'tsc') {
                    delayed.cancel();
                    return tscStatus && swcStatus;
                  }

                  return swcStatus;
                })
              )
            );
          }
        } else if (type === 'stderr' && !data.includes('Successfully')) {
          process.stderr.write(data);
          if (data.includes('Debugger attached.')) {
            return;
          }
          next(getResult(false));
        }
      };

      stdoutOnData = async (data: string) => {
        handleCallback('stdout', data);
      };

      stderrOnData = (err: string) => {
        handleCallback('stderr', err);
      };

      watcherOnExit = () => {
        done();
        swcWatcher.off('exit', watcherOnExit);
      };

      if (!swcWatcher.stdout || !swcWatcher.stderr) {
        throw new Error('swc was spawned without piped stdout/stderr');
      }
      swcWatcher.stdout.on('data', stdoutOnData);
      swcWatcher.stderr.on('data', stderrOnData);

      process.on('SIGINT', processOnExit);
      process.on('SIGTERM', processOnExit);
      process.on('exit', processOnExit);

      swcWatcher.on('exit', watcherOnExit);
    }
  );
}

function delay(ms: number): { start: () => Promise<void>; cancel: () => void } {
  let timerId: ReturnType<typeof setTimeout> | undefined;
  return {
    start() {
      return new Promise<void>((resolve) => {
        timerId = setTimeout(() => {
          resolve();
        }, ms);
      });
    },
    cancel() {
      if (timerId) {
        clearTimeout(timerId);
        timerId = undefined;
      }
    },
  };
}

function requireRoot(root: string | undefined): string {
  if (!root) {
    throw new Error('The workspace root is missing from the SWC options.');
  }
  return root;
}
