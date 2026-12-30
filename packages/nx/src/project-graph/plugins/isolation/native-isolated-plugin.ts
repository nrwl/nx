import { mkdirSync } from 'node:fs';
import type { PluginConfiguration } from '../../../config/nx-json';
import { isOnDaemon } from '../../../daemon/is-on-daemon';
import { sandboxSocketHint } from '../../../daemon/sandbox-socket-hint';
import { getPluginOsSocketPath } from '../../../daemon/socket-utils';
import {
  NativeIsolatedPluginClient,
  IsolatedPluginClientErrorCode,
  type PluginCache,
  type PluginWorkerLoadResult,
} from '../../../native';
import { getNxRequirePaths } from '../../../utils/installation-directory';
import { isSandbox } from '../../../utils/is-sandbox';
import { SOCKET_REFUSED_EXIT_CODE } from '../../../utils/socket-refused-exit-code';
import { globWithWorkspaceContext } from '../../../utils/workspace-context';
import { workspaceRoot } from '../../../utils/workspace-root';
import type { LoadedNxPlugin } from '../loaded-nx-plugin';
import type { NxPluginCapabilities } from '../nx-plugin-capabilities';
import type { CreateNodesContext } from '../public-api';
import { resolveNxPlugin } from '../resolve-plugin';
import { stubTerminalOutputs } from '../task-results-stub';
import { identityOf, ignoredDirs, recordingDirs } from './evaluation-cache';
import type { IsolatedNxPlugin } from './isolated-nx-plugin';
import {
  definedEnv,
  getPluginWorkerSocketId,
  handlePluginWorkerNotification,
  isPluginWorkerStartupFailure,
  markWorkerStartupFailure,
  pluginWorkerEnv,
  pluginWorkerPath,
  pluginWorkerTemplate,
  registerPluginWorkerMetrics,
  type WorkerFallback,
} from './isolated-plugin';
import { withPluginCache } from './plugin-cache-db';
import type { Hook, Phase } from './plugin-lifecycle-manager';
import { readDeclaredManifest } from './plugin-manifest';
import {
  ensureSipCopyDir,
  findTracer,
  hostPackageManager,
  hostValuesForTracedWorker,
  isReadTracingEnabled,
  READ_LOG_DIR,
  removeStaleReadLogs,
} from './read-tracing';
import { finishRecordingsOnExit, trackRecording } from './recordings';
import { TRACE_LOG_HEADER } from './traced-call';

/**
 * The isolated plugin behind `NX_NATIVE_EXPERIMENT`: the Rust client
 * (`native/plugins/isolation`) spawns the worker, talks to it, runs its
 * lifecycle and caches its results. The worker is the same `plugin-worker.ts`.
 */
export class NativeIsolatedPlugin implements LoadedNxPlugin, IsolatedNxPlugin {
  readonly name: string;
  readonly include?: string[];
  readonly exclude?: string[];
  readonly createNodes?: LoadedNxPlugin['createNodes'];
  readonly createDependencies?: LoadedNxPlugin['createDependencies'];
  readonly createMetadata?: LoadedNxPlugin['createMetadata'];
  readonly preTasksExecution?: LoadedNxPlugin['preTasksExecution'];
  readonly postTasksExecution?: LoadedNxPlugin['postTasksExecution'];

  private readonly client: NativeIsolatedPluginClient;
  private caches = false;
  private standaloneDependencies = false;
  private standaloneMetadata = false;
  /** Answers the hooks once the plugin's worker was refused. */
  private inProcess: Promise<LoadedNxPlugin> | null = null;
  private latestCreateNodes: {
    configFiles: string[];
    context: CreateNodesContext;
    failed?: boolean;
  } | null = null;
  /** The context `inProcess` last ran createNodes with. */
  private ranInProcess: CreateNodesContext | null = null;

  static async load(
    plugin: PluginConfiguration,
    root: string,
    index?: number,
    fallBack?: WorkerFallback
  ): Promise<NativeIsolatedPlugin> {
    const moduleName = typeof plugin === 'string' ? plugin : plugin.plugin;
    const { name, pluginPath, shouldRegisterTSTranspiler } =
      await resolveNxPlugin(moduleName, root, getNxRequirePaths(root));
    // The client resolves each worker's socket itself. Resolving one here
    // throws for a refused NX_SOCKET_DIR and warns once about a fallback.
    getPluginOsSocketPath(getPluginWorkerSocketId());

    const instance = new NativeIsolatedPlugin(
      plugin,
      root,
      name,
      pluginPath,
      shouldRegisterTSTranspiler,
      index,
      fallBack
    );
    instance.updateCacheEnv();
    const declared = instance.caches
      ? readDeclaredManifest(plugin, moduleName, pluginPath, root)
      : null;
    const loadSentAt = performance.now();
    try {
      instance.setupHooks(await instance.client.load(declared));
    } catch (e) {
      throw toPluginError(e);
    } finally {
      performance.measure(`load-plugin-worker:${name}`, {
        start: loadSentAt,
        end: performance.now(),
      });
    }
    return instance;
  }

  private constructor(
    private readonly plugin: PluginConfiguration,
    root: string,
    name: string,
    private readonly pluginPath: string,
    shouldRegisterTSTranspiler: boolean,
    public readonly index?: number,
    private readonly fallBack?: WorkerFallback
  ) {
    this.name = name;
    this.client = new NativeIsolatedPluginClient(
      {
        plugin,
        name,
        root,
        pluginPath,
        shouldRegisterTSTranspiler,
        workspaceRoot,
        worker: pluginWorkerTemplate(
          name,
          root,
          pluginPath,
          shouldRegisterTSTranspiler
        ),
      },
      (log) =>
        handlePluginWorkerNotification({
          type: 'emitLog',
          level: log.level as 'log' | 'warn' | 'error',
          message: log.message,
        }),
      // Through Node's streams, which the TUI silences while it draws.
      (output) =>
        (output.stream === 'stdout' ? process.stdout : process.stderr).write(
          output.chunk
        ),
      (pid) => registerPluginWorkerMetrics(pid, this.name, this.index)
    );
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

  private setupHooks(loaded: PluginWorkerLoadResult): void {
    const self = this as {
      -readonly [K in keyof NativeIsolatedPlugin]: NativeIsolatedPlugin[K];
    };
    self.name = loaded.name;
    self.include = loaded.include;
    self.exclude = loaded.exclude;
    this.standaloneDependencies = loaded.standaloneDependencies;
    this.standaloneMetadata = loaded.standaloneMetadata;

    if (loaded.createNodesPattern) {
      self.createNodes = [
        loaded.createNodesPattern,
        async (configFiles, context, options) => {
          const call: typeof this.latestCreateNodes = { configFiles, context };
          this.latestCreateNodes = call;
          try {
            return await this.hook(
              () => this.client.createNodes(configFiles, context, options),
              (plugin) => {
                this.ranInProcess = context;
                return plugin.createNodes?.[1](configFiles, context);
              },
              []
            );
          } catch (e) {
            call.failed = true;
            throw e;
          }
        },
      ];
    }
    if (loaded.hasCreateDependencies) {
      self.createDependencies = (context) =>
        this.hook(
          () => this.client.createDependencies(context),
          async (plugin) => {
            if (!this.standaloneDependencies) await this.replayNodes(plugin);
            return plugin.createDependencies?.(context);
          },
          []
        );
    }
    if (loaded.hasCreateMetadata) {
      self.createMetadata = (graph, context) =>
        this.hook(
          () => this.client.createMetadata(graph, context),
          async (plugin) => {
            if (!this.standaloneMetadata) await this.replayNodes(plugin);
            return plugin.createMetadata?.(graph, context);
          },
          {}
        );
    }
    if (loaded.hasPreTasksExecution) {
      self.preTasksExecution = (context) =>
        this.hook(
          () => this.client.preTasksExecution(context),
          (plugin) => plugin.preTasksExecution?.(context),
          {}
        );
    }
    if (loaded.hasPostTasksExecution) {
      self.postTasksExecution = (context) =>
        this.hook(
          () => this.client.postTasksExecution(stubTerminalOutputs(context)),
          (plugin) => plugin.postTasksExecution?.(context),
          undefined
        );
    }
  }

  /** A `null` result is a hook the worker withdrew on a respawn. */
  private async hook<T>(
    send: () => Promise<T | null>,
    runInProcess: (
      plugin: LoadedNxPlugin
    ) => Promise<T | undefined> | undefined,
    withdrawn: T
  ): Promise<T> {
    if (!this.inProcess) {
      try {
        // A worker the call restarts gets the environment a TS client's
        // restart would, `preTasksExecution`'s changes included. Set it even
        // for a live worker, which may stop before the call reaches it.
        this.client.setSpawnEnv(pluginWorkerEnv());
        this.updateCacheEnv();
        return (await send()) ?? withdrawn;
      } catch (e) {
        const error = toPluginError(e);
        if (!this.fallBack || !isPluginWorkerStartupFailure(error)) {
          throw error;
        }
        // A promise, so calls refused together load the plugin once.
        this.inProcess ??= this.fallBack(error).catch((reason) => {
          this.inProcess = null;
          throw reason;
        });
      } finally {
        this.trackRecordings();
      }
    }
    return (await runInProcess(await this.inProcess)) ?? withdrawn;
  }

  /** Runs the latest createNodes in this process unless it is the last that ran. */
  private async replayNodes(plugin: LoadedNxPlugin): Promise<void> {
    while (
      plugin.createNodes &&
      this.latestCreateNodes &&
      this.latestCreateNodes.context !== this.ranInProcess
    ) {
      const { configFiles, context, failed } = this.latestCreateNodes;
      this.ranInProcess = context;
      try {
        await plugin.createNodes[1](configFiles, context);
      } catch (e) {
        // A call that failed already reported it, and later hooks still run.
        if (!failed) throw e;
      }
    }
  }

  /** Checked per call, so turning the cache on or off reaches a running daemon. */
  private updateCacheEnv(): void {
    const enabled = isReadTracingEnabled();
    if (enabled && !this.caches) {
      this.caches = withPluginCache((db) => this.useCache(db), false);
    }
    if (this.caches) {
      this.client.setCacheEnv(definedEnv(process.env), enabled);
    }
  }

  private useCache(db: PluginCache): boolean {
    const library = findTracer();
    if (!library) return false;
    const { name, index, plugin, pluginPath } = this;
    const identity = identityOf(name, index, plugin, pluginPath);
    mkdirSync(READ_LOG_DIR, { recursive: true });
    removeStaleReadLogs();
    finishRecordingsOnExit();
    this.client.useCache(
      db,
      {
        identity,
        plugin: identity[2],
        dirs: recordingDirs(),
        ignoredDirs,
        onDaemon: isOnDaemon(),
        processUptime: process.uptime(),
        tracer: {
          library,
          logHeader: TRACE_LOG_HEADER,
          sipDir:
            process.platform === 'darwin'
              ? (ensureSipCopyDir() ?? undefined)
              : undefined,
          workerScript: pluginWorkerPath(),
        },
      },
      (patterns) => globWithWorkspaceContext(workspaceRoot, patterns),
      async () => JSON.stringify(hostPackageManager()),
      hostValuesForTracedWorker
    );
    return true;
  }

  private trackRecordings(): void {
    if (this.caches) trackRecording(this.client.recordingsHandedOver());
  }

  async setWorkerEnv(env: Record<string, string>): Promise<void> {
    try {
      // A hook call may be about to start the worker this one does not find.
      this.client.setSpawnEnv(pluginWorkerEnv());
      await this.client.setWorkerEnv(env);
    } catch (e) {
      throw toPluginError(e);
    }
  }

  notifyPhaseAborted(phase: Phase, lastCompletedHook: Hook): void {
    this.client.notifyPhaseAborted(phase, lastCompletedHook);
  }

  dispose(): void {
    this.client.dispose();
    this.trackRecordings();
  }

  shutdown(): void {
    this.client.shutdown();
    this.trackRecordings();
  }
}

/**
 * Rebuilds the error the TS client throws for the same failure. A value the
 * plugin threw passes through as the worker sent it.
 */
function toPluginError(e: unknown): unknown {
  const { code, exitCode } = (e ?? {}) as {
    code?: unknown;
    exitCode?: number | null;
  };
  if (
    !(e instanceof Error) ||
    typeof code !== 'string' ||
    !code.startsWith('PLUGIN_WORKER_')
  ) {
    return e;
  }
  switch (code) {
    case IsolatedPluginClientErrorCode.PluginWorkerExitedBeforeConnect: {
      // The worker sets this code only after an EPERM/EACCES on its own bind.
      const refused = exitCode === SOCKET_REFUSED_EXIT_CODE;
      return markWorkerStartupFailure(
        new Error(
          [
            e.message,
            ...(refused || isSandbox()
              ? sandboxSocketHint({ certain: refused })
              : []),
          ].join('\n')
        ),
        refused ? 'bind' : undefined
      );
    }
    case IsolatedPluginClientErrorCode.PluginWorkerConnectRefused:
      return markWorkerStartupFailure(
        new Error(
          [
            e.message,
            ...sandboxSocketHint({ certain: true, operation: 'connect' }),
          ].join('\n')
        ),
        'connect'
      );
    case IsolatedPluginClientErrorCode.PluginWorkerStartFailed:
      return markWorkerStartupFailure(new Error(e.message));
    default:
      return new Error(e.message);
  }
}
