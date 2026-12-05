// Must be the first import — see enable-compile-cache.ts.
import '../../../utils/enable-compile-cache';
import { performance } from 'node:perf_hooks';

// Time 0 is this process's start, so this is what Node took to reach user code.
const bootstrappedAt = performance.now();
performance.mark(`plugin worker ${process.pid} code loading -- start`);

import {
  consumeMessagesFromSocket,
  parseMessage,
} from '../../../utils/consume-messages-from-socket';
import { logger } from '../../../utils/logger';
import { createSerializableError } from '../../../utils/serializable-error';
import { coerceToError } from '../../error-types';
import { assertNotForeignWorkspaceMessage } from '../../../daemon/message-types/daemon-message';
import type { LoadedNxPlugin } from '../loaded-nx-plugin';
import type { NxPlugin } from '../public-api';
import {
  type EnvReadRecorder,
  type EnvReads,
  recordEnvReads,
} from './env-reads';
import { consumeMessage, isPluginWorkerMessage } from './messaging';
import { setPluginWorkerHostSocket } from './worker-streaming';

import { appendFileSync, unlinkSync } from 'fs';
import { createServer } from 'net';
import { startAnalytics } from '../../../analytics';
import { applyDaemonEnvFromClient } from '../../../daemon/client/daemon-environment';
import { sandboxSocketHint } from '../../../daemon/sandbox-socket-hint';
import { isPermissionDenied } from '../../../utils/permission-errors';
import { SOCKET_REFUSED_EXIT_CODE } from '../../../utils/socket-refused-exit-code';
import { isSandbox } from '../../../utils/is-sandbox';
import { ANALYTICS_INPUTS_ENV } from '../../../analytics/analytics-inputs';
import { REPO_KEY_ENV } from '../../../utils/workspace-id';
import { PACKAGE_MANAGER_ENV } from '../../../utils/host-value';
import '../../../utils/perf-logging';

type Environment = Pick<
  NodeJS.ProcessEnv,
  'NX_PERF_LOGGING' | 'NX_PLUGIN_NO_TIMEOUTS'
>;

const environment: Environment = process.env as Environment;

startAnalytics();

// Measured here because nothing observes measures until perf-logging loads.
performance.measure(`plugin worker ${process.pid} node bootstrap`, {
  start: 0,
  end: bootstrappedAt,
});
performance.mark(`plugin worker ${process.pid} code loading -- end`);
performance.measure(
  `plugin worker ${process.pid} code loading`,
  `plugin worker ${process.pid} code loading -- start`,
  `plugin worker ${process.pid} code loading -- end`
);

// Measures one startup phase of this worker. Each ends now; `start` defaults
// to the process start so the phases read as a timeline.
function measurePhase(phase: string, start = 0): number {
  const end = performance.now();
  performance.measure(`plugin worker ${process.pid} ${phase}`, { start, end });
  return end;
}

let listeningAt: number | undefined;
let connectedAt: number | undefined;

global.NX_GRAPH_CREATION = true;
global.NX_PLUGIN_WORKER = true;
let plugin: LoadedNxPlugin;

// Set by the host when it traces this worker. An env update from the daemon
// replaces the whole environment, so they are put back after one.
const traceEnv = process.env.FSTRACE_OUT
  ? Object.fromEntries(
      [
        'FSTRACE_OUT',
        'FSTRACE_SIP_DIR',
        'LD_PRELOAD',
        'DYLD_INSERT_LIBRARIES',
        ANALYTICS_INPUTS_ENV,
        REPO_KEY_ENV,
        PACKAGE_MANAGER_ENV,
      ]
        .filter((key) => process.env[key] !== undefined)
        .map((key) => [key, process.env[key]])
    )
  : {};

// What the plugin read while loading. Module-scope reads shape every call.
let loadEnvReads: EnvReads | undefined;

// Shared by the eager import and the `load` handler, whichever starts first.
let loadEnvRecorder: EnvReadRecorder | null = null;

// Nx's barrels load first, so its own import-time reads are not recorded as
// the plugin's.
function recordPluginEnvReads() {
  require('../../../devkit-exports');
  require('../../../devkit-internals');
  return recordEnvReads();
}

// The host attributes the reads between a call's markers to that call. Opened
// write-only, so the tracer never records the marker writes as reads.
function markTrace(kind: 'begin' | 'end', traceId: string | undefined) {
  if (traceId && process.env.FSTRACE_OUT) {
    appendFileSync(process.env.FSTRACE_OUT, `!${kind} ${traceId}\n`);
  }
}

/** `target`, recording which of its own properties are read or enumerated. */
function recordFieldReads<T extends object>(target: T, fields: Set<string>): T {
  return new Proxy(target, {
    get(t, key, receiver) {
      if (typeof key === 'string') fields.add(key);
      return Reflect.get(t, key, receiver);
    },
    ownKeys(t) {
      for (const key of Reflect.ownKeys(t)) {
        if (typeof key === 'string') fields.add(key);
      }
      return Reflect.ownKeys(t);
    },
  });
}

/**
 * Runs a graph hook between its trace markers, recording the environment it
 * reads on top of what loading read. With `bypassPluginCaches` the plugin's own
 * result caches are off for the call, so it reads every input.
 */
async function traced<T>(
  traceId: string | undefined,
  bypassPluginCaches: boolean | undefined,
  call: () => T | Promise<T>
): Promise<{ result: T; envReads: EnvReads | undefined }> {
  const pluginCaches = process.env.NX_CACHE_PROJECT_GRAPH;
  if (bypassPluginCaches) {
    process.env.NX_CACHE_PROJECT_GRAPH = 'false';
  }
  markTrace('begin', traceId);
  const envRecorder = traceId ? recordEnvReads() : null;
  try {
    const result = await call();
    const callEnvReads = envRecorder?.stop();
    return {
      result,
      envReads: callEnvReads && {
        names: [...(loadEnvReads?.names ?? []), ...callEnvReads.names],
        all: !!loadEnvReads?.all || callEnvReads.all,
      },
    };
  } finally {
    envRecorder?.stop();
    markTrace('end', traceId);
    if (bypassPluginCaches) {
      if (pluginCaches === undefined) {
        delete process.env.NX_CACHE_PROJECT_GRAPH;
      } else {
        process.env.NX_CACHE_PROJECT_GRAPH = pluginCaches;
      }
    }
  }
}

const socketPath = process.argv[2];
const expectedPluginName = process.argv[3];
// The host's root, passed explicitly rather than re-resolved: a host that set
// its root at runtime would resolve a different one here and drop every
// legitimate message as foreign.
const hostWorkspaceRoot = process.argv[4];

// Positional, so inserting an argument host-side shifts all of them — and the
// symptom is silent and total: an undefined hostWorkspaceRoot makes every
// message look foreign while the host waits out its plugin timeout.
if (!socketPath || !expectedPluginName || !hostWorkspaceRoot) {
  console.error(
    `[plugin-worker] started with an incomplete argument list ` +
      `(socketPath=${socketPath}, pluginName=${expectedPluginName}, hostWorkspaceRoot=${hostWorkspaceRoot}). ` +
      `This is an Nx bug — please report it at https://github.com/nrwl/nx/issues.`
  );
  process.exit(1);
}

// Eager-load args, always passed by the host (`isolated-plugin.ts`): the
// resolved plugin entry point and whether it needs the TS transpiler. They let
// us import the plugin module while the host is still connecting, instead of
// waiting for the `load` message. Deliberately only a path and a flag — the
// plugin's configuration is arbitrary user JSON from `nx.json` and stays on the
// socket, off the command line, which `ps -ww` exposes to any local user.
// The host also spawns this worker with cwd set to the workspace root, so eager
// loading runs in the correct directory without a process.chdir.
const eagerPluginPath: string | undefined = process.argv[5];
const eagerShouldRegisterTSTranspiler = process.argv[6] === '1';

// Resolves to the imported plugin module (not a LoadedNxPlugin — binding the
// module to its configuration needs the `load` message). Populated after
// server.listen() so the socket is ready before we block the event loop with
// synchronous require() calls.
let eagerLoadPromise: Promise<NxPlugin> | null = null;

const CONNECT_TIMEOUT_MS = 30_000;
// Runs in this worker's own loop from the moment it accepts, while the host is
// loading every plugin at once and may sit in a synchronous workspace walk for
// over ten seconds. A host that has died closes the socket; 'end' covers that.
const LOAD_TIMEOUT_MS = 60_000;

let connectErrorTimeout = setErrorTimeout(
  CONNECT_TIMEOUT_MS,
  `The plugin worker for ${expectedPluginName} is exiting as it was not connected to within ${CONNECT_TIMEOUT_MS / 1000} seconds. ` +
    'Plugin workers expect to receive a socket connection from the parent process shortly after being started. ' +
    'If you are seeing this issue, please report it to the Nx team at https://github.com/nrwl/nx/issues.'
);

const server = createServer((socket) => {
  connectErrorTimeout?.clear();
  connectedAt = measurePhase('waiting for host to connect', listeningAt);

  // Make the host-facing socket available to plugin code running in this
  // worker so it can emit log / progress notifications without having
  // the socket threaded through every call site.
  setPluginWorkerHostSocket(socket);

  logger.verbose(
    `[plugin-worker] "${expectedPluginName}" (pid: ${process.pid}) connected`
  );
  // This handles cases where the host process was killed
  // after the worker connected but before the worker was
  // instructed to load the plugin.
  let loadErrorTimeout = setErrorTimeout(
    LOAD_TIMEOUT_MS,
    `Plugin Worker for ${expectedPluginName} is exiting as it did not receive a load message within ${LOAD_TIMEOUT_MS / 1000} seconds of connecting. ` +
      'This likely indicates that the host process was terminated before the worker could be instructed to load the plugin. ' +
      'If you are seeing this issue, please report it to the Nx team at https://github.com/nrwl/nx/issues.'
  );
  socket.on(
    'data',
    consumeMessagesFromSocket(
      (raw) => {
        const message = parseMessage<any>(raw);
        if (!isPluginWorkerMessage(message)) {
          return;
        }
        // Same check the daemon applies to its own socket. Dropped rather than thrown:
        // a stray foreign message must not kill a worker serving its host. The daemon
        // has a response channel and surfaces it to the client instead.
        try {
          assertNotForeignWorkspaceMessage(
            message,
            hostWorkspaceRoot,
            `The Nx plugin worker "${expectedPluginName}" (pid: ${process.pid})`
          );
        } catch (e) {
          logger.verbose(
            `[plugin-worker] ignored a "${message.type}" message: ${
              e instanceof Error ? e.message : e
            }`
          );
          return;
        }
        return consumeMessage(socket, message, {
          load: async ({
            plugin: pluginConfiguration,
            root,
            name,
            pluginPath,
            shouldRegisterTSTranspiler,
          }) => {
            loadErrorTimeout?.clear();
            const loadReceivedAt = measurePhase(
              'waiting for load message',
              connectedAt
            );
            return withErrorHandling(async () => {
              loadEnvRecorder ??= traceEnv.FSTRACE_OUT
                ? recordPluginEnvReads()
                : null;
              try {
                // If we eagerly started importing this exact plugin, await that
                // already-in-progress promise and just bind the configuration the
                // host has now sent, instead of importing from scratch.
                if (eagerLoadPromise && pluginPath === eagerPluginPath) {
                  const { bindPluginModule } = await Promise.resolve(
                    require(require.resolve('../load-resolved-plugin'))
                  );
                  plugin = bindPluginModule(
                    await eagerLoadPromise,
                    pluginConfiguration,
                    name
                  );
                } else {
                  process.chdir(root);
                  const { loadResolvedNxPluginAsync } = await Promise.resolve(
                    require(require.resolve('../load-resolved-plugin'))
                  );

                  // Register the ts-transpiler if we are pointing to a
                  // plain ts file that's not part of a plugin project
                  if (shouldRegisterTSTranspiler) {
                    (
                      require('../transpiler') as typeof import('../transpiler')
                    ).registerPluginTSTranspiler();
                  }
                  plugin = await loadResolvedNxPluginAsync(
                    pluginConfiguration,
                    pluginPath,
                    name
                  );
                }
              } finally {
                loadEnvReads = loadEnvRecorder?.stop();
                loadEnvRecorder = null;
              }
              measurePhase('handling load message', loadReceivedAt);
              measurePhase('ready');
              logger.verbose(
                `[plugin-worker] "${name}" (pid: ${process.pid}) loaded successfully`
              );
              return {
                name: plugin.name,
                include: plugin.include,
                exclude: plugin.exclude,
                createNodesPattern: plugin.createNodes?.[0],
                hasCreateDependencies:
                  'createDependencies' in plugin && !!plugin.createDependencies,
                hasProcessProjectGraph:
                  'processProjectGraph' in plugin &&
                  !!plugin.processProjectGraph,
                hasCreateMetadata:
                  'createMetadata' in plugin && !!plugin.createMetadata,
                hasPreTasksExecution:
                  'preTasksExecution' in plugin && !!plugin.preTasksExecution,
                hasPostTasksExecution:
                  'postTasksExecution' in plugin && !!plugin.postTasksExecution,
                envReads: loadEnvReads,
                success: true as const,
              };
            });
          },
          createNodes: async ({
            configFiles,
            context,
            traceId,
            bypassPluginCaches,
          }) =>
            withErrorHandling(async () => {
              const { result, envReads } = await traced(
                traceId,
                bypassPluginCaches,
                () =>
                  requireHook(plugin, 'createNodes')[1](configFiles, context)
              );
              return { result, envReads, success: true as const };
            }),
          createDependencies: async ({
            context,
            traceId,
            bypassPluginCaches,
          }) =>
            withErrorHandling(async () => {
              const fields = new Set<string>();
              const { result, envReads } = await traced(
                traceId,
                bypassPluginCaches,
                () =>
                  requireHook(
                    plugin,
                    'createDependencies'
                  )(traceId ? recordFieldReads(context, fields) : context)
              );
              return {
                dependencies: result,
                envReads,
                contextReads: traceId ? [...fields] : undefined,
                success: true as const,
              };
            }),
          createMetadata: async ({
            graph,
            context,
            traceId,
            bypassPluginCaches,
          }) =>
            withErrorHandling(async () => {
              const { result, envReads } = await traced(
                traceId,
                bypassPluginCaches,
                () => requireHook(plugin, 'createMetadata')(graph, context)
              );
              return { metadata: result, envReads, success: true as const };
            }),
          preTasksExecution: async ({ context }) =>
            withErrorHandling(async () => {
              const mutations = await requireHook(
                plugin,
                'preTasksExecution'
              )(context);
              return { success: true as const, mutations };
            }),
          postTasksExecution: async ({ context }) =>
            withErrorHandling(() => plugin.postTasksExecution?.(context)),
          setWorkerEnv: (env) =>
            withErrorHandling(() => {
              applyDaemonEnvFromClient(env);
              Object.assign(process.env, traceEnv);
            }),
        });
      },
      (err) => {
        // The host link cannot resynchronize. Exit so the host's 'exit' handler
        // rejects the pending hooks instead of waiting on a reply that the
        // framing failure guarantees will never arrive.
        console.error(err.message);
        socket.destroy();
        process.exit(1);
      }
    )
  );

  // When the host disconnects, clean up and exit.
  socket.on('end', () => {
    socket.destroySoon();
    try {
      unlinkSync(socketPath);
    } catch (e) {}
    process.exit(0);
  });
});

server.on('error', (err: NodeJS.ErrnoException) => {
  // Without this the host only sees "exited before the connection was
  // established"; the errno distinguishes a denied bind from EADDRINUSE.
  console.error(
    `[plugin-worker] "${expectedPluginName}" (pid: ${process.pid}) failed to listen on ${socketPath}: ${err.message}`
  );
  // A bind can fail for reasons permission does not explain (EADDRINUSE from a
  // leftover socket, ENOENT from a reaped socket dir), so print the hint only
  // when the errno proves a refusal or the environment says a sandbox is here.
  const refusedByOs = isPermissionDenied(err);
  if (refusedByOs || isSandbox()) {
    console.error(sandboxSocketHint({ certain: refusedByOs }).join('\n'));
  }
  // The host cannot see this errno, and stderr may be lost with the process, so
  // the exit code is what tells it a refusal happened rather than a crash.
  process.exit(refusedByOs ? SOCKET_REFUSED_EXIT_CODE : 1);
});
// A worker killed without its 'end' handler leaves the socket behind. Colliding
// takes a recycled host pid landing on the same counter *and* the same 4 random
// bytes; the random component is what this unlink rests on, and on Windows it is
// the only barrier, since the endpoint is a namespace object and the mode never
// applies. A failed bind surfaces through the error handler above.
try {
  unlinkSync(socketPath);
} catch {}
server.listen(socketPath, () => {
  listeningAt = measurePhase('until listening');
  logger.verbose(
    `[plugin-worker] "${expectedPluginName}" (pid: ${process.pid}) listening on ${socketPath}`
  );
});

// Kick off the eager import after server.listen() so the socket is available
// before we start loading the plugin. Deferring it to setImmediate lets
// server.listen() finish first, and the import itself overlaps the host's
// connect + load-message round-trip. We resolve the module via
// require(require.resolve(...)) — the same mechanism the load-message fallback
// uses — so it works for both the built .js worker and the ts-node .ts worker.
// (A bare import('../x.js') fails to resolve under the ts-node source path,
// where only the .ts file exists.)
if (eagerPluginPath) {
  eagerLoadPromise = new Promise<NxPlugin>((resolve, reject) => {
    setImmediate(async () => {
      try {
        loadEnvRecorder ??= traceEnv.FSTRACE_OUT
          ? recordPluginEnvReads()
          : null;
        const importStartedAt = performance.now();
        const { importPluginModule } = require(
          require.resolve('../load-resolved-plugin')
        );
        if (eagerShouldRegisterTSTranspiler) {
          (
            require('../transpiler') as typeof import('../transpiler')
          ).registerPluginTSTranspiler();
        }
        const module = await importPluginModule(eagerPluginPath);
        measurePhase('importing plugin', importStartedAt);
        resolve(module);
      } catch (e) {
        reject(e);
      }
    });
  });
  // Suppress unhandledRejection if the eager load fails before the `load`
  // message handler attaches its own handler. The rejection is still
  // propagated when the load handler awaits this promise.
  eagerLoadPromise.catch(() => {});
}

async function withErrorHandling(
  cb: () => void | Promise<void>
): Promise<{ success: true } | { success: false; error: Error }>;
async function withErrorHandling<T>(
  cb: () => T | Promise<T>
): Promise<T | { success: false; error: Error }>;
async function withErrorHandling<T>(
  cb: () => T | Promise<T>
): Promise<T | { success: true } | { success: false; error: Error }> {
  try {
    const result = await cb();
    return result ?? ({ success: true as const } as any);
  } catch (e) {
    return {
      success: false as const,
      error: createSerializableError(coerceToError(e)),
    };
  }
}

function setErrorTimeout(
  timeoutMs: number,
  errorMessage: string
): { clear: () => void } | undefined {
  if (environment.NX_PLUGIN_NO_TIMEOUTS === 'true') {
    return;
  }
  let cleared = false;
  const timeout = setTimeout(() => {
    if (!cleared) {
      console.error(errorMessage);
      process.exit(1);
    }
  }, timeoutMs).unref();
  return {
    clear: () => {
      cleared = true;
      clearTimeout(timeout);
    },
  };
}

const cleanup = () => {
  server.close();
  try {
    unlinkSync(socketPath);
  } catch (e) {}
};

const events = ['SIGINT', 'SIGTERM', 'SIGQUIT'];

events.forEach((event) =>
  process.once(event, () => {
    cleanup();
    process.exit(0);
  })
);
// Cleanup only: process.exit() here would override the real exit code.
process.once('exit', cleanup);
const fatalHandler = (error: unknown) => {
  // Registering this handler suppresses Node's default reporting.
  console.error(error);
  cleanup();
  process.exit(1);
};
process.once('uncaughtException', fatalHandler);
process.once('unhandledRejection', fatalHandler);

function requireHook<K extends keyof LoadedNxPlugin>(
  plugin: LoadedNxPlugin,
  hook: K
): NonNullable<LoadedNxPlugin[K]> {
  const implementation = plugin[hook];
  if (!implementation) {
    throw new Error(`The plugin "${plugin.name}" does not implement ${hook}`);
  }
  return implementation;
}
