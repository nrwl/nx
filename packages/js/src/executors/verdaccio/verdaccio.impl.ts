import { ExecutorContext, logger } from '@nx/devkit';
import { signalToCode, readModulePackageJson } from '@nx/devkit/internal';
import {
  ChildProcess,
  execSync,
  fork,
  ForkOptions,
  SpawnOptions,
} from 'child_process';
import detectPort from 'detect-port';
import { existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'path';

import { VerdaccioExecutorSchema } from './schema';
import { major } from 'semver';
import {
  isPlaceholderAuthTokenRejected,
  PLACEHOLDER_AUTH_TOKEN,
  warnPlaceholderAuthTokenRejected,
} from './placeholder-auth-token';

let childProcess: ChildProcess;

let env: NodeJS.ProcessEnv = {
  SKIP_YARN_COREPACK_CHECK: 'true',
  ...process.env,
};

/**
 * - set npm and yarn to use local registry
 * - start verdaccio
 * - stop local registry when done
 */
export async function verdaccioExecutor(
  options: VerdaccioExecutorSchema,
  context: ExecutorContext
) {
  try {
    require.resolve('verdaccio');
  } catch (e) {
    throw new Error(
      'Verdaccio is not installed. Please run `npm install verdaccio` or `yarn add verdaccio`'
    );
  }

  if (options.storage) {
    options.storage = resolve(context.root, options.storage);
    if (options.clear && existsSync(options.storage)) {
      rmSync(options.storage, { recursive: true, force: true });
      console.log(`Cleared local registry storage folder ${options.storage}`);
    }
  }

  const port = await detectPort(options.port);
  if (port !== options.port) {
    logger.info(`Port ${options.port} was occupied. Using port ${port}.`);
    options.port = port;
  }

  const npm = options.location === 'none' ? undefined : setupNpm(options);
  const cleanupFunctions = npm ? [npm.cleanup, setupYarn(options)] : [];

  const processExitListener = (signal?: number | NodeJS.Signals) => {
    for (const fn of cleanupFunctions) {
      fn();
    }
    if (childProcess) {
      childProcess.kill(signal);
    }
  };
  process.on('exit', processExitListener);
  process.on('SIGTERM', processExitListener);
  process.on('SIGINT', processExitListener);
  process.on('SIGHUP', processExitListener);

  try {
    await startVerdaccio(options, context.root, npm?.authTokenSet ?? false);
  } catch (e) {
    logger.error('Failed to start verdaccio: ' + e?.toString());
    return {
      success: false,
      port: options.port,
    };
  }
  return {
    success: true,
    port: options.port,
  };
}

function getVerdaccioBinPath(): string {
  const { packageJson, path: packageJsonPath } =
    readModulePackageJson('verdaccio');
  const { bin } = packageJson;
  if (!bin) {
    throw new Error(
      `Could not find the verdaccio binary in ${packageJsonPath}.`
    );
  }

  return join(
    dirname(packageJsonPath),
    typeof bin === 'string' ? bin : bin['verdaccio']
  );
}

/**
 * Fork the verdaccio process: https://verdaccio.org/docs/verdaccio-programmatically/#using-fork-from-child_process-module
 */
function startVerdaccio(
  options: VerdaccioExecutorSchema,
  workspaceRoot: string,
  npmAuthTokenSet: boolean
) {
  return new Promise((resolve, reject) => {
    const forkOptions: ForkOptions & Pick<SpawnOptions, 'windowsHide'> = {
      windowsHide: true,
      env: {
        ...process.env,
        VERDACCIO_HANDLE_KILL_SIGNALS: 'true',
        ...(options.storage ? { VERDACCIO_STORAGE_PATH: options.storage } : {}),
      },
      stdio: 'inherit',
    };
    childProcess = fork(
      getVerdaccioBinPath(),
      createVerdaccioOptions(options, workspaceRoot),
      forkOptions
    );

    childProcess.on('error', (err) => {
      reject(err);
    });
    childProcess.on(
      'message',
      async (message: { verdaccio_started?: boolean }) => {
        if (message?.verdaccio_started !== true) {
          return;
        }
        const address = getVerdaccioAddress(options);
        const url = address ? getVerdaccioListeningUrl(address) : undefined;
        // Dependent tasks start on readiness, so drop a rejected token first
        if (npmAuthTokenSet && url) {
          await removeRejectedNpmAuthToken(options, url);
        }
        if (address) {
          // startLocalRegistry waits for an address on stdout, and Verdaccio 7
          // logs its own at info level, which the generated config hides
          logger.info(`Verdaccio is listening on ${address}`);
        }
        if (process.env.NX_READY_SIGNAL_SOCKET) {
          // Nx versions without signal readiness do not export this API.
          const { emitReadySignal } =
            require('@nx/devkit') as typeof import('@nx/devkit');
          emitReadySignal(url);
        }
      }
    );
    childProcess.on('disconnect', (err: unknown) => {
      reject(err);
    });
    childProcess.on('exit', (code, signal) => {
      if (code === null) code = signalToCode(signal);
      if (code === 0) {
        resolve(code);
      } else {
        reject(code);
      }
    });
  });
}

// Keeps wildcard hosts like Verdaccio's own address line, because
// startLocalRegistry matches the host its caller passes
function getVerdaccioAddress(options: VerdaccioExecutorSchema) {
  const listenAddress = options.listenAddress
    ? `${options.listenAddress}:${options.port}`
    : String(options.port);
  // Verdaccio accepts protocol prefixes without "//" and an empty host.
  const address =
    /^(?:(https?):(?:\/\/)?)?(?:([^/:]*|\[[^\[\]]+\]):)?(\d+)\/?$/.exec(
      listenAddress
    );
  if (!address) return undefined;

  const endpoint = `${address[1] ?? 'http'}://${address[2] || 'localhost'}:${address[3]}/`;
  return URL.canParse(endpoint) ? new URL(endpoint).href : undefined;
}

function getVerdaccioListeningUrl(address: string) {
  const url = new URL(address);
  if (url.hostname === '0.0.0.0') url.hostname = '127.0.0.1';
  if (url.hostname === '[::]') url.hostname = '[::1]';
  return url.href;
}

function createVerdaccioOptions(
  options: VerdaccioExecutorSchema,
  workspaceRoot: string
) {
  const verdaccioArgs: string[] = [];
  if (options.config) {
    verdaccioArgs.push('--config', join(workspaceRoot, options.config));
  } else {
    options.port ??= 4873; // set default port if config is not provided
  }

  if (options.port) {
    const listenAddress = options.listenAddress
      ? `${options.listenAddress}:${options.port.toString()}`
      : options.port.toString();
    verdaccioArgs.push('--listen', listenAddress);
  }
  return verdaccioArgs;
}

function getNpmAuthTokenKey(options: VerdaccioExecutorSchema) {
  return `//${options.listenAddress}:${options.port}/:_authToken`;
}

async function removeRejectedNpmAuthToken(
  options: VerdaccioExecutorSchema,
  registryUrl: string
) {
  if (!(await isPlaceholderAuthTokenRejected(registryUrl))) {
    return;
  }
  try {
    execSync(
      `npm config delete ${getNpmAuthTokenKey(options)} --location ${options.location}`,
      { env, windowsHide: true }
    );
  } catch (e) {
    logger.warn(
      `Failed to remove the npm auth token: ${e instanceof Error ? e.message : String(e)}`
    );
  }
  warnPlaceholderAuthTokenRejected(registryUrl);
}

function setupNpm(options: VerdaccioExecutorSchema): {
  cleanup: () => void;
  authTokenSet: boolean;
} {
  try {
    execSync('npm --version', { env, windowsHide: true });
  } catch (e) {
    return { cleanup: () => {}, authTokenSet: false };
  }

  let npmRegistryPaths: string[] = [];
  const scopes: string[] = ['', ...(options.scopes || [])];

  try {
    scopes.forEach((scope) => {
      const registryName = scope ? `${scope}:registry` : 'registry';
      try {
        npmRegistryPaths.push(
          execSync(
            `npm config get ${registryName} --location ${options.location}`,
            { env, windowsHide: true }
          )
            ?.toString()
            ?.trim()
            ?.replace('\u001b[2K\u001b[1G', '') // strip out ansi codes
        );
        execSync(
          `npm config set ${registryName} http://${options.listenAddress}:${options.port}/ --location ${options.location}`,
          { env, windowsHide: true }
        );

        execSync(
          `npm config set ${getNpmAuthTokenKey(options)}="${PLACEHOLDER_AUTH_TOKEN}" --location ${options.location}`,
          { env, windowsHide: true }
        );

        logger.info(
          `Set npm ${registryName} to http://${options.listenAddress}:${options.port}/`
        );
      } catch (e) {
        throw new Error(
          `Failed to set npm ${registryName} to http://${options.listenAddress}:${options.port}/: ${e instanceof Error ? e.message : String(e)}`
        );
      }
    });

    const cleanup = () => {
      try {
        const currentNpmRegistryPath = execSync(
          `npm config get registry --location ${options.location}`,
          { env, windowsHide: true }
        )
          ?.toString()
          ?.trim()
          ?.replace('\u001b[2K\u001b[1G', ''); // strip out ansi codes
        scopes.forEach((scope, index) => {
          const registryName = scope ? `${scope}:registry` : 'registry';
          if (
            npmRegistryPaths[index] &&
            currentNpmRegistryPath.includes(options.listenAddress)
          ) {
            execSync(
              `npm config set ${registryName} ${npmRegistryPaths[index]} --location ${options.location}`,
              { env, windowsHide: true }
            );
            logger.info(
              `Reset npm ${registryName} to ${npmRegistryPaths[index]}`
            );
          } else {
            execSync(
              `npm config delete ${registryName} --location ${options.location}`,
              {
                env,
                windowsHide: true,
              }
            );
            logger.info('Cleared custom npm registry');
          }
        });
        execSync(
          `npm config delete ${getNpmAuthTokenKey(options)} --location ${options.location}`,
          { env, windowsHide: true }
        );
      } catch (e) {
        throw new Error(
          `Failed to reset npm registry: ${e instanceof Error ? e.message : String(e)}`
        );
      }
    };
    return { cleanup, authTokenSet: true };
  } catch (e) {
    throw new Error(
      `Failed to set npm registry to http://${options.listenAddress}:${options.port}/: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

function getYarnUnsafeHttpWhitelist(isYarnV1: boolean) {
  return !isYarnV1
    ? new Set<string>(
        JSON.parse(
          execSync(`yarn config get unsafeHttpWhitelist --json`, {
            env,
            windowsHide: true,
          }).toString()
        )
      )
    : null;
}

function setYarnUnsafeHttpWhitelist(
  currentWhitelist: Set<string>,
  options: VerdaccioExecutorSchema
) {
  if (currentWhitelist.size > 0) {
    execSync(
      `yarn config set unsafeHttpWhitelist --json '${JSON.stringify(
        Array.from(currentWhitelist)
      )}'` + (options.location === 'user' ? ' --home' : ''),
      { env, windowsHide: true }
    );
  } else {
    execSync(
      `yarn config unset unsafeHttpWhitelist` +
        (options.location === 'user' ? ' --home' : ''),
      { env, windowsHide: true }
    );
  }
}

function setupYarn(options: VerdaccioExecutorSchema) {
  let isYarnV1;
  let yarnRegistryPaths: string[] = [];
  const scopes: string[] = ['', ...(options.scopes || [])];

  try {
    isYarnV1 =
      major(
        execSync('yarn --version', { env, windowsHide: true }).toString().trim()
      ) === 1;
  } catch {
    // This would fail if yarn is not installed which is okay
    return () => {};
  }
  try {
    const registryConfigName = isYarnV1 ? 'registry' : 'npmRegistryServer';

    scopes.forEach((scope) => {
      const scopeName = scope ? `${scope}:` : '';

      yarnRegistryPaths.push(
        execSync(`yarn config get ${scopeName}${registryConfigName}`, {
          env,
          windowsHide: true,
        })
          ?.toString()
          ?.trim()
          ?.replace('\u001b[2K\u001b[1G', '') // strip out ansi codes
      );

      execSync(
        `yarn config set ${scopeName}${registryConfigName} http://${options.listenAddress}:${options.port}/` +
          (options.location === 'user' ? ' --home' : ''),
        { env, windowsHide: true }
      );

      logger.info(
        `Set yarn ${scopeName}registry to http://${options.listenAddress}:${options.port}/`
      );
    });

    const currentWhitelist: Set<string> | null =
      getYarnUnsafeHttpWhitelist(isYarnV1);

    let whitelistedLocalhost = false;

    if (currentWhitelist && !currentWhitelist.has(options.listenAddress)) {
      whitelistedLocalhost = true;
      currentWhitelist.add(options.listenAddress);

      setYarnUnsafeHttpWhitelist(currentWhitelist, options);
      logger.info(
        `Whitelisted http://${options.listenAddress}:${options.port}/ as an unsafe http server`
      );
    }

    return () => {
      try {
        const currentYarnRegistryPath = execSync(
          `yarn config get ${registryConfigName}`,
          { env, windowsHide: true }
        )
          ?.toString()
          ?.trim()
          ?.replace('\u001b[2K\u001b[1G', ''); // strip out ansi codes

        scopes.forEach((scope, index) => {
          const registryName = scope
            ? `${scope}:${registryConfigName}`
            : registryConfigName;

          if (
            yarnRegistryPaths[index] &&
            currentYarnRegistryPath.includes(options.listenAddress)
          ) {
            execSync(
              `yarn config set ${registryName} ${yarnRegistryPaths[index]}` +
                (options.location === 'user' ? ' --home' : ''),
              {
                env,

                windowsHide: true,
              }
            );
            logger.info(
              `Reset yarn ${registryName} to ${yarnRegistryPaths[index]}`
            );
          } else {
            execSync(
              `yarn config ${isYarnV1 ? 'delete' : 'unset'} ${registryName}` +
                (options.location === 'user' ? ' --home' : ''),
              { env, windowsHide: true }
            );
            logger.info(`Cleared custom yarn ${registryConfigName}`);
          }
        });
        if (whitelistedLocalhost) {
          const currentWhitelist = getYarnUnsafeHttpWhitelist(isYarnV1);

          if (currentWhitelist?.has(options.listenAddress)) {
            currentWhitelist.delete(options.listenAddress);

            setYarnUnsafeHttpWhitelist(currentWhitelist, options);
            logger.info(
              `Removed http://${options.listenAddress}:${options.port}/ as an unsafe http server`
            );
          }
        }
      } catch (e) {
        throw new Error(
          `Failed to reset yarn registry: ${e instanceof Error ? e.message : String(e)}`
        );
      }
    };
  } catch (e) {
    throw new Error(
      `Failed to set yarn registry to http://${options.listenAddress}:${options.port}/: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}

export default verdaccioExecutor;
