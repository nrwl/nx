import {
  signalToCode,
  readModulePackageJson,
} from '@nx/devkit/internals/utils';
import { daemonClient } from '@nx/devkit/internals/project-graph';
import { interpolate, getListeningUrl } from '@nx/devkit/internals/executors';
import { execFileSync, fork, type ChildProcess } from 'child_process';
import * as pc from 'picocolors';
import {
  ExecutorContext,
  parseTargetString,
  readTargetOptions,
} from '@nx/devkit/executors';
import { getPackageManagerCommand } from '@nx/devkit/workspace';
import { logger, output } from '@nx/devkit/utils';
import { copyFileSync, unlinkSync } from 'fs';
import { isIPv6 } from 'net';
import { Schema } from './schema';
import { join, resolve } from 'path';
import { stripGlobToBaseDir } from '@nx/js/internal';
import detectPort from 'detect-port';

function getHttpServerArgs(options: Schema) {
  const {
    buildTarget,
    parallel,
    host,
    proxyUrl,
    ssl,
    sslCert,
    sslKey,
    proxyOptions,
    watch,
    spa,
    cacheSeconds,
    ...rest
  } = options;
  const args = [`-c${options.cacheSeconds}`];
  for (const [key, value] of Object.entries(rest)) {
    if (typeof value === 'boolean' && value) {
      args.push(`--${key}`);
    } else if (typeof value === 'string') {
      args.push(`--${key}=${value}`);
    }
  }
  if (host) {
    args.push(`-a=${host}`);
  }
  if (ssl) {
    args.push(`-S`);
  }
  if (sslCert) {
    args.push(`-C=${sslCert}`);
  }
  if (sslKey) {
    args.push(`-K=${sslKey}`);
  }
  if (proxyUrl) {
    args.push(`-P=${proxyUrl}`);
  }
  if (proxyOptions) {
    Object.keys(proxyOptions).forEach((key) => {
      args.push(`--proxy-options.${key}=${proxyOptions[key]}`);
    });
  }

  return args;
}

function getBuildTargetCommand(
  buildTarget: string,
  options: Schema,
  context: ExecutorContext
) {
  const target = parseTargetString(buildTarget, context);
  const cmd = ['nx', 'run'];

  if (target.configuration) {
    cmd.push(`${target.project}:${target.target}:${target.configuration}`);
  } else {
    cmd.push(`${target.project}:${target.target}`);
  }

  if (options.parallel) {
    cmd.push(`--parallel`);
  }
  if (options.maxParallel) {
    cmd.push(`--maxParallel=${options.maxParallel}`);
  }
  return cmd;
}

function getBuildTargetOutputPath(options: Schema, context: ExecutorContext) {
  if (options.staticFilePath) {
    return options.staticFilePath;
  }

  let outputPath: string | undefined;
  try {
    if (!options.buildTarget || !context.projectName) {
      throw new Error(`Invalid buildTarget: ${options.buildTarget}`);
    }
    const target = parseTargetString(options.buildTarget, context);
    const buildOptions = readTargetOptions(target, context);
    if (buildOptions?.outputPath) {
      outputPath = buildOptions.outputPath;
    } else {
      const project = context.projectGraph.nodes[context.projectName];
      const buildTarget = project.data.targets?.[target.target];
      if (!buildTarget) {
        throw new Error(`Invalid buildTarget: ${options.buildTarget}`);
      }
      outputPath = buildTarget.outputs?.[0];
      if (outputPath) {
        outputPath = interpolate(outputPath, {
          projectName: project.data.name,
          projectRoot: project.data.root,
        });
        outputPath = stripGlobToBaseDir(outputPath);
      }
    }
  } catch (e) {
    throw new Error(`Invalid buildTarget: ${options.buildTarget}`);
  }

  if (!outputPath) {
    throw new Error(
      `Unable to get the outputPath from buildTarget ${options.buildTarget}. Make sure ${options.buildTarget} has an outputPath property or manually provide an staticFilePath property`
    );
  }

  return outputPath;
}

// http-server-child.js exits with this when its port turned out to be taken
const ADDRESS_IN_USE_EXIT_CODE = 75;
// N servers starting on the same port at once can cost one of them N - 1 retries
const MAX_PORT_RETRIES = 50;

function waitForListening(
  serve: ChildProcess
): Promise<{ listening: true } | { exitCode: number | null }> {
  return new Promise((resolve) => {
    let exited = false;
    serve.on('exit', () => (exited = true));
    serve.on('message', (message: { type?: string }) => {
      if (message?.type === 'listening' && !exited) {
        resolve({ listening: true });
      }
    });
    // 'exit' can arrive before the child's last messages, 'close' after them
    serve.on('close', (exitCode) => resolve({ exitCode }));
  });
}

function createFileWatcher(
  project: string | undefined,
  changeHandler: () => void
) {
  return daemonClient.registerFileWatcher(
    {
      watchProjects: project ? [project] : 'all',
      includeGlobalWorkspaceFiles: true,
      includeDependencies: true,
    },
    async (error, val) => {
      if (error === 'reconnecting') {
        // Silent - daemon restarts automatically on lockfile changes
        return;
      } else if (error === 'reconnected') {
        // Silent - reconnection succeeded
        return;
      } else if (error === 'closed') {
        throw new Error(
          'Failed to reconnect to daemon after multiple attempts'
        );
      } else if (error) {
        throw new Error(`Watch error: ${error?.message ?? 'Unknown'}`);
      } else if ((val?.changedFiles.length ?? 0) > 0) {
        changeHandler();
      }
    }
  );
}

export default async function* fileServerExecutor(
  options: Schema,
  context: ExecutorContext
) {
  if (!options.buildTarget && !options.staticFilePath) {
    throw new Error("You must set either 'buildTarget' or 'staticFilePath'.");
  }

  if (options.watch && !options.buildTarget) {
    throw new Error(
      "Watch error: You can only specify 'watch' when 'buildTarget' is set."
    );
  }

  let running = false;
  let disposeWatch: (() => void) | undefined;

  const buildTarget = options.buildTarget;
  if (buildTarget) {
    // Run the build target through the workspace package manager so workspaces
    // that pin a non-npm manager (e.g. devEngines.packageManager) don't fail.
    const pmc = getPackageManagerCommand();
    const run = () => {
      if (!running) {
        running = true;
        /**
         * Expose a variable to the build target to know if it's being run by the serve-static executor
         * This is useful because a config might need to change if it's being run by serve-static without the user's input
         * or if being ran by another executor (eg. E2E tests)
         * */
        process.env.NX_SERVE_STATIC_BUILD_RUNNING = 'true';
        try {
          const args = getBuildTargetCommand(buildTarget, options, context);
          execFileSync(pmc.exec, args, {
            stdio: [0, 1, 2],
            shell: true,
            windowsHide: true,
          });
        } catch {
          throw new Error(
            `Build target failed: ${pc.bold(options.buildTarget)}`
          );
        } finally {
          process.env.NX_SERVE_STATIC_BUILD_RUNNING = undefined;
          running = false;
        }
      }
    };

    if (!daemonClient.enabled() && options.watch) {
      output.warn({
        title:
          'Nx Daemon is not enabled. Static server is not watching for changes.',
      });
    }
    if (daemonClient.enabled() && options.watch) {
      disposeWatch = await createFileWatcher(context.projectName, run);
    }

    // perform initial run
    run();
  }

  // detect port as close to when used to prevent port being used by another process
  // when running in  parallel
  const findFreePort = async (from: number) => {
    const freePort = await detectPort(from);
    if (freePort !== from) {
      logger.info(`Port ${from} is in use, trying another one...`);
    }
    return freePort;
  };
  const requestedPort = options.port || 8080;
  let port = await findFreePort(requestedPort);
  const outputPath = getBuildTargetOutputPath(options, context);

  if (options.spa) {
    const src = join(outputPath, 'index.html');
    const dst = join(outputPath, '404.html');

    // See: https://github.com/http-party/http-server#magic-files
    copyFileSync(src, dst);
  }

  const { path: pathToHttpServerPkgJson, packageJson } = readModulePackageJson(
    'http-server',
    module.paths
  );
  const { bin } = packageJson;
  if (!bin || typeof bin === 'string') {
    throw new Error(`Could not find the http-server binary.`);
  }
  const pathToHttpServerBin = bin['http-server'];
  const pathToHttpServer = resolve(
    pathToHttpServerPkgJson.replace('package.json', ''),
    pathToHttpServerBin
  );

  // http-server's own default when no `-a` is passed
  const host = options.host || '0.0.0.0';
  const getUrl = (port: number) =>
    getListeningUrl(
      { address: host, family: isIPv6(host) ? 'IPv6' : 'IPv4', port },
      !!options.ssl
    );

  let serve: ChildProcess | undefined;
  let stopping = false;
  const processExitListener = () => {
    if (stopping) {
      return;
    }
    stopping = true;
    serve?.kill();
    if (disposeWatch) {
      disposeWatch();
    }

    if (options.spa) {
      unlinkSync(join(outputPath, '404.html'));
    }
  };
  process.on('exit', processExitListener);
  process.on('SIGTERM', processExitListener);

  const loopbacks = /^https?:\/\/localhost:/i.test(getUrl(port))
    ? 'both'
    : 'one';
  for (let retries = 0; ; retries++) {
    if (stopping) {
      return { success: false };
    }
    const args = getHttpServerArgs({
      ...options,
      // We also need to ensure the proxyUrl is set, otherwise the browser will continue to throw a 404 error
      // This can cause unexpected behaviors and failures especially in automated test suites
      proxyUrl:
        options.proxyUrl ??
        (options.spa
          ? `http${options.ssl ? 's' : ''}://localhost:${port}?`
          : undefined),
    });
    args.push(`-p=${port}`);

    const child = fork(
      join(__dirname, 'http-server-child.js'),
      [pathToHttpServer, loopbacks, outputPath, ...args],
      {
        stdio: 'pipe',
        cwd: context.root,
        env: {
          FORCE_COLOR: 'true',
          ...process.env,
        },
      }
    );
    serve = child;
    child.on('error', (e) => logger.error(e.message));
    // A process that fails to spawn emits 'close' but never 'exit'
    const exited = new Promise<{ success: boolean }>((res) => {
      child.on('close', (code, signal) => {
        if (code === null) code = signalToCode(signal);
        res({ success: code == 0 });
      });
    });

    // A fork that fails on EMFILE has no stdio
    child.stdout?.on('data', (chunk) => {
      if (chunk.toString().indexOf('GET') === -1) {
        process.stdout.write(chunk);
      }
    });
    child.stderr?.on('data', (chunk) => {
      process.stderr.write(chunk);
    });

    const started = await waitForListening(child);
    if (stopping) {
      return exited;
    }
    if ('listening' in started) {
      yield { success: true, baseUrl: getUrl(port) };
      return exited;
    }
    if (started.exitCode !== ADDRESS_IN_USE_EXIT_CODE) {
      return exited;
    }
    if (retries === MAX_PORT_RETRIES) {
      throw new Error(
        `No available port found after ${MAX_PORT_RETRIES} retries, starting from port ${requestedPort}.`
      );
    }
    logger.info(`Port ${port} is in use, trying another one...`);
    port = await findFreePort(port + 1);
  }
}
