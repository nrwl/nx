import type {
  NxJsonConfiguration,
  PluginConfiguration,
} from '../../../config/nx-json';
import { sandboxSocketHint } from '../../../daemon/sandbox-socket-hint';
import { getPluginOsSocketPath } from '../../../daemon/socket-utils';
import {
  NativeCreateNodesPrefetch,
  NativeIsolatedPluginClient,
  IsolatedPluginClientErrorCode,
  type NativeGraphPlugin,
  type PluginWorkerLoadResult,
} from '../../../native';
import { getNxRequirePaths } from '../../../utils/installation-directory';
import { isSandbox } from '../../../utils/is-sandbox';
import { SOCKET_REFUSED_EXIT_CODE } from '../../../utils/socket-refused-exit-code';
import { workspaceRoot } from '../../../utils/workspace-root';
import type { LoadedNxPlugin } from '../loaded-nx-plugin';
import type { NxPluginCapabilities } from '../nx-plugin-capabilities';
import { resolveNxPlugin } from '../resolve-plugin';
import { stubTerminalOutputs } from '../task-results-stub';
import type { IsolatedNxPlugin } from './isolated-nx-plugin';
import {
  getPluginWorkerSocketId,
  handlePluginWorkerNotification,
  markWorkerStartupFailure,
  pluginWorkerEnv,
  pluginWorkerTemplate,
  registerPluginWorkerMetrics,
} from './isolated-plugin';
import type { Hook, Phase } from './plugin-lifecycle-manager';

/**
 * The isolated plugin behind `NX_NATIVE_EXPERIMENT`: the Rust client
 * (`native/plugins/isolation`) spawns the worker, talks to it and runs its
 * lifecycle. The worker is the same `plugin-worker.ts`.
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

  static async load(
    plugin: PluginConfiguration,
    root: string,
    index?: number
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
      index
    );
    const loadSentAt = performance.now();
    try {
      instance.setupHooks(await instance.client.load());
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
    plugin: PluginConfiguration,
    root: string,
    name: string,
    pluginPath: string,
    shouldRegisterTSTranspiler: boolean,
    public readonly index?: number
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

  /** Starts this plugin's createNodes for a graph build to take. */
  prefetchCreateNodes(
    configFiles: string[],
    nxJson: NxJsonConfiguration
  ): NativeCreateNodesPrefetch {
    return NativeCreateNodesPrefetch.start(
      this.client,
      configFiles,
      nxJson,
      workspaceRoot
    );
  }

  /** The host and plugin the Rust graph build calls hooks through. */
  graphPlugin(): {
    host: NativeIsolatedPluginClient;
    plugin: Omit<NativeGraphPlugin, 'isDefault' | 'createNodesFiles'>;
  } {
    return {
      host: this.client,
      plugin: {
        name: this.name,
        index: this.index,
        hasCreateDependencies: !!this.createDependencies,
        hasCreateMetadata: !!this.createMetadata,
      },
    };
  }

  private setupHooks(loaded: PluginWorkerLoadResult): void {
    const self = this as {
      -readonly [K in keyof NativeIsolatedPlugin]: NativeIsolatedPlugin[K];
    };
    self.name = loaded.name;
    self.include = loaded.include;
    self.exclude = loaded.exclude;

    if (loaded.createNodesPattern) {
      self.createNodes = [
        loaded.createNodesPattern,
        (configFiles, context, options) =>
          this.hook(
            () => this.client.createNodes(configFiles, context, options),
            []
          ),
      ];
    }
    if (loaded.hasCreateDependencies) {
      self.createDependencies = (context) =>
        this.hook(() => this.client.createDependencies(context), []);
    }
    if (loaded.hasCreateMetadata) {
      self.createMetadata = (graph, context) =>
        this.hook(() => this.client.createMetadata(graph, context), {});
    }
    if (loaded.hasPreTasksExecution) {
      self.preTasksExecution = (context) =>
        this.hook(() => this.client.preTasksExecution(context), {});
    }
    if (loaded.hasPostTasksExecution) {
      self.postTasksExecution = (context) =>
        this.hook(
          () => this.client.postTasksExecution(stubTerminalOutputs(context)),
          undefined
        );
    }
  }

  /** A `null` result is a hook the worker withdrew on a respawn. */
  private async hook<T>(
    send: () => Promise<T | null>,
    withdrawn: T
  ): Promise<T> {
    try {
      // A worker the call restarts gets the environment a TS client's
      // restart would, `preTasksExecution`'s changes included. Set it even
      // for a live worker, which may stop before the call reaches it.
      this.client.setSpawnEnv(pluginWorkerEnv());
      return (await send()) ?? withdrawn;
    } catch (e) {
      throw toPluginError(e);
    }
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
  }

  shutdown(): void {
    this.client.shutdown();
  }
}

/**
 * Rebuilds the error the TS client throws for the same failure. A value the
 * plugin threw passes through as the worker sent it.
 */
export function toPluginError(e: unknown): unknown {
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
