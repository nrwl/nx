import type { PluginConfiguration } from '../../../config/nx-json';
import { sandboxSocketHint } from '../../../daemon/sandbox-socket-hint';
import {
  NativePluginWorkerHost,
  PluginHostErrorCode,
  type PluginWorkerLoadResult,
} from '../../../native';
import { getNxRequirePaths } from '../../../utils/installation-directory';
import { isSandbox } from '../../../utils/is-sandbox';
import { SOCKET_REFUSED_EXIT_CODE } from '../../../utils/socket-refused-exit-code';
import { workspaceRoot } from '../../../utils/workspace-root';
import type { RawProjectGraphDependency } from '../../project-graph-builder';
import type { LoadedNxPlugin } from '../loaded-nx-plugin';
import type { NxPluginCapabilities } from '../nx-plugin-capabilities';
import type { ProjectsMetadata } from '../public-api';
import { resolveNxPlugin } from '../resolve-plugin';
import { stubTerminalOutputs } from '../task-results-stub';
import type { IsolatedNxPlugin } from './isolated-nx-plugin';
import {
  handlePluginWorkerNotification,
  markWorkerStartupFailure,
  pluginWorkerSpawn,
  registerPluginWorkerMetrics,
  type PluginWorkerSpawn,
} from './isolated-plugin';
import type { MessageResult } from './messaging';
import type { Hook, Phase } from './plugin-lifecycle-manager';

type CreateNodesResults = Awaited<
  ReturnType<NonNullable<LoadedNxPlugin['createNodes']>[1]>
>;

/**
 * The isolated plugin behind `NX_NATIVE_EXPERIMENT`: the Rust host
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

  private readonly host: NativePluginWorkerHost;

  static async load(
    plugin: PluginConfiguration,
    root: string,
    index?: number
  ): Promise<NativeIsolatedPlugin> {
    const moduleName = typeof plugin === 'string' ? plugin : plugin.plugin;
    const { name, pluginPath, shouldRegisterTSTranspiler } =
      await resolveNxPlugin(moduleName, root, getNxRequirePaths(root));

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
      instance.setupHooks(await instance.host.load(instance.spawn()));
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
    private readonly root: string,
    name: string,
    private readonly pluginPath: string,
    private readonly shouldRegisterTSTranspiler: boolean,
    public readonly index?: number
  ) {
    this.name = name;
    this.host = new NativePluginWorkerHost(
      {
        plugin,
        name,
        root,
        pluginPath,
        shouldRegisterTSTranspiler,
        workspaceRoot,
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

  /** A fresh spawn when the host has no worker up to answer the next call. */
  private respawn(): PluginWorkerSpawn | undefined {
    return this.host.alive ? undefined : this.spawn();
  }

  private spawn(): PluginWorkerSpawn {
    return pluginWorkerSpawn(
      this.name,
      this.root,
      this.pluginPath,
      this.shouldRegisterTSTranspiler
    );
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
        (configFiles, context) =>
          this.hook<'createNodes', CreateNodesResults>(
            (spawn) => this.host.createNodes(configFiles, context, spawn),
            (payload) => payload.result,
            []
          ),
      ];
    }
    if (loaded.hasCreateDependencies) {
      self.createDependencies = (context) =>
        this.hook<'createDependencies', RawProjectGraphDependency[]>(
          (spawn) => this.host.createDependencies(context, spawn),
          (payload) => payload.dependencies,
          []
        );
    }
    if (loaded.hasCreateMetadata) {
      self.createMetadata = (graph, context) =>
        this.hook<'createMetadata', ProjectsMetadata>(
          (spawn) => this.host.createMetadata(graph, context, spawn),
          (payload) => payload.metadata,
          {}
        );
    }
    if (loaded.hasPreTasksExecution) {
      self.preTasksExecution = (context) =>
        this.hook<'preTasksExecution', NodeJS.ProcessEnv>(
          (spawn) => this.host.preTasksExecution(context, spawn),
          (payload) => payload.mutations,
          {}
        );
    }
    if (loaded.hasPostTasksExecution) {
      self.postTasksExecution = (context) =>
        this.hook<'postTasksExecution', void>(
          (spawn) =>
            this.host.postTasksExecution(stubTerminalOutputs(context), spawn),
          () => undefined,
          undefined
        );
    }
  }

  /**
   * A `null` reply is a hook the worker withdrew on a respawn. A worker that
   * stopped after `respawn` saw it up is asked for once more, with a spawn.
   */
  private async hook<TType extends Hook, TResult>(
    send: (
      spawn: PluginWorkerSpawn | undefined
    ) => Promise<MessageResult<TType>['payload'] | null>,
    read: (
      payload: Extract<MessageResult<TType>['payload'], { success: true }>
    ) => TResult,
    withdrawn: TResult
  ): Promise<TResult> {
    let payload: MessageResult<TType>['payload'] | null;
    try {
      payload = await send(this.respawn()).catch((e) => {
        if (e?.code !== PluginHostErrorCode.PluginWorkerNeedsSpawn) {
          throw e;
        }
        return send(this.spawn());
      });
    } catch (e) {
      throw toPluginError(e);
    }
    if (payload === null) {
      return withdrawn;
    }
    if (payload.success === false) {
      throw payload.error;
    }
    return read(
      payload as Extract<MessageResult<TType>['payload'], { success: true }>
    );
  }

  async setWorkerEnv(env: Record<string, string>): Promise<void> {
    let payload: MessageResult<'setWorkerEnv'>['payload'] | null;
    try {
      payload = await this.host.setWorkerEnv(env);
    } catch (e) {
      throw toPluginError(e);
    }
    if (payload?.success === false) {
      throw payload.error;
    }
  }

  notifyPhaseAborted(phase: Phase, lastCompletedHook: Hook): void {
    this.host.notifyPhaseAborted(phase, lastCompletedHook);
  }

  dispose(): void {
    this.host.dispose();
  }

  shutdown(): void {
    this.host.shutdown();
  }
}

/**
 * Rebuilds the error the TS host throws for the same failure. A value the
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
    case PluginHostErrorCode.PluginWorkerExitedBeforeConnect: {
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
    case PluginHostErrorCode.PluginWorkerConnectRefused:
      return markWorkerStartupFailure(
        new Error(
          [
            e.message,
            ...sandboxSocketHint({ certain: true, operation: 'connect' }),
          ].join('\n')
        ),
        'connect'
      );
    case PluginHostErrorCode.PluginWorkerStartFailed:
      return markWorkerStartupFailure(new Error(e.message));
    default:
      return new Error(e.message);
  }
}
