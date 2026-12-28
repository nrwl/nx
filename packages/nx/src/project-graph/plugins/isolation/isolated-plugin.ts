import { ChildProcess, spawn } from 'child_process';
import { randomBytes } from 'crypto';
import { Socket } from 'net';
import { Readable, Writable } from 'stream';
import path = require('path');

import type { PluginConfiguration } from '../../../config/nx-json';
import type { ProjectGraph } from '../../../config/project-graph';
import type { PluginWorkerTemplate } from '../../../native';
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
import type { IsolatedNxPlugin } from './isolated-nx-plugin';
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
  withEarlierCalls,
} from './evaluation-cache';
import type { EnvReads } from './env-reads';
import { describeHooks, readDeclaredManifest } from './plugin-manifest';
import {
  hostValuesForTracedWorker,
  isReadTracingEnabled,
  removeReadLog,
  traceWorkerCommand,
} from './read-tracing';
import { soon, trackRecording } from './recordings';

const PLUGIN_TIMEOUT_HINT_TEXT =
  'As a last resort, you can set NX_PLUGIN_NO_TIMEOUTS=true to bypass this timeout.';

const MINUTES = 10;

// Long enough to bridge the gap between two hook calls that are part of one
// command, e.g. resolving a local plugin and then building the graph.
const SHUTDOWN_GRACE_MS = 1000;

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

/** Loads whose plugin is not set up yet. They settle without rejecting. */
const loadsInProgress = new Set<Promise<void>>();

export class IsolatedPlugin implements LoadedNxPlugin, IsolatedNxPlugin {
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
  private _alive = false;
  private _released = false;
  private _connectPromise: Promise<LoadResultPayload> | null = null;
  private txId = 0;
  private pendingCount = 0;
  private shutdownTimer: NodeJS.Timeout | null = null;

  // Typed response handlers keyed by transaction ID
  private responseHandlers = new Map<
    string,
    {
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
  /**
   * The daemon client env generation the current worker started under. A later
   * env reaches the worker too, but what it loaded may hold the old values.
   */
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
  /**
   * What each call this worker answered read, while all of them were stored
   * from a run with plugin caches off, or `null` once one was not.
   */
  private recordedCalls: Array<{
    call: CallReads;
    startedNs: bigint;
  }> | null = [];
  /** Hook calls a worker is answering, and how many have started so far. */
  private activeCalls = 0;
  private startedCalls = 0;
  private loadCache: LoadResultCache<LoadResultPayload> | null = null;
  /** Stores what the worker answered when it loaded, once that delays no call. */
  private storeLoad: (() => Promise<void>) | null = null;
  /** Settles once `readTrace` is dropped if the worker loaded untraced. */
  private loadChecked: Promise<void> | null = null;
  /** The last call being stored, which the next one may build on. */
  private recording: Promise<void> | null = null;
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
    // A plugin in the workspace resolves only once others have loaded, so what
    // waits for the loads in progress must not wait for this.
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

    const loading = instance.loadOrReuse(moduleName);
    const settled = loading.catch(() => {});
    loadsInProgress.add(settled);
    settled.then(() => loadsInProgress.delete(settled));
    await loading;
    return instance;
  }

  private async loadOrReuse(moduleName: string): Promise<void> {
    if (isReadTracingEnabled()) {
      const { name, index, plugin, pluginPath, root } = this;
      this.loadCache = new LoadResultCache(name, index, plugin, pluginPath);
      const declared = readDeclaredManifest(
        plugin,
        moduleName,
        pluginPath,
        root
      );
      const known = declared ?? (await this.loadCache.lookup());
      if (known) {
        this.expectedHooks = {
          hooks: describeHooks(known),
          declared: !!declared,
        };
        this.setupHooks(known);
        this.startEarly(known);
        return;
      }
    }

    try {
      this.setupHooks(await this.spawnAndConnect());
    } catch (e) {
      // A timed-out worker is still running, and the caller is about to drop this instance.
      this.shutdown();
      throw e;
    }
  }

  /**
   * Starts the worker of a plugin with nothing cached to answer a graph hook
   * from, so plugins load together instead of each when it is first called. The
   * loads in progress go first, because the build waits for those.
   */
  private async startEarly(known: LoadResultPayload): Promise<void> {
    const args = [this.name, this.index, this.plugin, this.pluginPath] as const;
    const missesNodes =
      !!known.createNodesPattern && !new CreateNodesCache(...args).hasEntry();
    const missesDependencies =
      known.hasCreateDependencies &&
      !(
        cachesDependencies(known) &&
        new CreateDependenciesCache(...args).hasEntry()
      );
    if (!missesNodes && !missesDependencies) return;
    // Waits a tick, by which this load and others that need no worker are done.
    await new Promise(setImmediate);
    await Promise.all(loadsInProgress);
    if (this._released) return;
    try {
      await this.ensureAlive();
    } catch (e) {
      logger.verbose(
        `[isolated-plugin] could not start "${this.name}" early: ${e}`
      );
    }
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
    const { worker, socket, readTrace } = await startPluginWorker(
      this.name,
      this.root,
      this.pluginPath,
      this.shouldRegisterTSTranspiler
    );
    this.dropReadTrace();
    this.lastRun = { context: null };
    this.workerServedCall = false;
    this.workerRanUntraced = false;
    this.recordedCalls = [];
    this.worker = worker;
    this.socket = socket;
    this.readTrace = readTrace;
    this.loadStartedNs = startedNs;
    this.workerEnvGeneration = envGeneration;

    this.registerProcessMetrics();

    this.exitHandler = (code: number | null, signal: NodeJS.Signals | null) => {
      this.markUnusable();
      this.failPendingRequests(
        new Error(
          `Plugin worker "${this.name}" exited unexpectedly ${describeWorkerExit(
            code,
            signal
          )}.`
        )
      );
    };
    worker.on('exit', this.exitHandler);

    socket.on(
      'data',
      consumeMessagesFromSocket(this.handleSocketData, (err) => {
        // The worker may still be running here; it is the stream that failed, so
        // reporting this as an exit would send whoever reads it hunting for a
        // dead process.
        this.handleFramingFailure(socket, err);
      })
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
    const loadTrace = readTrace && readLoadTrace(readTrace).catch(() => null);
    if (loadTrace) this.loadChecked = this.checkLoadTrace(readTrace, loadTrace);
    const { loadCache } = this;
    if (loadCache && loadTrace && envReads && startedNs) {
      this.storeLoad = async () => {
        try {
          const trace = await loadTrace;
          if (!trace || !this.envHeldSince(envGeneration)) return;
          await loadCache.store(
            loadResult,
            { trace, env: envReads, loadStartedNs: startedNs },
            startedNs
          );
        } catch (e) {
          logger.verbose(
            `[isolated-plugin] could not cache the load result for "${this.name}": ${e}`
          );
        }
      };
    }
    return loadResult;
  }

  /**
   * Every call's trace includes the load, so a worker whose load went untraced,
   * as on a kernel the tracer cannot use, runs as if untraced.
   */
  private async checkLoadTrace(
    readTrace: TraceMarkers,
    loadTrace: Promise<unknown>
  ): Promise<void> {
    if ((await loadTrace) || this.readTrace !== readTrace) return;
    logger.verbose(
      `[isolated-plugin] "${this.name}" loaded untraced, so its hook results are not cached`
    );
    this.dropReadTrace();
  }

  private flushLoadStore(): void {
    const store = this.storeLoad;
    this.storeLoad = null;
    if (store) trackRecording(store());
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

  private failPendingRequests(error: Error): void {
    for (const { onError } of this.responseHandlers.values()) {
      onError(error);
    }
    this.responseHandlers.clear();
  }

  private handleFramingFailure(socket: Socket, error: Error): void {
    const framingError = new Error(
      `Plugin worker "${this.name}" sent a message the host could not read, ` +
        `so its connection was dropped. ${error.message}`
    );

    this.markUnusable();
    socket.destroy();

    if (this.responseHandlers.size === 0) {
      console.error(framingError.message);
    } else {
      this.failPendingRequests(framingError);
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
      this._connectPromise = this.spawnAndConnect().catch((err) => {
        // Clear the cached promise so subsequent calls can retry
        // instead of re-awaiting a permanently-rejected promise.
        this._connectPromise = null;
        throw err;
      });
    }

    // A respawn reloads the plugin under the current env, which can drop hooks.
    this.workerHooks = new Set(offeredHooks(await this._connectPromise));
  }

  private handleSocketData = (raw: Buffer) => {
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
    if (pending) {
      this.responseHandlers.delete(message.tx);
      pending.onMessage(message);
    }
  };

  private sendLoadMessage(): Promise<LoadResultPayload> {
    return new Promise((resolve, reject) => {
      const tx = this.generateTxId('load');

      const timeout = setTimeout(() => {
        this.responseHandlers.delete(tx);
        reject(
          new Error(
            `Loading "${
              typeof this.plugin === 'string' ? this.plugin : this.plugin.plugin
            }" timed out after ${MINUTES} minutes. ${PLUGIN_TIMEOUT_HINT_TEXT}`
          )
        );
      }, MAX_MESSAGE_WAIT);

      this.responseHandlers.set(tx, {
        onMessage: (msg) => {
          clearTimeout(timeout);
          if (msg.type !== 'loadResult') {
            reject(new Error(`Expected loadResult, got ${msg.type}`));
            return;
          }
          const payload = msg.payload as PluginWorkerLoadResult['payload'];
          if (payload.success === false) {
            reject(payload.error);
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

      if (!this.socket) {
        throw new Error('The plugin worker socket is not connected');
      }
      sendMessageOverSocket(this.socket, {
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
          // Awaited only when there is one, so a call without either reaches
          // ensureAlive in the same tick, as a concurrent setWorkerEnv expects.
          if (this.recording) await soon(this.recording);
          const lookup = cached?.(...args);
          const hit = lookup && (await lookup);
          if (hit) {
            return hit;
          }
          this.cancelScheduledShutdown();
          if (!this.inProcess) {
            try {
              await this.ensureAlive();
            } catch (e) {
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
          (result, reads, startedNs, bypassed) =>
            nodesCache.store(
              configFiles,
              ctx,
              result.result,
              reads,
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
              : (result, reads, startedNs, bypassed) =>
                  depsCache.store(
                    ctx,
                    result.dependencies,
                    reads,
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
              ? (result, reads, startedNs, bypassed) =>
                  metadataCache.store(
                    graph,
                    ctx,
                    result.metadata,
                    reads,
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
    cache: {
      canCarryForward(): boolean;
      forget(): void;
      isUnstorable(): boolean;
      recordUnstored(lasting: boolean): void;
    },
    send: (trace: {
      traceId?: string;
      bypassPluginCaches: boolean;
    }) => Promise<R>,
    store:
      | ((
          result: Extract<R, { success: true }>,
          reads: Promise<CallReads | null>,
          startedNs: bigint,
          bypassedPluginCaches: boolean
        ) => Promise<boolean>)
      | null
  ): Promise<Extract<R, { success: true }>> {
    if (this.recording) await soon(this.recording);
    await this.loadChecked;
    const latestCreateNodes = this.latestCreateNodes;
    // With no inputs to carry forward, the call's reads must be complete. They
    // are when the worker has answered no other call, or when what it read for
    // the others is counted too. Any call must run alone, or it could use what
    // another one loaded and not read it.
    const traceable =
      !!store && isReadTracingEnabled() && !cache.isUnstorable();
    const firstEntry =
      traceable &&
      !!this.readTrace &&
      (this.workerRanUntraced || !cache.canCarryForward());
    let alone = this.activeCalls === 1;
    const needsNewWorker =
      this.workerEnvGeneration !== getDaemonClientEnvGeneration() ||
      (firstEntry &&
        this.workerServedCall &&
        (this.workerRanUntraced || !this.recordedCalls?.length));
    if (alone && traceable && this.readTrace && needsNewWorker) {
      // A restart would fail a pending `setWorkerEnv`.
      alone = this.pendingCount === 0;
      if (alone) {
        await this.restartWorker();
        // Another call can reach the new worker while it starts.
        alone = this.activeCalls === 1;
      }
    }
    const earlierCalls = this.workerRanUntraced ? null : this.recordedCalls;
    const startedCalls = this.startedCalls;
    const readTrace = traceable && alone ? this.readTrace : null;
    const traceId = readTrace ? this.generateTxId(`${hook}Trace`) : undefined;
    const startedNs = readTrace ? startStamp() : null;
    const bypassPluginCaches = !!startedNs && firstEntry;
    const envGeneration = getDaemonClientEnvGeneration();
    let recording: Promise<boolean> | null = null;
    let recorded: CallReads | null = null;
    try {
      const answer = send({ traceId, bypassPluginCaches });
      // The host is idle while the workers answer.
      if (this.storeLoad) setImmediate(() => this.flushLoadStore());
      const result = await answer;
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
        const { envReads } = ok;
        const loadStartedNs = this.loadStartedNs ?? undefined;
        const readsOf = async () => {
          const trace = await readCallTrace(readTrace, traceId);
          if (!trace) {
            logger.verbose(
              `[isolated-plugin] not caching ${hook} results for "${this.name}": the read trace is incomplete`
            );
            if (bypassPluginCaches) cache.recordUnstored(true);
            return null;
          }
          // The entry's key is taken from the environment after this.
          if (!this.envHeldSince(envGeneration)) {
            logger.verbose(
              `[isolated-plugin] not caching ${hook} results for "${this.name}": the environment changed as its trace was read`
            );
            return null;
          }
          recorded = { trace, env: envReads, loadStartedNs };
          return firstEntry && earlierCalls
            ? withEarlierCalls(recorded, earlierCalls)
            : recorded;
        };
        const record = async () => {
          try {
            const reads = readsOf();
            // `store` can return before it needs them.
            reads.catch(() => {});
            return await store(ok, reads, startedNs, bypassPluginCaches);
          } catch (e) {
            logger.verbose(
              `[isolated-plugin] could not cache ${hook} results for "${this.name}": ${e}`
            );
            if (bypassPluginCaches) cache.recordUnstored(!recorded);
          }
          return false;
        };
        recording = record().then((stored) => {
          if (bypassPluginCaches && !stored && cache.isUnstorable()) {
            logger.verbose(
              `[isolated-plugin] not caching ${hook} for "${this.name}" for a while: a fresh worker could not record it`
            );
          }
          return stored;
        });
      }
      return ok;
    } finally {
      if (!traceId) this.workerRanUntraced = true;
      const settle = (stored: boolean) => {
        // The call may have filled the plugin's caches with results whose reads
        // the entry does not hold. With the cache off, nothing may open its
        // database. `canCarryForward` notices caches that were rewritten.
        if (!stored && isReadTracingEnabled()) cache.forget();
        this.recordedCalls =
          recorded &&
          startedNs &&
          stored &&
          bypassPluginCaches &&
          this.recordedCalls
            ? [...this.recordedCalls, { call: recorded, startedNs }]
            : null;
      };
      if (recording) this.recordInBackground(recording.then(settle));
      else settle(false);
    }
  }

  /** Lets the hook answer now. This plugin's next call waits for `work`. */
  private recordInBackground(work: Promise<void>): void {
    const recording: Promise<void> = trackRecording(work).then(() => {
      if (this.recording === recording) this.recording = null;
    });
    this.recording = recording;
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
    if (!this._alive) {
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
        reject(
          new Error(
            `${this.name} timed out after ${MINUTES} minutes during ${type}. ${PLUGIN_TIMEOUT_HINT_TEXT}`
          )
        );
      }, MAX_MESSAGE_WAIT);

      this.responseHandlers.set(tx, {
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

      if (!this.socket) {
        throw new Error('The plugin worker socket is not connected');
      }
      sendMessageOverSocket(this.socket, {
        type,
        payload,
        tx,
      } as PluginWorkerMessage);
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

  private shutdownIfInactive(hookName: Hook): void {
    if (this.pendingCount > 0) {
      logger.verbose(
        `[isolated-plugin] worker for "${this.name}" has ${this.pendingCount} pending request(s), not shutting down yet`
      );
      return;
    }
    logger.verbose(
      `[isolated-plugin] shutting down worker for "${this.name}" after ${hookName}`
    );
    this.shutdown();
  }

  /**
   * Whether the worker started under the env a cache key hashes now: the
   * daemon's env has not changed since `generation`, and the worker started then.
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
    const result = await this.sendRequest('setWorkerEnv', env);
    if (result.success === false) {
      throw result.error;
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
    this.shutdown();
  }

  shutdown(): void {
    this.flushLoadStore();
    this.cancelScheduledShutdown();
    // Not `_alive`: that is only set once the worker answers a load, so gating
    // on it would leave a worker that never got that far running.
    if (!this.worker && !this.socket) return;
    this._alive = false;
    this._connectPromise = null;

    if (this.worker && this.exitHandler) {
      this.worker.off('exit', this.exitHandler);
    }

    if (this.worker?.stdout) {
      this.worker.stdout.unpipe(process.stdout);
      this.worker.stdout.destroy();
    }
    if (this.worker?.stderr) {
      this.worker.stderr.unpipe(process.stderr);
      this.worker.stderr.destroy();
    }
    if (this.socket) {
      this.socket.end();
    }

    this.worker = null;
    this.socket = null;
    this.exitHandler = null;
    this.dropReadTrace();
  }

  private registerProcessMetrics(): void {
    if (this.worker?.pid) {
      registerPluginWorkerMetrics(this.worker.pid, this.name, this.index);
    }
  }
}

export function registerPluginWorkerMetrics(
  pid: number,
  name: string,
  index: number | undefined
): void {
  (async () => {
    try {
      const { isOnDaemon } = await require(
        require.resolve('../../../daemon/is-on-daemon')
      );
      if (!isOnDaemon()) {
        const { getProcessMetricsService } = await require(
          require.resolve('../../../tasks-runner/process-metrics-service')
        );
        getProcessMetricsService().registerMainCliSubprocess(
          pid,
          `${name}${index !== undefined ? ` (${index})` : ''}`
        );
      }
    } catch {
      // Silently ignore - metrics collection is optional
    }
  })();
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

/** How to start a worker; built per spawn, since the env it inherits changes. */
export interface PluginWorkerSpawn {
  program: string;
  args: string[];
  socketId: string;
  socketPath: string;
  workerScript: string;
  cwd: string;
  env: Record<string, string>;
}

export function pluginWorkerSpawn(
  name: string,
  root: string,
  pluginPath: string,
  shouldRegisterTSTranspiler: boolean
): PluginWorkerSpawn {
  const { args, socketArg, ...template } = pluginWorkerTemplate(
    name,
    root,
    pluginPath,
    shouldRegisterTSTranspiler
  );
  // Keep the host pid readable for diagnostics, the counter collision-free
  // within this process, and entropy for a reused pid across process runs. The
  // suffix is a base36 counter plus four random bytes: eleven characters after
  // the pid until the counter passes 36, and fixed-length where the
  // `performance.now()` stamp it replaced varied with process uptime. That
  // keeps the socket path inside the 95-character budget `assertValidSocketPath`
  // enforces.
  const socketId = getPluginWorkerSocketId();
  const socketPath = getPluginOsSocketPath(socketId);
  return {
    ...template,
    args: [...args.slice(0, socketArg), socketPath, ...args.slice(socketArg)],
    socketId,
    socketPath,
    workerScript: pluginWorkerPath(),
  };
}

function pluginWorkerPath(): string {
  return path.join(
    __dirname,
    isWorkerTypescript() ? 'plugin-worker.ts' : 'plugin-worker.js'
  );
}

/** The worker's environment as a spawn now would set it. */
export function pluginWorkerEnv(): Record<string, string> {
  return definedEnv(
    withTrustedBerryBinFolders({
      ...process.env,
      ...getLiveClientBerryEnv(),
      ...(isWorkerTypescript()
        ? {
            SWC_NODE_PROJECT: path.join(
              __dirname,
              '../../../../tsconfig.lib.json'
            ),
          }
        : {}),
    })
  );
}

function isWorkerTypescript(): boolean {
  return path.extname(__filename) === '.ts';
}

export function pluginWorkerTemplate(
  name: string,
  root: string,
  pluginPath: string,
  shouldRegisterTSTranspiler: boolean
): PluginWorkerTemplate {
  const nodeArgs = [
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
    ...(isWorkerTypescript()
      ? ['--require', require.resolve('@swc-node/register')]
      : []),
    pluginWorkerPath(),
  ];
  return {
    program: process.execPath,
    args: [
      ...nodeArgs,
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
    ],
    socketArg: nodeArgs.length,
    cwd: root,
    env: pluginWorkerEnv(),
  };
}

function definedEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const defined: Record<string, string> = {};
  for (const key in env) {
    const value = env[key];
    if (value !== undefined) {
      defined[key] = value;
    }
  }
  return defined;
}

async function startPluginWorker(
  name: string,
  root: string,
  pluginPath: string,
  shouldRegisterTSTranspiler: boolean
) {
  performance.mark(`start-plugin-worker:${name}`);

  const spawned = pluginWorkerSpawn(
    name,
    root,
    pluginPath,
    shouldRegisterTSTranspiler
  );
  const { socketPath: ipcPath, cwd } = spawned;

  performance.mark(`spawn-plugin-worker:${name}`);
  const command = {
    command: spawned.program,
    args: spawned.args,
    env: spawned.env,
  };
  const traced = traceWorkerCommand(command, spawned.socketId);
  if (traced) {
    Object.assign(traced.env, await hostValuesForTracedWorker());
  }
  const { command: file, args, env } = traced ?? command;
  const readTrace: TraceMarkers | null = traced
    ? { logPath: traced.logPath, workerScript: spawned.workerScript }
    : null;

  const worker = spawn(file, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
    cwd,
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
    return { worker, socket, readTrace };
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

export function markWorkerStartupFailure(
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
export function handlePluginWorkerNotification(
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
