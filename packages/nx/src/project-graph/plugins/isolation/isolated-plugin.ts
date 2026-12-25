import { ChildProcess, spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { unlinkSync } from 'fs';
import { Socket } from 'net';
import { Readable, Writable } from 'stream';
import path = require('path');

import type { PluginConfiguration } from '../../../config/nx-json';
import type { ProjectGraph } from '../../../config/project-graph';
import {
  getDaemonClientEnvGeneration,
  getLiveClientBerryEnv,
  withTrustedBerryBinFolders,
} from '../../../daemon/client/daemon-environment';
import { serverLogger } from '../../../daemon/logger';
import {
  sandboxSocketHint,
  type RefusedSocketOperation,
} from '../../../daemon/sandbox-socket-hint';
import { isPermissionDenied } from '../../../utils/permission-errors';
import { SOCKET_REFUSED_EXIT_CODE } from '../../../utils/socket-refused-exit-code';
import { getPluginOsSocketPath } from '../../../daemon/socket-utils';
import {
  consumeMessagesFromSocket,
  describeMessage,
  parseMessage,
} from '../../../utils/consume-messages-from-socket';
import { getPluginResolveConditionNodeArgs } from '../../../plugins/js/utils/typescript';
import { getNxRequirePaths } from '../../../utils/installation-directory';
import { isSandbox } from '../../../utils/is-sandbox';
import { logger } from '../../../utils/logger';
import { ProgressTopics } from '../../../utils/progress-topics';
import { stubTerminalOutputs } from '../task-results-stub';
import { waitForSocketConnection } from '../../../utils/wait-for-socket-connection';
import { workspaceRoot } from '../../../utils/workspace-root';
import type { RawProjectGraphDependency } from '../../project-graph-builder';
import { LoadedNxPlugin } from '../loaded-nx-plugin';
import type { NxPluginCapabilities } from '../nx-plugin-capabilities';
import type {
  CreateDependenciesContext,
  CreateMetadataContext,
  CreateNodesContext,
  CreateNodesResult,
  PostTasksExecutionContext,
  PreTasksExecutionContext,
  ProjectsMetadata,
} from '../public-api';
import { resolveNxPlugin } from '../resolve-plugin';
import type {
  MessageResult,
  PluginWorkerLoadResult,
  PluginWorkerMessage,
  PluginWorkerNotification,
  PluginWorkerResult,
} from './messaging';
import {
  isPluginWorkerNotification,
  isPluginWorkerResult,
  sendMessageOverSocket,
} from './messaging';
import {
  Hook,
  HookCallOptions,
  Phase,
  PluginLifecycleManager,
} from './plugin-lifecycle-manager';
import {
  type CachedHook,
  type CallReads,
  CreateDependenciesCache,
  CreateMetadataCache,
  CreateNodesCache,
  LoadResultCache,
  readCallTrace,
  readLoadTrace,
  startStamp,
  type TraceMarkers,
} from './evaluation-cache';
import type { EnvReads } from './env-reads';
import { describeHooks, readDeclaredManifest } from './plugin-manifest';
import {
  hostValuesForTracedWorker,
  isReadTracingEnabled,
  removeReadLog,
  traceWorkerCommand,
} from './read-tracing';

const PLUGIN_TIMEOUT_HINT_TEXT =
  'As a last resort, you can set NX_PLUGIN_NO_TIMEOUTS=true to bypass this timeout.';

const MINUTES = 10;

// Long enough to bridge the gap between two hook calls that are part of one
// command, e.g. resolving a local plugin and then building the graph.
const SHUTDOWN_GRACE_MS = 1000;

// A worker answers a closed socket at once unless its main thread is blocked.
const WORKER_EXIT_GRACE_MS = 5000;

const MAX_MESSAGE_WAIT =
  process.env.NX_PLUGIN_NO_TIMEOUTS === 'true'
    ? // Registering a timeout prevents the process from exiting
      // if the call to a plugin happens to be the only thing
      // keeping the process alive. As such, even if timeouts are disabled
      // we need to register one. 2147483647 is the max timeout
      // that Node.js allows, and is equivalent to 24.8 days.
      2147483647
    : 1000 * 60 * MINUTES;

export type LoadResultPayload = Extract<
  PluginWorkerLoadResult['payload'],
  { success: true }
>;

/**
 * Loads the plugin in this process when its worker could not be started for the
 * reason given and that is worth degrading for, or rethrows the reason.
 */
export type WorkerFallback = (reason: unknown) => Promise<LoadedNxPlugin>;

export class IsolatedPlugin implements LoadedNxPlugin {
  readonly name: string;
  readonly include?: string[];
  readonly exclude?: string[];

  readonly createNodes?: [
    filePattern: string,
    fn: (
      matchedFiles: string[],
      context: CreateNodesContext,
      options?: HookCallOptions
    ) => Promise<
      Array<readonly [plugin: string, file: string, result: CreateNodesResult]>
    >,
  ];
  readonly createDependencies?: (
    context: CreateDependenciesContext
  ) => Promise<RawProjectGraphDependency[]>;
  readonly createMetadata?: (
    graph: ProjectGraph,
    context: CreateMetadataContext
  ) => Promise<ProjectsMetadata>;
  readonly preTasksExecution?: (
    context: PreTasksExecutionContext
  ) => Promise<NodeJS.ProcessEnv>;
  readonly postTasksExecution?: (
    context: PostTasksExecutionContext
  ) => Promise<void>;

  // Worker state
  private worker: ChildProcess | null = null;
  private socket: Socket | null = null;
  private socketPath: string | null = null;
  private _alive = false;
  private _released = false;
  private _connectPromise: Promise<LoadResultPayload> | null = null;
  private txId = 0;
  private pendingCount = 0;
  /** Counts shutdowns, so a worker that finishes starting after one is not installed. */
  private shutdowns = 0;
  private shutdownTimer: NodeJS.Timeout | null = null;

  // Typed response handlers keyed by transaction ID
  private responseHandlers = new Map<
    string,
    {
      /** The worker the request was sent to. */
      worker: ChildProcess | null;
      onMessage: (msg: PluginWorkerResult) => void;
      onError: (error: Error) => void;
    }
  >();

  // Configuration for restart
  private readonly plugin: PluginConfiguration;
  private readonly root: string;
  private readonly pluginPath: string;
  private readonly shouldRegisterTSTranspiler: boolean;

  private lifecycle: PluginLifecycleManager | undefined;
  private workerHooks = new Set<Hook>();
  private readTrace: TraceMarkers | null = null;
  /** When the traced worker started loading the plugin. */
  private loadStartedNs: bigint | null = null;
  /** The daemon client env generation the worker's env matches. */
  private workerEnvGeneration = 0;
  /**
   * The createNodes call that started last, whether or not a worker ran it.
   * `failure` once it failed. 'worker-stopped' means no worker was running by
   * then, even when Nx shut down the worker of a released plugin.
   */
  private latestCreateNodes: {
    configFiles: string[];
    context: CreateNodesContext;
    failure?: 'error' | 'worker-stopped';
  } | null = null;
  /**
   * The createNodes call that the current worker, or `inProcess`, ran last. A
   * hook that reads createNodes state needs it to be the latest call. Each run
   * is a new object, so running the same call twice still counts as a change.
   */
  private lastRun: { context: CreateNodesContext | null } = { context: null };
  /** Answers the hooks once the plugin's worker was refused. */
  private inProcess: Promise<LoadedNxPlugin> | null = null;
  /**
   * Whether the current worker has answered a hook call. Such a worker holds
   * modules and memos from that call, which a later call uses without reading.
   */
  private workerServedCall = false;
  /**
   * Whether the current worker has answered a hook call that was not traced.
   * What it loaded then is in no entry, so a traced call needs a new worker.
   */
  private workerRanUntraced = false;
  /** Hook calls a worker is answering, and how many have started so far. */
  private activeCalls = 0;
  private startedCalls = 0;
  /** Hook calls waiting for their worker to start, which `activeCalls` leaves out. */
  private startingCalls = 0;
  /**
   * How many first entries in a row each hook failed to store from a fresh
   * worker. A plugin that reads its own cache with plugin caches off never
   * stores, so after two it runs untraced instead of restarting the worker on
   * every call. One failure can be a file edited during the call.
   */
  private readonly unstoredFirstEntries = new Map<CachedHook, number>();
  private loadCache: LoadResultCache<LoadResultPayload> | null = null;
  /** The hooks this instance was set up with before its worker started. */
  private expectedHooks: { hooks: string; declared: boolean } | null = null;
  private exitHandler:
    | ((code: number | null, signal: NodeJS.Signals | null) => void)
    | null = null;

  /**
   * Creates an isolated plugin. When its package's plugin manifest or an
   * earlier load still describes it, it is set up without a worker, which
   * starts on the first hook call, or right away when `createDependencies` has
   * nothing cached.
   */
  static async load(
    plugin: PluginConfiguration,
    root: string,
    index?: number,
    fallBack?: WorkerFallback
  ): Promise<IsolatedPlugin> {
    const moduleName = typeof plugin === 'string' ? plugin : plugin.plugin;
    const { name, pluginPath, shouldRegisterTSTranspiler } =
      await resolveNxPlugin(moduleName, root, getNxRequirePaths(root));

    const instance = new IsolatedPlugin(
      plugin,
      root,
      name,
      pluginPath,
      shouldRegisterTSTranspiler,
      index,
      fallBack
    );

    if (isReadTracingEnabled()) {
      instance.loadCache = new LoadResultCache(name, index, plugin, pluginPath);
      const declared = readDeclaredManifest(
        plugin,
        moduleName,
        pluginPath,
        root
      );
      const known = declared ?? (await instance.loadCache.lookup());
      if (known) {
        instance.expectedHooks = {
          hooks: describeHooks(known),
          declared: !!declared,
        };
        instance.setupHooks(known);
        instance.startEarlyForDependencies(known);
        return instance;
      }
    }

    try {
      instance.setupHooks(await instance.spawnAndConnect());
      return instance;
    } catch (e) {
      // A worker that failed to load is still running, and the caller is about to drop this instance.
      instance.shutdown();
      throw e;
    }
  }

  /**
   * Starts the worker of a plugin whose `createDependencies` has nothing cached
   * to answer from, so it loads while createNodes runs instead of after.
   */
  private startEarlyForDependencies(known: LoadResultPayload): void {
    if (
      !known.hasCreateDependencies ||
      (cachesDependencies(known) &&
        new CreateDependenciesCache(
          this.name,
          this.index,
          this.plugin,
          this.pluginPath
        ).hasEntry())
    ) {
      return;
    }
    this.ensureAlive().catch((e) => {
      logger.verbose(
        `[isolated-plugin] could not start "${this.name}" early: ${e}`
      );
    });
  }

  private constructor(
    plugin: PluginConfiguration,
    root: string,
    name: string,
    pluginPath: string,
    shouldRegisterTSTranspiler: boolean,
    public readonly index?: number,
    private readonly fallBack?: WorkerFallback
  ) {
    this.plugin = plugin;
    this.root = root;
    this.name = name;
    this.pluginPath = pluginPath;
    this.shouldRegisterTSTranspiler = shouldRegisterTSTranspiler;
  }

  capabilities(): NxPluginCapabilities {
    return {
      createNodesPattern: this.createNodes?.[0],
      hasCreateDependencies: !!this.createDependencies,
      hasCreateMetadata: !!this.createMetadata,
      hasPreTasksExecution: !!this.preTasksExecution,
      hasPostTasksExecution: !!this.postTasksExecution,
    };
  }

  private async spawnAndConnect(): Promise<LoadResultPayload> {
    const startedNs = isReadTracingEnabled() ? startStamp() : null;
    const envGeneration = getDaemonClientEnvGeneration();
    const shutdowns = this.shutdowns;
    const { worker, socket, socketPath, readTrace } = await startPluginWorker(
      this.name,
      this.root,
      this.pluginPath,
      this.shouldRegisterTSTranspiler
    );
    if (this.shutdowns !== shutdowns) {
      retireWorker(worker, socket, socketPath);
      if (readTrace) {
        removeReadLog(readTrace.logPath);
      }
      throw new Error(
        `Plugin worker "${this.name}" was shut down before it loaded.`
      );
    }
    this.dropReadTrace();
    this.lastRun = { context: null };
    this.workerServedCall = false;
    this.workerRanUntraced = false;
    this.worker = worker;
    this.socket = socket;
    this.socketPath = socketPath;
    this.readTrace = readTrace;
    this.loadStartedNs = startedNs;
    this.workerEnvGeneration = envGeneration;

    this.registerProcessMetrics();

    this.exitHandler = (code: number | null, signal: NodeJS.Signals | null) => {
      if (worker === this.worker) {
        this.markUnusable();
      }
      this.failPendingRequests(
        new Error(
          `Plugin worker "${this.name}" exited unexpectedly ${describeWorkerExit(
            code,
            signal
          )}.`
        ),
        worker
      );
    };
    worker.on('exit', this.exitHandler);

    socket.on(
      'data',
      consumeMessagesFromSocket(
        (raw) => this.handleSocketData(raw, worker),
        (err) => {
          // The worker may still be running here; it is the stream that failed, so
          // reporting this as an exit would send whoever reads it hunting for a
          // dead process.
          this.handleFramingFailure(socket, err, worker);
        }
      )
    );

    const loadSentAt = performance.now();
    const { envReads, ...loadResult } = await this.sendLoadMessage().finally(
      () =>
        performance.measure(`load-plugin-worker:${this.name}`, {
          start: loadSentAt,
          end: performance.now(),
        })
    );
    this.checkExpectedHooks(loadResult);
    const trace = readTrace && readLoadTrace(readTrace);
    // Every call's trace includes the load, so a worker whose load went
    // untraced, as on a kernel the tracer cannot use, runs as if untraced.
    if (readTrace && !trace) {
      logger.verbose(
        `[isolated-plugin] "${this.name}" loaded untraced, so its hook results are not cached`
      );
      this.dropReadTrace();
    }
    if (
      this.loadCache &&
      trace &&
      envReads &&
      startedNs &&
      this.envHeldSince(envGeneration)
    ) {
      try {
        this.loadCache.store(
          loadResult,
          { ...trace, env: envReads },
          startedNs
        );
      } catch (e) {
        logger.verbose(
          `[isolated-plugin] could not cache the load result for "${this.name}": ${e}`
        );
      }
    }
    return loadResult;
  }

  /** Reports a plugin whose worker registers other hooks than it was set up with. */
  private checkExpectedHooks(loaded: LoadResultPayload): void {
    const expected = this.expectedHooks;
    this.expectedHooks = null;
    if (!expected || describeHooks(loaded) === expected.hooks) {
      return;
    }
    if (expected.declared) {
      logger.warn(
        `The Nx plugin "${this.name}" registers different hooks than its plugin manifest ("nx-plugins" in package.json) declares. Nx calls only the declared hooks.`
      );
    } else {
      logger.verbose(
        `[isolated-plugin] "${this.name}" registers different hooks than its cached load result; the next load uses the new one`
      );
    }
  }

  /**
   * Drops the worker from service without judging why. The next hook call
   * that needs the worker respawns it through `ensureAlive`.
   */
  private markUnusable(): void {
    this._alive = false;
    this._connectPromise = null;
    if (this.worker?.stdout) {
      this.worker.stdout.unpipe(process.stdout);
    }
    if (this.worker?.stderr) {
      this.worker.stderr.unpipe(process.stderr);
    }
  }

  private async restartWorker(): Promise<void> {
    logger.verbose(
      `[isolated-plugin] restarting the worker for "${this.name}" to record what it reads`
    );
    this.shutdown();
    await this.ensureAlive();
  }

  private dropReadTrace(): void {
    if (this.readTrace) {
      removeReadLog(this.readTrace.logPath);
      this.readTrace = null;
    }
  }

  /** Stops `worker` if it still serves this plugin; the next call respawns it. */
  private stopUnresponsiveWorker(
    worker: ChildProcess | null,
    error: Error
  ): void {
    if (!worker || worker !== this.worker) return;
    this.failPendingRequests(error, worker);
    this.shutdown();
  }

  /** Fails the requests sent to `worker`, which will not answer them. */
  private failPendingRequests(error: Error, worker: ChildProcess | null): void {
    for (const [tx, pending] of [...this.responseHandlers]) {
      if (pending.worker === worker) {
        this.responseHandlers.delete(tx);
        pending.onError(error);
      }
    }
  }

  private handleFramingFailure(
    socket: Socket,
    error: Error,
    owner: ChildProcess | null
  ): void {
    const framingError = new Error(
      `Plugin worker "${this.name}" sent a message the host could not read, ` +
        `so its connection was dropped. ${error.message}`
    );

    if (owner === this.worker) {
      this.markUnusable();
    }
    socket.destroy();

    if (![...this.responseHandlers.values()].some((p) => p.worker === owner)) {
      console.error(framingError.message);
    } else {
      this.failPendingRequests(framingError, owner);
    }
  }

  /**
   * Ensures the worker is alive, restarting it if necessary.
   * Called before each hook execution to handle plugins that were
   * eagerly shutdown (e.g., post-task-only plugins).
   *
   * Uses a stored promise to coalesce concurrent restart attempts
   * so that only one worker is ever spawned at a time.
   */
  private async ensureAlive(): Promise<void> {
    if (this._alive) {
      return;
    }

    if (!this._connectPromise) {
      logger.verbose(`[plugin-client] restarting worker for "${this.name}"`);
      const connecting = this.spawnAndConnect().catch((err) => {
        // Clear the cached promise so subsequent calls can retry
        // instead of re-awaiting a permanently-rejected promise.
        if (this._connectPromise === connecting) {
          this._connectPromise = null;
        }
        throw err;
      });
      this._connectPromise = connecting;
    }

    // A respawn reloads the plugin under the current env, which can drop hooks.
    this.workerHooks = new Set(offeredHooks(await this._connectPromise));
  }

  private handleSocketData(raw: Buffer, owner: ChildProcess): void {
    let message: any;
    try {
      message = parseMessage<any>(raw);
    } catch (e) {
      // Runs inside a synchronous socket 'data' callback, so a throw here
      // becomes an uncaughtException in the host process rather than a failed
      // plugin call.
      logger.error(
        `[plugin-client] "${this.name}" sent a message that could not be parsed: ${
          e instanceof Error ? e.message : e
        }\nReceived: ${describeMessage(raw)}`
      );
      return;
    }
    if (isPluginWorkerNotification(message)) {
      handlePluginWorkerNotification(message);
      return;
    }
    if (!isPluginWorkerResult(message)) {
      return;
    }
    const pending = this.responseHandlers.get(message.tx);
    if (pending?.worker === owner) {
      this.responseHandlers.delete(message.tx);
      pending.onMessage(message);
    }
  }

  private sendLoadMessage(): Promise<LoadResultPayload> {
    const worker = this.worker;
    const socket = this.socket;
    if (!worker || !socket) {
      return Promise.reject(
        new Error('The plugin worker socket is not connected')
      );
    }
    return new Promise((resolve, reject) => {
      const tx = this.generateTxId('load');

      const timeout = setTimeout(() => {
        this.responseHandlers.delete(tx);
        const error = new Error(
          `Loading "${
            typeof this.plugin === 'string' ? this.plugin : this.plugin.plugin
          }" timed out after ${MINUTES} minutes. ${PLUGIN_TIMEOUT_HINT_TEXT}`
        );
        reject(error);
        this.stopUnresponsiveWorker(worker, error);
      }, MAX_MESSAGE_WAIT);

      this.responseHandlers.set(tx, {
        worker,
        onMessage: (msg) => {
          clearTimeout(timeout);
          if (msg.type !== 'loadResult') {
            reject(new Error(`Expected loadResult, got ${msg.type}`));
            return;
          }
          const payload = msg.payload as PluginWorkerLoadResult['payload'];
          if (payload.success === false) {
            reject(payload.error);
          } else if (worker !== this.worker) {
            reject(
              new Error(
                `Plugin worker "${this.name}" was shut down before it loaded.`
              )
            );
          } else {
            this._alive = true;
            resolve(payload);
          }
        },
        onError: (error) => {
          clearTimeout(timeout);
          reject(error);
        },
      });

      try {
        sendMessageOverSocket(socket, {
          type: 'load',
          payload: {
            plugin: this.plugin,
            root: this.root,
            name: this.name,
            pluginPath: this.pluginPath,
            shouldRegisterTSTranspiler: this.shouldRegisterTSTranspiler,
          },
          tx,
        });
      } catch (e) {
        clearTimeout(timeout);
        this.responseHandlers.delete(tx);
        reject(e);
      }
    });
  }

  private setupHooks(loadResult: LoadResultPayload): void {
    // These are set via Object.defineProperty to work around readonly
    (this as { name: string }).name = loadResult.name;
    (this as { include?: string[] }).include = loadResult.include;
    (this as { exclude?: string[] }).exclude = loadResult.exclude;

    const registeredHooks = offeredHooks(loadResult);
    this.workerHooks = new Set(registeredHooks);

    const lifecycle = new PluginLifecycleManager(registeredHooks);
    this.lifecycle = lifecycle;

    const shutdown = (hookName: Hook) => this.shutdownIfInactive(hookName);
    const wrap = <TArgs extends unknown[], TReturn>(
      hook: Hook,
      hookFn: (...args: TArgs) => Promise<TReturn>,
      withdrawn: () => TReturn,
      // Answers without the worker, so a stopped worker is not restarted.
      cached?: (...args: TArgs) => Promise<TReturn | null> | undefined,
      options?: HookCallOptions
    ) =>
      lifecycle.wrapHook(
        hook,
        async (...args: TArgs) => {
          // Awaited only when there is a lookup, so a call without one reaches
          // ensureAlive in the same tick, as a concurrent setWorkerEnv expects.
          const lookup = cached?.(...args);
          const hit = lookup && (await lookup);
          if (hit) {
            return hit;
          }
          this.cancelScheduledShutdown();
          if (!this.inProcess) {
            this.startingCalls++;
            try {
              await this.ensureAlive();
              this.startingCalls--;
            } catch (e) {
              this.startingCalls--;
              // A worker that failed to load is still running.
              if (this._released) {
                shutdown(hook);
              }
              if (!this.fallBack) throw e;
              if (!this.inProcess) {
                this.lastRun = { context: null };
                // A promise, so calls refused together load the plugin once.
                this.inProcess = this.fallBack(e).catch((reason) => {
                  this.inProcess = null;
                  throw reason;
                });
              }
            }
          }
          if (this.inProcess) {
            return runInProcess(await this.inProcess, hook, args, withdrawn);
          }
          this.activeCalls++;
          this.startedCalls++;
          try {
            if (!this.workerHooks.has(hook)) {
              return withdrawn();
            }
            return await hookFn(...args);
          } finally {
            this.activeCalls--;
            this.workerServedCall = true;
            // A released plugin still answers, then shuts its worker straight back down.
            if (this._released) {
              shutdown(hook);
            }
          }
        },
        () => this.scheduleShutdown(hook),
        options
      );

    const runInProcess = async <TArgs extends unknown[], TReturn>(
      plugin: LoadedNxPlugin,
      hook: Hook,
      args: TArgs,
      withdrawn: () => TReturn
    ): Promise<TReturn> => {
      const createNodes = plugin.createNodes?.[1];
      const readsCreateNodesState =
        (hook === 'createDependencies' && !loadResult.standaloneDependencies) ||
        (hook === 'createMetadata' && !loadResult.standaloneMetadata);
      const run = (hook === 'createNodes' ? createNodes : plugin[hook]) as
        | ((...args: TArgs) => Promise<TReturn>)
        | undefined;
      if (!run) {
        return withdrawn();
      }
      if (hook === 'createNodes') {
        this.lastRun = { context: args[1] as CreateNodesContext };
      }
      return readsCreateNodesState && createNodes
        ? this.afterLatestCreateNodes(createNodes, () => run(...args))
        : run(...args);
    };

    // Each cache is looked up and stored only while the cache is enabled, which
    // is checked per call so turning it off reaches a running daemon.
    const cacheArgs = [
      this.name,
      this.index,
      this.plugin,
      this.pluginPath,
    ] as const;
    const nodesCache = loadResult.createNodesPattern
      ? new CreateNodesCache(...cacheArgs)
      : null;
    // Until a plugin says otherwise, a hook may read state that an earlier one
    // left in the worker.
    const depsFromCreateNodes =
      !!nodesCache &&
      !!loadResult.hasCreateDependencies &&
      !loadResult.standaloneDependencies;

    if (nodesCache && loadResult.createNodesPattern) {
      const sendCreateNodes = async (
        configFiles: string[],
        ctx: CreateNodesContext
      ) => {
        const result = await this.callTraced(
          'createNodes',
          nodesCache,
          (trace) => {
            this.lastRun = { context: ctx };
            return this.sendRequest('createNodes', {
              configFiles,
              context: ctx,
              ...trace,
            });
          },
          (result, call, startedNs, bypassed) =>
            nodesCache.store(
              configFiles,
              ctx,
              result.result,
              call,
              startedNs,
              bypassed
            )
        );
        return result.result;
      };
      const cachedCreateNodes = (
        configFiles: string[],
        ctx: CreateNodesContext
      ) => {
        this.latestCreateNodes = { configFiles, context: ctx };
        nodesCache.startCall(ctx);
        if (configFiles.length === 0 && isReadTracingEnabled()) {
          // Nothing matched, so there is nothing to start a worker for.
          nodesCache.stamp = 'no-config-files';
          return Promise.resolve([]);
        }
        return this.lookup(() => nodesCache.lookup(configFiles, ctx));
      };
      const createNodes = wrap(
        'createNodes',
        sendCreateNodes,
        () => [],
        cachedCreateNodes
      );
      const createNodesStandalone = wrap(
        'createNodes',
        sendCreateNodes,
        () => [],
        cachedCreateNodes,
        { standalone: true }
      );
      (this as { createNodes: IsolatedPlugin['createNodes'] }).createNodes = [
        loadResult.createNodesPattern,
        async (configFiles, ctx, options) => {
          try {
            return await (options?.standalone
              ? createNodesStandalone(configFiles, ctx)
              : createNodes(configFiles, ctx));
          } catch (e) {
            if (this.latestCreateNodes?.context === ctx) {
              this.latestCreateNodes.failure = this.createNodesFailure();
            }
            throw e;
          }
        },
      ];
    }

    if (loadResult.hasCreateDependencies) {
      const depsCache = new CreateDependenciesCache(...cacheArgs);
      // Undefined when the dependencies are not cached, or cannot be keyed to
      // the createNodes entry they were replayed from.
      const createNodesStamp = () =>
        !cachesDependencies(loadResult)
          ? undefined
          : depsFromCreateNodes
            ? (nodesCache?.stamp ?? undefined)
            : '';
      (
        this as { createDependencies: IsolatedPlugin['createDependencies'] }
      ).createDependencies = wrap(
        'createDependencies',
        async (ctx) => {
          const stamp = createNodesStamp();
          const result = await this.callTraced(
            'createDependencies',
            depsCache,
            (trace) => {
              const send = () => {
                // A trace id means the result will be stored.
                if (trace.traceId) {
                  depsCache.pinFileMap(ctx);
                }
                return this.sendRequest('createDependencies', {
                  context: ctx,
                  ...trace,
                });
              };
              // Inside the traced call, so its file reads count toward the entry.
              return depsFromCreateNodes
                ? this.sendAfterCreateNodes(trace, send)
                : send();
            },
            stamp === undefined
              ? null
              : (result, call, startedNs, bypassed) =>
                  depsCache.store(
                    ctx,
                    result.dependencies,
                    call,
                    startedNs,
                    bypassed,
                    // Untraced field reads leave nothing to narrow the key to.
                    result.contextReads ?? Object.keys(ctx),
                    stamp
                  )
          );
          return result.dependencies;
        },
        () => [],
        (ctx) => {
          const stamp = createNodesStamp();
          return stamp === undefined
            ? undefined
            : this.lookup(() => depsCache.lookup(ctx, stamp));
        }
      );
    }

    if (loadResult.hasCreateMetadata) {
      const metadataCache = new CreateMetadataCache(...cacheArgs);
      // A metadata entry records none of the earlier graph hooks' reads, so it
      // holds only for a createMetadata that takes nothing from them.
      const cacheMetadata =
        !!loadResult.standaloneMetadata ||
        (!loadResult.createNodesPattern && !loadResult.hasCreateDependencies);
      (
        this as { createMetadata: IsolatedPlugin['createMetadata'] }
      ).createMetadata = wrap(
        'createMetadata',
        async (graph, ctx) => {
          const result = await this.callTraced(
            'createMetadata',
            metadataCache,
            (trace) => {
              const send = () =>
                this.sendRequest('createMetadata', {
                  graph,
                  context: ctx,
                  ...trace,
                });
              return nodesCache && !loadResult.standaloneMetadata
                ? this.sendAfterCreateNodes(trace, send)
                : send();
            },
            cacheMetadata
              ? (result, call, startedNs, bypassed) =>
                  metadataCache.store(
                    graph,
                    ctx,
                    result.metadata,
                    call,
                    startedNs,
                    bypassed
                  )
              : null
          );
          return result.metadata;
        },
        () => ({}),
        cacheMetadata
          ? (graph, ctx) => this.lookup(() => metadataCache.lookup(graph, ctx))
          : undefined
      );
    }

    if (loadResult.hasPreTasksExecution) {
      (
        this as { preTasksExecution: IsolatedPlugin['preTasksExecution'] }
      ).preTasksExecution = wrap(
        'preTasksExecution',
        async (context) => {
          this.workerRanUntraced = true;
          const result = await this.sendRequest('preTasksExecution', {
            context,
          });
          if (result.success === false) {
            throw result.error;
          }
          return result.mutations;
        },
        () => ({})
      );
    }

    if (loadResult.hasPostTasksExecution) {
      (
        this as { postTasksExecution: IsolatedPlugin['postTasksExecution'] }
      ).postTasksExecution = wrap(
        'postTasksExecution',
        async (context) => {
          this.workerRanUntraced = true;
          const result = await this.sendRequest('postTasksExecution', {
            context: stubTerminalOutputs(context),
          });
          if (result.success === false) {
            throw result.error;
          }
        },
        () => undefined
      );
    }

    // Shut down immediately if no graph phase hooks
    if (lifecycle.shouldShutdownImmediately()) {
      this.shutdown();
    }
  }

  /** A cache lookup that never fails the hook, or nothing while the cache is off. */
  private lookup<T>(
    read: () => Promise<T | null>
  ): Promise<T | null> | undefined {
    if (!isReadTracingEnabled()) {
      return undefined;
    }
    return read().catch((e) => {
      logger.verbose(
        `[isolated-plugin] could not read cached results for "${this.name}": ${e}`
      );
      return null;
    });
  }

  /**
   * Sends a graph hook call, traced while the cache is enabled and the result
   * can be stored, and stores its result with what the call read. The first
   * entry has no inputs to carry forward, so it comes from a call made with
   * plugin caches off.
   */
  private async callTraced<
    R extends
      | { success: true; envReads?: EnvReads }
      | { success: false; error: Error },
  >(
    hook: CachedHook,
    cache: { canCarryForward(): boolean; forget(): void },
    send: (trace: {
      traceId?: string;
      bypassPluginCaches: boolean;
    }) => Promise<R>,
    store:
      | ((
          result: Extract<R, { success: true }>,
          call: CallReads,
          startedNs: bigint,
          bypassedPluginCaches: boolean
        ) => Promise<boolean>)
      | null
  ): Promise<Extract<R, { success: true }>> {
    const latestCreateNodes = this.latestCreateNodes;
    // With no inputs to carry forward, the call must read everything, which
    // only a worker that has answered no other call does. Any call must run
    // alone, or it could use what another one loaded and not read it.
    const traceable =
      !!store &&
      isReadTracingEnabled() &&
      (this.unstoredFirstEntries.get(hook) ?? 0) < 2;
    const firstEntry =
      traceable &&
      !!this.readTrace &&
      (this.workerRanUntraced || !cache.canCarryForward());
    let alone = this.activeCalls === 1;
    if (alone && firstEntry && this.workerServedCall) {
      // A restart would fail a pending `setWorkerEnv`.
      alone = this.pendingCount === 0;
      if (alone) {
        await this.restartWorker();
        // Another call can reach the new worker while it starts.
        alone = this.activeCalls === 1;
      }
    }
    const startedCalls = this.startedCalls;
    const readTrace = traceable && alone ? this.readTrace : null;
    const traceId = readTrace ? this.generateTxId(`${hook}Trace`) : undefined;
    const startedNs = readTrace ? startStamp() : null;
    const bypassPluginCaches = !!startedNs && firstEntry;
    const envGeneration = getDaemonClientEnvGeneration();
    let stored = false;
    try {
      const result = await send({ traceId, bypassPluginCaches });
      if (result.success === false) {
        throw result.error;
      }
      const ok = result as Extract<R, { success: true }>;
      const envHeld = this.envHeldSince(envGeneration);
      // A call that started meanwhile can have replaced state this one used. A
      // createNodes answered from cache does so when a later hook replays it.
      const overlapped =
        this.startedCalls !== startedCalls ||
        (hook !== 'createNodes' &&
          this.latestCreateNodes !== latestCreateNodes);
      if (!envHeld && store && readTrace) {
        logger.verbose(
          `[isolated-plugin] not caching ${hook} results for "${this.name}": the environment changed while it ran`
        );
      }
      if (overlapped && store && readTrace) {
        logger.verbose(
          `[isolated-plugin] not caching ${hook} results for "${this.name}": another hook call started while it ran`
        );
      }
      if (
        envHeld &&
        !overlapped &&
        store &&
        readTrace &&
        traceId &&
        startedNs &&
        ok.envReads
      ) {
        try {
          const trace = readCallTrace(readTrace, traceId);
          if (trace) {
            stored = await store(
              ok,
              {
                ...trace,
                env: ok.envReads,
                loadStartedNs: this.loadStartedNs ?? undefined,
              },
              startedNs,
              bypassPluginCaches
            );
          } else {
            logger.verbose(
              `[isolated-plugin] not caching ${hook} results for "${this.name}": the read trace is incomplete`
            );
          }
        } catch (e) {
          logger.verbose(
            `[isolated-plugin] could not cache ${hook} results for "${this.name}": ${e}`
          );
        }
        if (bypassPluginCaches) {
          const unstored = stored
            ? 0
            : (this.unstoredFirstEntries.get(hook) ?? 0) + 1;
          this.unstoredFirstEntries.set(hook, unstored);
          if (unstored === 2) {
            logger.verbose(
              `[isolated-plugin] not caching ${hook} for "${this.name}" again: it could not be cached from a fresh worker twice`
            );
          }
        }
      }
      return ok;
    } finally {
      // The call may have filled the plugin's caches with results whose reads
      // the entry does not hold. With the cache off, nothing may open its
      // database. `canCarryForward` notices caches that were rewritten.
      if (!stored && isReadTracingEnabled()) cache.forget();
      if (!traceId) this.workerRanUntraced = true;
    }
  }

  /**
   * Runs the latest createNodes again unless it is the last one that ran, then
   * `next`, in the same tick so no other call runs in between. A call that may
   * have stopped its worker runs again only to replace an older call's state.
   */
  private async afterLatestCreateNodes<T>(
    replay: (
      configFiles: string[],
      context: CreateNodesContext
    ) => Promise<unknown>,
    next: () => Promise<T>
  ): Promise<T> {
    while (
      this.latestCreateNodes &&
      this.latestCreateNodes.context !== this.lastRun.context &&
      !(
        this.latestCreateNodes.failure === 'worker-stopped' &&
        !this.lastRun.context
      )
    ) {
      const latest = this.latestCreateNodes;
      const lastRun = this.lastRun;
      try {
        await replay(latest.configFiles, latest.context);
      } catch (e) {
        // A call that failed already reported it, and later hooks still run.
        if (!latest.failure) throw e;
        latest.failure = this.createNodesFailure();
        if (!this.inProcess) await this.ensureAlive();
      }
      // Otherwise another call ran meanwhile, and may have replaced the state.
      if (this.lastRun === lastRun) {
        this.lastRun = { context: latest.context };
      }
    }
    return next();
  }

  private createNodesFailure(): 'error' | 'worker-stopped' {
    return this._alive ? 'error' : 'worker-stopped';
  }

  /** Calls `send` once the worker has the latest createNodes state. */
  private sendAfterCreateNodes<T>(
    trace: { traceId?: string; bypassPluginCaches: boolean },
    send: () => Promise<T>
  ): Promise<T> {
    // A worker that dropped createNodes answered it empty, leaving nothing to replay.
    if (!this.workerHooks.has('createNodes')) {
      return send();
    }
    return this.afterLatestCreateNodes(async (configFiles, context) => {
      const result = await this.sendRequest('createNodes', {
        configFiles,
        context,
        ...trace,
      });
      if (result.success === false) {
        throw result.error;
      }
    }, send);
  }

  private generateTxId(type: string): string {
    return `${this.name}:${this.worker?.pid ?? ''}:${type}:${this.txId++}`;
  }

  private sendRequest<TType extends PluginWorkerMessage['type']>(
    type: TType,
    payload: Extract<PluginWorkerMessage, { type: TType }>['payload']
  ): Promise<MessageResult<TType>['payload']> {
    const worker = this.worker;
    const socket = this.socket;
    if (!this._alive || !worker || !socket) {
      // Nothing would answer, so the request would wait for its timeout.
      return Promise.reject(
        new Error(`Plugin worker "${this.name}" is not running.`)
      );
    }
    const tx = this.generateTxId(type);
    this.pendingCount++;

    return new Promise<MessageResult<TType>['payload']>((resolve, reject) => {
      const expectedResultType = `${type}Result`;

      const timeout = setTimeout(() => {
        this.responseHandlers.delete(tx);
        this.pendingCount--;
        const error = new Error(
          `${this.name} timed out after ${MINUTES} minutes during ${type}. ${PLUGIN_TIMEOUT_HINT_TEXT}`
        );
        reject(error);
        this.stopUnresponsiveWorker(worker, error);
      }, MAX_MESSAGE_WAIT);

      this.responseHandlers.set(tx, {
        worker,
        onMessage: (msg) => {
          clearTimeout(timeout);
          this.pendingCount--;

          if (msg.type !== expectedResultType) {
            reject(
              new Error(`Expected ${expectedResultType}, got ${msg.type}`)
            );
            return;
          }

          resolve(msg.payload as MessageResult<TType>['payload']);
        },
        onError: (error) => {
          clearTimeout(timeout);
          this.pendingCount--;
          reject(error);
        },
      });

      try {
        sendMessageOverSocket(socket, {
          type,
          payload,
          tx,
        } as PluginWorkerMessage);
      } catch (e) {
        clearTimeout(timeout);
        this.responseHandlers.delete(tx);
        this.pendingCount--;
        reject(e);
      }
    });
  }

  private scheduleShutdown(hookName: Hook): void {
    this.cancelScheduledShutdown();
    this.shutdownTimer = setTimeout(() => {
      this.shutdownTimer = null;
      this.shutdownIfInactive(hookName);
    }, SHUTDOWN_GRACE_MS);
    // The worker exits on its own once this process closes its socket.
    this.shutdownTimer.unref();
  }

  private cancelScheduledShutdown(): void {
    if (this.shutdownTimer) {
      clearTimeout(this.shutdownTimer);
      this.shutdownTimer = null;
    }
  }

  private shutdownIfInactive(hookName: Hook | 'setWorkerEnv'): void {
    if (this.pendingCount > 0 || this.startingCalls > 0) {
      logger.verbose(
        `[isolated-plugin] worker for "${this.name}" has ${this.pendingCount} pending request(s) and ${this.startingCalls} call(s) waiting for it to start, not shutting down yet`
      );
      return;
    }
    logger.verbose(
      `[isolated-plugin] shutting down worker for "${this.name}" after ${hookName}`
    );
    this.shutdown();
  }

  /**
   * Whether the worker ran under the env a cache key hashes now: the daemon's
   * env has not changed since `generation`, and the worker had it then.
   */
  private envHeldSince(generation: number): boolean {
    return (
      getDaemonClientEnvGeneration() === generation &&
      this.workerEnvGeneration === generation
    );
  }

  async setWorkerEnv(env: Record<string, string>): Promise<void> {
    // A restart may have spawned under the previous client env but not yet
    // finished loading. Wait for that worker so it receives the update too.
    // Do not start a stopped worker solely to forward env: its next spawn
    // will inherit the daemon's already-updated environment.
    if (!this._alive && this._connectPromise) {
      await this._connectPromise;
    }
    if (!this._alive) {
      return;
    }
    // The update reaches the worker before any request sent after it.
    this.workerEnvGeneration = getDaemonClientEnvGeneration();
    const worker = this.worker;
    try {
      const result = await this.sendRequest('setWorkerEnv', env);
      if (result.success === false) {
        throw result.error;
      }
    } finally {
      // A hook call that is running stops a released worker itself.
      if (this._released && worker === this.worker && this.activeCalls === 0) {
        this.shutdownIfInactive('setWorkerEnv');
      }
    }
  }

  notifyPhaseAborted(phase: Phase, lastCompletedHook: Hook): void {
    if (this.lifecycle?.notifyPhaseAborted(phase, lastCompletedHook)) {
      this.scheduleShutdown(lastCompletedHook);
    }
  }

  /**
   * Like `shutdown`, but for good: a later hook call still answers, then shuts
   * the worker back down instead of leaving a respawned one running.
   */
  dispose(): void {
    this._released = true;
    // A hook call that is starting or running shuts the worker down once it settles.
    if (this.activeCalls === 0 && this.startingCalls === 0) {
      this.shutdown();
    }
  }

  shutdown(): void {
    this.cancelScheduledShutdown();
    this.shutdowns++;
    this._connectPromise = null;
    // Not `_alive`: that is only set once the worker answers a load, so gating
    // on it would leave a worker that never got that far running.
    if (!this.worker && !this.socket) return;
    const loading = !this._alive;
    this._alive = false;

    const worker = this.worker;
    if (worker) {
      if (this.exitHandler) {
        worker.off('exit', this.exitHandler);
      }
      const failPending = (before: string) =>
        this.failPendingRequests(
          new Error(
            `Plugin worker "${this.name}" was shut down before it ${before}.`
          ),
          worker
        );
      // A load it answers now would bring back a worker this lets go.
      if (loading) {
        failPending('loaded');
      }
      // Answers already on their way are still read until the worker exits.
      if (hasExited(worker)) {
        failPending('answered');
      } else {
        worker.once('exit', () => failPending('answered'));
      }
    }
    retireWorker(worker, this.socket, this.socketPath);

    this.worker = null;
    this.socket = null;
    this.socketPath = null;
    this.exitHandler = null;
    this.dropReadTrace();
  }

  private registerProcessMetrics(): void {
    if (!this.worker?.pid) return;
    (async () => {
      try {
        const { isOnDaemon } = await require(
          require.resolve('../../../daemon/is-on-daemon')
        );
        if (!isOnDaemon()) {
          const { getProcessMetricsService } = await require(
            require.resolve('../../../tasks-runner/process-metrics-service')
          );
          const pid = this.worker?.pid;
          if (!pid) return;
          getProcessMetricsService().registerMainCliSubprocess(
            pid,
            `${this.name}${this.index !== undefined ? ` (${this.index})` : ''}`
          );
        }
      } catch {
        // Silently ignore - metrics collection is optional
      }
    })();
  }
}

function hasExited(worker: ChildProcess): boolean {
  return worker.exitCode !== null || worker.signalCode !== null;
}

function retireWorker(
  worker: ChildProcess | null,
  socket: Socket | null,
  socketPath: string | null
): void {
  if (worker?.stdout) {
    worker.stdout.unpipe(process.stdout);
    worker.stdout.destroy();
  }
  if (worker?.stderr) {
    worker.stderr.unpipe(process.stderr);
    worker.stderr.destroy();
  }
  socket?.end();
  if (worker && !hasExited(worker)) {
    killUnlessExited(worker, WORKER_EXIT_GRACE_MS, socketPath);
  }
}

function killUnlessExited(
  worker: ChildProcess,
  graceMs: number,
  socketPath: string | null
): void {
  let killed = false;
  const timer = setTimeout(() => {
    killed = worker.kill('SIGKILL');
  }, graceMs).unref();
  worker.once('exit', () => {
    clearTimeout(timer);
    // The worker's own cleanup did not run. A Windows pipe goes with its process.
    if (killed && socketPath && process.platform !== 'win32') {
      try {
        unlinkSync(socketPath);
      } catch {}
    }
  });
}

// --- Worker Spawning Utilities ---

declare global {
  var nxPluginWorkerCount: number;
}

global.nxPluginWorkerCount ??= 0;

export function getPluginWorkerSocketId(): string {
  const counter = global.nxPluginWorkerCount++;
  return `${process.pid}-${counter.toString(36)}-${randomBytes(4).toString(
    'hex'
  )}`;
}

async function startPluginWorker(
  name: string,
  root: string,
  pluginPath: string,
  shouldRegisterTSTranspiler: boolean
) {
  performance.mark(`start-plugin-worker:${name}`);

  const isWorkerTypescript = path.extname(__filename) === '.ts';
  const workerPath = path.join(
    __dirname,
    isWorkerTypescript ? 'plugin-worker.ts' : 'plugin-worker.js'
  );

  const env = withTrustedBerryBinFolders({
    ...process.env,
    ...getLiveClientBerryEnv(),
    ...(isWorkerTypescript
      ? {
          SWC_NODE_PROJECT: path.join(
            __dirname,
            '../../../../tsconfig.lib.json'
          ),
        }
      : {}),
  });

  // Keep the host pid readable for diagnostics, the counter collision-free
  // within this process, and entropy for a reused pid across process runs. The
  // suffix is a base36 counter plus four random bytes: eleven characters after
  // the pid until the counter passes 36, and fixed-length where the
  // `performance.now()` stamp it replaced varied with process uptime. That
  // keeps the socket path inside the 95-character budget `assertValidSocketPath`
  // enforces.
  const socketId = getPluginWorkerSocketId();
  const ipcPath = getPluginOsSocketPath(socketId);

  performance.mark(`spawn-plugin-worker:${name}`);
  const command = {
    command: process.execPath,
    args: [
      // Spawn the worker with the same resolve conditions Nx uses for plugin
      // entries so the plugin's transitive workspace imports resolve to source.
      ...getPluginResolveConditionNodeArgs(),
      // swc transpiles without type-checking: ~7x faster to boot, and this is
      // paid once per worker spawn.
      //
      // Resolve the register hook to an absolute path: the worker is spawned
      // with `cwd: root` (the workspace root), and node resolves a bare
      // `--require` specifier relative to the child's cwd. A workspace root
      // without a hoisted `node_modules/@swc-node/register` (e.g. temp/virtual
      // test workspaces) would otherwise fail with "Cannot find module
      // '@swc-node/register'" and the worker would exit before connecting.
      ...(isWorkerTypescript
        ? ['--require', require.resolve('@swc-node/register')]
        : []),
      workerPath,
      ipcPath,
      name,
      // The host's root. The worker validates against this rather than re-resolving,
      // so the two agree by construction.
      workspaceRoot,
      // Enough for the worker to start importing the plugin module before we
      // connect. The plugin's configuration is deliberately NOT passed here:
      // `PluginConfiguration.options` is arbitrary user JSON from nx.json, and
      // a command line is readable by any local user via `ps -ww` (and would be
      // recorded verbatim into the NX_PERF_LOGGING report). It stays on the
      // socket, in the `load` message.
      pluginPath,
      shouldRegisterTSTranspiler ? '1' : '0',
      String(process.pid),
    ],
    env,
  };
  const traced = traceWorkerCommand(command, socketId);
  if (traced) {
    Object.assign(traced.env, await hostValuesForTracedWorker());
  }
  const { command: file, args, env: workerEnv } = traced ?? command;
  const readTrace: TraceMarkers | null = traced
    ? { logPath: traced.logPath, workerScript: workerPath }
    : null;

  const worker = spawn(file, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: workerEnv,
    cwd: root,
    detached: true,
    shell: false,
    windowsHide: true,
  });

  performance.measure(
    `spawn-plugin-worker:${name}`,
    `spawn-plugin-worker:${name}`
  );

  logger.verbose(
    `[isolated-plugin] spawned worker for "${name}" (pid: ${worker.pid}, socket: ${ipcPath})`
  );

  const stdoutMaxListeners = process.stdout.getMaxListeners();
  const stderrMaxListeners = process.stderr.getMaxListeners();
  if (stdoutMaxListeners !== 0) {
    process.stdout.setMaxListeners(stdoutMaxListeners + 1);
  }
  if (stderrMaxListeners !== 0) {
    process.stderr.setMaxListeners(stderrMaxListeners + 1);
  }

  pipeAndUnrefChildStream(worker.stdout, process.stdout, 'stdout');
  pipeAndUnrefChildStream(worker.stderr, process.stderr, 'stderr');

  worker.unref();

  try {
    const socket = await connectToWorker(worker, ipcPath, name);
    return { worker, socket, socketPath: ipcPath, readTrace };
  } finally {
    performance.mark(`start-plugin-worker-end:${name}`);
    performance.measure(
      `start-plugin-worker:${name}`,
      `start-plugin-worker:${name}`,
      `start-plugin-worker-end:${name}`
    );
  }
}

export async function connectToWorker(
  worker: ChildProcess,
  ipcPath: string,
  name: string
): Promise<Socket> {
  const abortController = new AbortController();
  let earlyExitError: Error | null = null;
  let connectRefusal: NodeJS.ErrnoException | undefined;

  // If the worker exits before we connect, abort polling immediately
  // rather than burning through attempts against a dead socket.
  worker.once('exit', (code, signal) => {
    if (!abortController.signal.aborted) {
      // The worker sets this code only after an EPERM/EACCES on its own bind,
      // so it is proof of a refusal rather than an inference from the
      // environment.
      const refused = code === SOCKET_REFUSED_EXIT_CODE;
      earlyExitError = markWorkerStartupFailure(
        new Error(
          [
            `Plugin worker for "${name}" exited ${describeWorkerExit(
              code,
              signal
            )} before the connection was established.`,
            // The worker's own stderr may be lost with the process, so the
            // cause and the fix are repeated here.
            ...(refused || isSandbox()
              ? sandboxSocketHint({ certain: refused })
              : []),
          ].join('\n')
        ),
        refused ? 'bind' : undefined
      );
      abortController.abort();
    }
  });

  const socket = await waitForSocketConnection(ipcPath, {
    signal: abortController.signal,
    // Some sandboxes allow the worker's bind and refuse this connect, and
    // retrying cannot change that answer.
    onConnectError: (error) => {
      if (isPermissionDenied(error)) {
        connectRefusal = error;
        return true;
      }
    },
  });

  if (socket) {
    abortController.abort();
    socket.unref();
    logger.verbose(
      `[isolated-plugin] connected to worker for "${name}" (pid: ${worker.pid})`
    );
    return socket;
  }

  if (connectRefusal) {
    // Left running, the worker reports its connect timeout into whatever this
    // process prints by then. A refused signal leaves it to that timeout.
    try {
      worker.kill();
    } catch {}
    throw markWorkerStartupFailure(
      new Error(
        [
          `The operating system refused the connection to the plugin worker for "${name}" (${connectRefusal.message}).`,
          ...sandboxSocketHint({ certain: true, operation: 'connect' }),
        ].join('\n')
      ),
      'connect'
    );
  }

  if (earlyExitError) {
    throw earlyExitError;
  }
  throw markWorkerStartupFailure(
    new Error(`Failed to start plugin worker for plugin ${name}`)
  );
}

/**
 * Marks a failure to *start or reach* a worker, as distinct from a plugin that
 * loaded and then threw. Only the former can be retried in-process: swallowing
 * the latter would rerun a plugin that already failed on its own merits and
 * bury the real error.
 */
export const PLUGIN_WORKER_STARTUP_FAILURE = Symbol.for(
  'nx.pluginWorkerStartupFailure'
);

/**
 * Set to the refused call when the operating system refused the worker's
 * socket: `'bind'` for the worker's bind (its socket-refused exit code), or
 * `'connect'` for our connect. Narrower than
 * {@link PLUGIN_WORKER_STARTUP_FAILURE}, which covers every way a worker can
 * fail to come up, and is what lets the caller degrade on a refusal without
 * also degrading for an OOM kill or a broken install.
 */
export const PLUGIN_WORKER_SOCKET_REFUSED = Symbol.for(
  'nx.pluginWorkerSocketRefused'
);

/**
 * Describes how a worker died for an error message. A `null` code with a signal
 * is an outside kill rather than anything the worker chose, and SIGKILL is what
 * an out-of-memory kill looks like, so both are called out by name.
 */
export function describeWorkerExit(
  code: number | null,
  signal: NodeJS.Signals | null
): string {
  if (signal) {
    return signal === 'SIGKILL'
      ? `(killed by ${signal}, commonly an out-of-memory kill)`
      : `(killed by ${signal})`;
  }
  if (code !== null) {
    return `(exit code ${code})`;
  }
  return '(no exit code or signal reported)';
}

type WorkerStartupFailureMarks = {
  [PLUGIN_WORKER_STARTUP_FAILURE]?: boolean;
  [PLUGIN_WORKER_SOCKET_REFUSED]?: RefusedSocketOperation;
};

function markWorkerStartupFailure(
  error: Error & WorkerStartupFailureMarks,
  refused?: RefusedSocketOperation
): Error {
  error[PLUGIN_WORKER_STARTUP_FAILURE] = true;
  if (refused) {
    error[PLUGIN_WORKER_SOCKET_REFUSED] = refused;
  }
  return error;
}

export function isPluginWorkerStartupFailure(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    PLUGIN_WORKER_STARTUP_FAILURE in error &&
    Boolean(error[PLUGIN_WORKER_STARTUP_FAILURE])
  );
}

export function isPluginWorkerSocketRefusal(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    PLUGIN_WORKER_SOCKET_REFUSED in error &&
    Boolean(error[PLUGIN_WORKER_SOCKET_REFUSED])
  );
}

export function getRefusedSocketOperation(
  error: unknown
): RefusedSocketOperation | undefined {
  if (
    typeof error !== 'object' ||
    error === null ||
    !(PLUGIN_WORKER_SOCKET_REFUSED in error)
  ) {
    return undefined;
  }
  const operation = error[PLUGIN_WORKER_SOCKET_REFUSED];
  return operation === 'bind' || operation === 'connect'
    ? operation
    : undefined;
}

function getTypeName(u: unknown): string {
  if (u === null) return 'null';
  if (u === undefined) return 'undefined';
  if (typeof u !== 'object') return typeof u;
  if (Array.isArray(u)) {
    const innerTypes = u.map((el) => getTypeName(el));
    return `Array<${Array.from(new Set(innerTypes)).join('|')}>`;
  }
  return u.constructor?.name ?? 'unknown object';
}

function detectAlternativeRuntime(): 'bun' | 'deno' | null {
  if ('Bun' in globalThis && typeof (globalThis as any).Bun !== 'undefined') {
    return 'bun';
  }
  if ('Deno' in globalThis && typeof (globalThis as any).Deno !== 'undefined') {
    return 'deno';
  }
  return null;
}

function pipeAndUnrefChildStream(
  source: Readable | null,
  destination: Writable,
  streamName: 'stdout' | 'stderr'
): void {
  if (!source) {
    return;
  }

  source.pipe(destination);

  if (source instanceof Socket) {
    source.unref();
    return;
  }

  if (typeof (source as any).unref === 'function') {
    (source as any).unref();
    return;
  }

  const runtime = detectAlternativeRuntime();
  if (runtime) {
    console.warn(
      `[NX] worker.${streamName} does not support unref() in ${runtime}. ` +
        `This may cause the process to hang when waiting for plugin workers to exit. ` +
        `This is a known limitation of ${runtime}'s Node.js compatibility layer.`
    );
  } else {
    console.warn(
      `[NX] worker.${streamName} is not a net.Socket and does not have an unref() method. ` +
        `Expected Socket, got ${getTypeName(source)}. ` +
        `This may cause the process to hang when waiting for plugin workers to exit.`
    );
  }
}

// --- Utility functions ---

type Falsy = false | 0 | '' | null | undefined | 0n;

function hooks(...array: Array<Hook | Falsy>): Array<Hook> {
  return array.filter((v): v is Hook => !!v);
}

function offeredHooks(loadResult: LoadResultPayload): Hook[] {
  return hooks(
    loadResult.createNodesPattern && 'createNodes',
    loadResult.hasCreateDependencies && 'createDependencies',
    loadResult.hasCreateMetadata && 'createMetadata',
    loadResult.hasPreTasksExecution && 'preTasksExecution',
    loadResult.hasPostTasksExecution && 'postTasksExecution'
  );
}

// When the host process is the daemon, broadcast the log notification
// to every client subscribed to the graph-construction topic so the
// line surfaces in their terminal. When the host is the direct CLI
// there is no client to notify, so the log line goes straight to
// stdout/stderr.
function handlePluginWorkerNotification(
  notification: PluginWorkerNotification
): void {
  if ((global as any).NX_DAEMON) {
    serverLogger.logToClient(
      ProgressTopics.GraphConstruction,
      notification.message,
      notification.level
    );
    return;
  }
  console[notification.level](notification.message);
}

/**
 * A createMetadata that is not standalone can read state createDependencies
 * leaves in the worker, which a cache hit would skip.
 */
function cachesDependencies(loadResult: LoadResultPayload): boolean {
  return (
    !!loadResult.hasCreateDependencies &&
    (!loadResult.hasCreateMetadata || !!loadResult.standaloneMetadata)
  );
}
