import {
  createAsyncIterable,
  daemonClient,
  killProcessTreeGraceful,
  fileExists,
  interpolate,
} from '@nx/devkit/internal';
import chalk from 'chalk';
import { ChildProcess, fork, ForkOptions, SpawnOptions } from 'child_process';
import {
  ExecutorContext,
  isDaemonEnabled,
  joinPathFragments,
  logger,
  parseTargetString,
  ProjectGraphProjectNode,
  readTargetOptions,
  runExecutor,
} from '@nx/devkit';
import { randomUUID } from 'crypto';
import * as path from 'path';
import { join } from 'path';

import { InspectType, NodeExecutorOptions } from './schema';
import { calculateProjectBuildableDependencies } from '../../utils/buildable-libs-utils';
import { LineAwareWriter } from './lib/line-aware-writer';
import { createCoalescingDebounce } from './lib/coalescing-debounce';
import { detectModuleFormat } from './lib/detect-module-format';
import { getOutputFileName } from './lib/output-file';
import { stripGlobToBaseDir } from '../../utils/strip-glob-to-base-dir';

interface ActiveTask {
  id: string;
  killed: boolean;
  promise: Promise<void> | null;
  childProcess: null | ChildProcess;
  start: () => Promise<void>;
  stop: (signal: NodeJS.Signals) => Promise<void>;
}

const globalLineAwareWriter = new LineAwareWriter();

export async function* nodeExecutor(
  options: NodeExecutorOptions,
  context: ExecutorContext
) {
  process.env.NODE_ENV ??= context?.configurationName ?? 'development';
  const projectName = context.projectName;
  if (!projectName) {
    throw new Error('The node executor requires a project name.');
  }
  const project = context.projectGraph.nodes[projectName];
  const buildTarget = parseTargetString(options.buildTarget, context);

  const buildTargetConfig = project.data.targets?.[buildTarget.target];
  if (!buildTargetConfig) {
    throw new Error(
      `Cannot find build target ${chalk.bold(
        options.buildTarget
      )} for project ${chalk.bold(context.projectName)}`
    );
  }

  const buildTargetExecutor = buildTargetConfig.executor;

  if (buildTargetExecutor === 'nx:run-commands') {
    // Run commands does not emit build event, so we have to switch to run entire build through Nx CLI.
    options.runBuildTargetDependencies = true;
  }

  const buildOptions: Record<string, any> = {
    ...readTargetOptions(buildTarget, context),
    ...options.buildTargetOptions,
    target: buildTarget.target,
  };

  if (options.waitUntilTargets && options.waitUntilTargets.length > 0) {
    const results = await runWaitUntilTargets(options, context);
    for (const [i, result] of results.entries()) {
      if (!result.success) {
        throw new Error(
          `Wait until target failed: ${options.waitUntilTargets[i]}.`
        );
      }
    }
  }

  // Re-map buildable workspace projects to their output directory.
  const mappings = calculateResolveMappings(context, options);
  const fileToRun = getFileToRun(
    context,
    project,
    buildOptions,
    buildTargetExecutor
  );

  // Detect module format for the project
  const moduleFormat = detectModuleFormat({
    projectRoot: project.data.root,
    workspaceRoot: context.root,
    tsConfig:
      buildOptions.tsConfig ||
      join(context.root, project.data.root, 'tsconfig.json'),
    main: buildOptions.main || fileToRun,
    buildOptions,
  });

  let additionalExitHandler: null | (() => void) = null;
  let currentTask: ActiveTask | null = null;
  const tasks: ActiveTask[] = [];

  yield* createAsyncIterable<{
    success: boolean;
    options?: Record<string, any>;
  }>(async ({ done, next, error, registerCleanup }) => {
    const processQueue = async () => {
      const previousTask = currentTask;
      const task = tasks.shift();
      if (!task) return;

      if (previousTask && !previousTask.killed) {
        // stop() marks the task killed, detaches listeners, and waits for the
        // process tree to exit.
        await previousTask.stop('SIGTERM');

        await new Promise((resolve) => setImmediate(resolve));
      }

      currentTask = task;
      globalLineAwareWriter.setActiveProcess(task.id);
      await task.start();

      // A file change may have queued another task while we waited for the
      // previous process to stop. Its debounce trigger piggybacked on this
      // in-flight run, so drain the queue now or it would sit unprocessed
      // until the next change.
      if (tasks.length > 0) {
        await processQueue();
      }
    };

    const debouncedProcessQueue = createCoalescingDebounce(
      processQueue,
      options.debounce ?? 1_000
    );

    const addToQueue = async (
      childProcess: null | ChildProcess,
      buildResult: Promise<{ success: boolean }>
    ) => {
      for (const task of tasks) {
        if (!task.killed) {
          await task.stop('SIGTERM');
        }
      }
      tasks.length = 0;

      const task: ActiveTask = {
        id: randomUUID(),
        killed: false,
        childProcess,
        promise: null,
        start: async () => {
          // Wait for build to finish.
          const result = await buildResult;

          if (result && !result.success) {
            // If in watch-mode, don't throw or else the process exits.
            if (options.watch) {
              if (!task.killed) {
                // Only log build error if task was not killed by a new change.
                logger.error(`Build failed, waiting for changes to restart...`);
              }
              return;
            } else {
              throw new Error(`Build failed. See above for errors.`);
            }
          }

          if (task.killed) return;

          // Run the program
          task.promise = new Promise<void>((resolve, reject) => {
            const loaderFile =
              moduleFormat === 'esm'
                ? 'node-with-esm-loader'
                : 'node-with-require-overrides';

            const forkOptions: ForkOptions & Pick<SpawnOptions, 'windowsHide'> =
              {
                windowsHide: true,
                execArgv: getExecArgv(options),
                stdio: [0, 'pipe', 'pipe', 'ipc'],
                env: {
                  ...process.env,
                  NX_FILE_TO_RUN: fileToRunCorrectPath(fileToRun),
                  NX_MAPPINGS: JSON.stringify(mappings),
                },
              };
            const childProcess = fork(
              join(__dirname, loaderFile),
              options.args ?? [],
              forkOptions
            );
            task.childProcess = childProcess;

            childProcess.stdout?.on('data', (data) => {
              globalLineAwareWriter.write(data, task.id);
            });

            const handleStdErr = (data: Buffer) => {
              if (!options.watch || !task.killed) {
                if (task.id === globalLineAwareWriter.currentProcessId) {
                  logger.error(data.toString());
                }
              }
            };
            childProcess.stderr?.on('data', handleStdErr);
            childProcess.once('exit', (code) => {
              childProcess.off('data', handleStdErr);
              if (options.watch && !task.killed) {
                logger.info(
                  `NX Process exited with code ${code}, waiting for changes to restart...`
                );
              }
              if (!options.watch) {
                if (code !== 0) {
                  error(new Error(`Process exited with code ${code}`));
                } else {
                  resolve(done());
                }
              }
              resolve();
            });

            next({ success: true, options: buildOptions });
          });
        },
        stop: async (signal = 'SIGTERM') => {
          task.killed = true;

          if (task.childProcess?.pid) {
            if (task.childProcess.stdout) {
              task.childProcess.stdout.pause();
            }
            if (task.childProcess.stderr) {
              task.childProcess.stderr.pause();
            }

            if (task.childProcess.connected) {
              task.childProcess.disconnect();
            }

            task.childProcess.removeAllListeners();

            // Wait for the process tree to fully exit so the port is released
            // before a watch-mode restart boots the next server (EADDRINUSE).
            // Windows cannot deliver graceful signals through this API, so
            // skip the grace period and force-kill immediately (matching the
            // previous taskkill /F behavior).
            await killProcessTreeGraceful(
              task.childProcess.pid,
              signal,
              process.platform === 'win32' ? 0 : undefined
            );
          }

          if (task.id === globalLineAwareWriter.currentProcessId) {
            globalLineAwareWriter.setActiveProcess(null);
          }
        },
      };

      tasks.push(task);
    };

    const stopAllTasks = async (signal: NodeJS.Signals = 'SIGTERM') => {
      debouncedProcessQueue.cancel();

      globalLineAwareWriter.flush();

      if (typeof additionalExitHandler === 'function') {
        additionalExitHandler();
      }

      if (typeof currentTask?.stop === 'function') {
        await currentTask.stop(signal);
      }

      for (const task of tasks) {
        await task.stop(signal);
      }
    };

    process.on('SIGTERM', async () => {
      await stopAllTasks('SIGTERM');
      process.exit(128 + 15);
    });
    process.on('SIGINT', async () => {
      await stopAllTasks('SIGINT');
      process.exit(128 + 2);
    });
    process.on('SIGHUP', async () => {
      await stopAllTasks('SIGHUP');
      process.exit(128 + 1);
    });

    registerCleanup?.(async () => {
      await stopAllTasks('SIGTERM');
    });

    if (options.runBuildTargetDependencies) {
      // If a all dependencies need to be rebuild on changes, then register with watcher
      // and run through CLI, otherwise only the current project will rebuild.
      const runBuild = async () => {
        let childProcess: ChildProcess | null = null;
        const whenReady = new Promise<{ success: boolean }>(async (resolve) => {
          const forkOptions: ForkOptions & Pick<SpawnOptions, 'windowsHide'> = {
            windowsHide: true,
            cwd: context.root,
            stdio: 'inherit',
          };
          childProcess = fork(
            require.resolve('nx/bin/nx.js'),
            [
              'run',
              `${context.projectName}:${buildTarget.target}${
                buildTarget.configuration ? `:${buildTarget.configuration}` : ''
              }`,
            ],
            forkOptions
          );
          childProcess.once('exit', (code) => {
            if (code === 0) resolve({ success: true });
            // If process is killed due to current task being killed, then resolve with success.
            else resolve({ success: !!currentTask?.killed });
          });
        });
        await addToQueue(childProcess, whenReady);
        await debouncedProcessQueue.trigger();
      };
      if (isDaemonEnabled()) {
        additionalExitHandler = await daemonClient.registerFileWatcher(
          {
            watchProjects: [projectName],
            includeDependencies: true,
          },
          async (err, data) => {
            if (err === 'reconnecting') {
              // Silent - daemon restarts automatically on lockfile changes
              return;
            } else if (err === 'reconnected') {
              // Silent - reconnection succeeded
              return;
            } else if (err === 'closed') {
              logger.error(
                `Failed to reconnect to daemon after multiple attempts`
              );
              process.exit(1);
            } else if (err) {
              logger.error(`Watch error: ${err?.message ?? 'Unknown'}`);
            } else {
              if (options.watch) {
                logger.info(`NX File change detected. Restarting...`);
                await runBuild();
              }
            }
          }
        );
      } else {
        logger.warn(
          `NX Daemon is not running. Node process will not restart automatically after file changes.`
        );
      }
      await runBuild(); // run first build
    } else {
      // Otherwise, run the build executor, which will not run task dependencies.
      // This is mostly fine for bundlers like webpack that should already watch for dependency libs.
      // For tsc/swc or custom build commands, consider using `runBuildTargetDependencies` instead.
      const output = await runExecutor(
        buildTarget,
        {
          ...options.buildTargetOptions,
          watch: options.watch,
        },
        context
      );
      while (true) {
        const event = await output.next();

        if (event.done) {
          break;
        }

        await addToQueue(null, Promise.resolve(event.value));
        await debouncedProcessQueue.trigger();

        if (!options.watch) {
          break;
        }
      }
    }
  });
}

function getExecArgv(options: NodeExecutorOptions) {
  const args = (options.runtimeArgs ??= []);
  args.push('-r', require.resolve('source-map-support/register'));

  if (options.inspect === true) {
    options.inspect = InspectType.Inspect;
  }

  if (options.inspect) {
    args.push(`--${options.inspect}=${options.host}:${options.port}`);
  }

  return args;
}

function calculateResolveMappings(
  context: ExecutorContext,
  options: NodeExecutorOptions
) {
  const parsed = parseTargetString(options.buildTarget, context);
  const { dependencies } = calculateProjectBuildableDependencies(
    context.taskGraph,
    context.projectGraph,
    context.root,
    parsed.project,
    parsed.target,
    parsed.configuration
  );
  return dependencies.reduce<Record<string, string>>((m, c) => {
    if (c.node.type !== 'npm' && c.outputs[0] != null) {
      // `outputs` are cache patterns and may contain globs (e.g. from the
      // inferred `@nx/js/typescript` build target). Strip the glob portion
      // so the runtime require overrides resolve to the actual output dir.
      const outputDir = stripGlobToBaseDir(c.outputs[0]);
      m[c.name] = joinPathFragments(context.root, outputDir);
    }
    return m;
  }, {});
}

function runWaitUntilTargets(
  options: NodeExecutorOptions,
  context: ExecutorContext
): Promise<{ success: boolean }[]> {
  return Promise.all(
    options.waitUntilTargets.map(async (waitUntilTarget) => {
      const target = parseTargetString(waitUntilTarget, context);
      const output = await runExecutor(target, {}, context);
      return new Promise<{ success: boolean }>(async (resolve) => {
        let event = await output.next();
        // Resolve after first event
        resolve(event.value as { success: boolean });

        // Continue iterating
        while (!event.done) {
          event = await output.next();
        }
      });
    })
  );
}

function getFileToRun(
  context: ExecutorContext,
  project: ProjectGraphProjectNode,
  buildOptions: Record<string, any>,
  buildTargetExecutor: string | undefined
): string {
  // If using run-commands or another custom executor, then user should set
  // outputFileName, but we can try the default value that we use.
  if (!buildOptions?.outputPath && !buildOptions?.outputFileName) {
    // If we are using crystal for infering the target, we can use the output path from the target.
    // Since the output path has a token for the project name, we need to interpolate it.
    // {workspaceRoot}/dist/{projectRoot} -> dist/my-app
    const outputPath =
      project.data.targets?.[buildOptions.target]?.outputs?.[0];

    if (outputPath) {
      const outputFilePath = interpolate(outputPath, {
        projectName: project.name,
        projectRoot: project.data.root,
        workspaceRoot: context.root,
      });
      // `outputs` are cache patterns and may contain globs (e.g. the inferred
      // `@nx/js/typescript` build target scopes its output to
      // `{projectRoot}/dist/**/*.{js,...}` to avoid caching non-tsc files).
      // Strip the glob portion back to the last path separator before it to
      // recover the base output directory.
      const outputDir = stripGlobToBaseDir(outputFilePath);
      return path.join(outputDir, 'main.js');
    }
    const fallbackFile = path.join('dist', project.data.root, 'main.js');

    logger.warn(
      `Build option ${chalk.bold('outputFileName')} not set for ${chalk.bold(
        project.name
      )}. Using fallback value of ${chalk.bold(fallbackFile)}.`
    );
    return join(context.root, fallbackFile);
  }

  let outputFileName = buildOptions.outputFileName;

  if (!outputFileName) {
    outputFileName = getOutputFileName({
      buildTargetExecutor,
      main: buildOptions.main,
      outputPath: buildOptions.outputPath,
      rootDir: buildOptions.rootDir ?? project.data.root,
    });
  }

  return join(context.root, buildOptions.outputPath, outputFileName);
}

function fileToRunCorrectPath(fileToRun: string): string {
  if (fileExists(fileToRun)) return fileToRun;

  const extensionsToTry = ['.cjs', '.mjs', '.cjs.js', '.esm.js'];

  for (const ext of extensionsToTry) {
    const file = fileToRun.replace(/\.js$/, ext);
    if (fileExists(file)) return file;
  }

  throw new Error(
    `Could not find ${fileToRun}. Make sure your build succeeded.`
  );
}

export default nodeExecutor;
