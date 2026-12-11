import type { FileData, ProjectGraph } from '../../config/project-graph';
import type { Task, TaskGraph } from '../../config/task-graph';
import type { Hash } from '../../hasher/task-hasher';
import {
  DaemonErrorCode,
  nativeExperimentEnabled,
  NativeDaemonClient as NativeBinding,
  type NativeDaemonSubscription,
  type NativeDaemonSubscriptionEvent,
  type NativeHashTasksRequest,
  type NxWorkspaceFiles,
  type PluginGlobs,
  type TaskOutputs,
  type TaskRun,
  type TaskTarget,
} from '../../native';
import type { AffectedTasksRequest } from '../../project-graph/affected/affected-tasks';
import type { NxPluginCapabilities } from '../../project-graph/plugins/nx-plugin-capabilities';
import type { PreTasksExecutionContext } from '../../project-graph/plugins/public-api';
import type { MaybeStubbedPostTasksExecutionContext } from '../../project-graph/plugins/task-results-stub';
import { getPluginResolveConditionNodeArgs } from '../../plugins/js/utils/typescript';
import type { ConfigurationSourceMaps } from '../../project-graph/utils/project-configuration/source-maps';
import { isSandbox } from '../../utils/is-sandbox';
import { output } from '../../utils/output';
import type {
  FlushSyncGeneratorChangesResult,
  SyncGeneratorRunResult,
} from '../../utils/sync-generators';
import { nxVersion } from '../../utils/versions';
import { workspaceRoot } from '../../utils/workspace-root';
import type {
  DaemonErrorDetails,
  FileWatcherChanges,
  FileWatcherConfig,
  SelectAffectedTasksResponse,
  UltracacheConfigurationVersion,
} from '../generated/daemon-messages';
import { sandboxSocketHint } from '../sandbox-socket-hint';
import { join } from 'path';
import {
  daemonPermissionException,
  daemonProcessException,
  WatcherFailedError,
} from './ts-client';
import type {
  DaemonClient,
  ProjectGraphRecomputation,
  SubscriptionCallback,
  UnregisterCallback,
} from './daemon-client';
import {
  DaemonModeMismatchError,
  VersionMismatchError,
} from './daemon-socket-messenger';
import { DaemonEnablement } from './enablement';
import {
  ensureGraphForWatcher,
  hashTasksPayload,
  projectGraphFromDaemon,
  registerDaemonProcessWithMetricsService,
  withGraphSpinner,
} from './requests';

/**
 * The daemon client behind `NX_NATIVE_EXPERIMENT`: each method calls its
 * counterpart on the Rust client (`native/daemon`). TS domain objects cross as
 * JSON, which this side writes and parses.
 */
export class NativeDaemonClient implements DaemonClient {
  private readonly enablement = new DaemonEnablement();
  private native: NativeBinding | undefined;

  private binding(): NativeBinding {
    this.native ??= new NativeBinding(
      {
        workspaceRoot,
        nxVersion,
        isPluginWorker: !!global.NX_PLUGIN_WORKER,
        daemonScript: join(__dirname, '../server/start.js'),
        // A plugin worker never starts a daemon.
        nodeArgs: global.NX_PLUGIN_WORKER
          ? []
          : getPluginResolveConditionNodeArgs(),
      },
      (pid) => registerDaemonProcessWithMetricsService(pid)
    );
    return this.native;
  }

  private async call<T>(
    send: (binding: NativeBinding) => Promise<T>
  ): Promise<T> {
    try {
      return await send(this.binding());
    } catch (e) {
      throw toClientError(e);
    }
  }

  private async parsed<T>(
    send: (binding: NativeBinding) => Promise<string>
  ): Promise<T> {
    return JSON.parse(await this.call(send));
  }

  enabled(): boolean {
    return this.enablement.enabled();
  }

  warnIfDisabledByMarker(): void {
    this.enablement.warnIfDisabledByMarker();
  }

  reset(): void {
    this.enablement.reset();
    void this.native?.reset();
  }

  isServerAvailable(): Promise<boolean> {
    return this.call((b) => b.isServerAvailable());
  }

  startInBackground(): Promise<number> {
    return this.call((b) => b.startInBackground());
  }

  async stop(): Promise<void> {
    try {
      this.binding().stop();
    } catch (e) {
      const error = toClientError(e);
      output.error({
        title:
          (error instanceof Error && error.message) ||
          'Something unexpected went wrong when stopping the daemon server',
      });
    }
  }

  requestShutdown(): Promise<void> {
    return this.call((b) => b.requestShutdown());
  }

  getProjectGraphAndSourceMaps(): Promise<{
    projectGraph: ProjectGraph;
    sourceMaps: ConfigurationSourceMaps;
  }> {
    return projectGraphFromDaemon(() =>
      withGraphSpinner((spinner) =>
        this.parsed((b) =>
          b.getProjectGraphAndSourceMaps((m) => spinner.setMessage(m))
        )
      )
    );
  }

  hashTasks(
    runnerOptions: any,
    tasks: Task[],
    taskGraph: TaskGraph,
    perTaskEnvs: Record<string, NodeJS.ProcessEnv>,
    cwd: string,
    collectInputs?: boolean,
    ultracacheConfigurationsVersion?: UltracacheConfigurationVersion
  ): Promise<Hash[]> {
    const request = hashTasksRequest(
      runnerOptions,
      tasks,
      taskGraph,
      perTaskEnvs,
      cwd,
      collectInputs,
      ultracacheConfigurationsVersion
    );
    return this.parsed((b) => b.hashTasks(request));
  }

  hashTasksUpfront(
    runnerOptions: any,
    tasks: Task[],
    taskGraph: TaskGraph,
    perTaskEnvs: Record<string, NodeJS.ProcessEnv>,
    cwd: string,
    collectInputs?: boolean,
    ultracacheConfigurationsVersion?: UltracacheConfigurationVersion
  ): Promise<Record<string, Hash>> {
    const request = hashTasksRequest(
      runnerOptions,
      tasks,
      taskGraph,
      perTaskEnvs,
      cwd,
      collectInputs,
      ultracacheConfigurationsVersion
    );
    return this.parsed((b) => b.hashTasksUpfront(request));
  }

  async registerFileWatcher(
    config: FileWatcherConfig,
    callback: SubscriptionCallback<FileWatcherChanges>
  ): Promise<UnregisterCallback> {
    await ensureGraphForWatcher(config, () =>
      this.getProjectGraphAndSourceMaps()
    );
    return this.subscribe((b) =>
      b.registerFileWatcher(JSON.stringify(config), (event) =>
        forward(event, callback)
      )
    );
  }

  registerProjectGraphRecomputationListener(
    callback: SubscriptionCallback<ProjectGraphRecomputation>
  ): Promise<UnregisterCallback> {
    return this.subscribe((b) =>
      b.registerProjectGraphListener((event) => forward(event, callback))
    );
  }

  private async subscribe(
    register: (binding: NativeBinding) => Promise<NativeDaemonSubscription>
  ): Promise<UnregisterCallback> {
    const subscription = await this.call(register);
    return () => subscription.unsubscribe();
  }

  processInBackground(requirePath: string, data: any): Promise<any> {
    return this.parsed((b) =>
      b.processInBackground(requirePath, JSON.stringify(data ?? null))
    );
  }

  recordOutputsHashBatch(entries: TaskOutputs[]): Promise<void> {
    return this.call((b) => b.recordOutputsHashBatch(JSON.stringify(entries)));
  }

  outputsHashesMatchBatch(entries: TaskOutputs[]): Promise<boolean[]> {
    return this.call((b) => b.outputsHashesMatchBatch(JSON.stringify(entries)));
  }

  glob(globs: string[], exclude?: string[]): Promise<string[]> {
    return this.call((b) => b.glob(globs, exclude));
  }

  multiGlob(globs: string[], exclude?: string[]): Promise<string[][]> {
    return this.call((b) => b.multiGlob(globs, exclude));
  }

  globPluginFiles(plugins: PluginGlobs[]): Promise<string[][]> {
    return this.call((b) => b.globPluginFiles(JSON.stringify(plugins)));
  }

  getWorkspaceContextFileData(): Promise<FileData[]> {
    return this.parsed((b) => b.getWorkspaceContextFileData());
  }

  getWorkspaceFiles(
    projectRootMap: Record<string, string>
  ): Promise<NxWorkspaceFiles> {
    return this.parsed((b) => b.getWorkspaceFiles(projectRootMap));
  }

  getFilesInDirectory(dir: string): Promise<string[]> {
    return this.call((b) => b.getFilesInDirectory(dir));
  }

  hashGlob(globs: string[], exclude?: string[]): Promise<string> {
    return this.call((b) => b.hashGlob(globs, exclude));
  }

  hashMultiGlob(globGroups: string[][]): Promise<string[]> {
    return this.call((b) => b.hashMultiGlob(globGroups));
  }

  getFlakyTasks(hashes: string[]): Promise<string[]> {
    return this.call((b) => b.getFlakyTasks(hashes));
  }

  getEstimatedTaskTimings(
    targets: TaskTarget[]
  ): Promise<Record<string, number>> {
    return this.call((b) => b.getEstimatedTaskTimings(JSON.stringify(targets)));
  }

  recordTaskRuns(taskRuns: TaskRun[]): Promise<void> {
    return this.call((b) => b.recordTaskRuns(JSON.stringify(taskRuns)));
  }

  getSyncGeneratorChanges(
    generators: string[]
  ): Promise<SyncGeneratorRunResult[]> {
    return this.parsed((b) => b.getSyncGeneratorChanges(generators));
  }

  flushSyncGeneratorChangesToDisk(
    generators: string[]
  ): Promise<FlushSyncGeneratorChangesResult> {
    return this.parsed((b) => b.flushSyncGeneratorChangesToDisk(generators));
  }

  getRegisteredSyncGenerators(): Promise<{
    globalGenerators: string[];
    taskGenerators: string[];
  }> {
    return this.call((b) => b.getRegisteredSyncGenerators());
  }

  getPluginCapabilities(): Promise<NxPluginCapabilities[]> {
    return this.parsed((b) => b.getPluginCapabilities());
  }

  selectAffectedTasks(
    request: AffectedTasksRequest
  ): Promise<SelectAffectedTasksResponse> {
    return withGraphSpinner((spinner) =>
      this.parsed((b) =>
        b.selectAffectedTasks(JSON.stringify(request), (m) =>
          spinner.setMessage(m)
        )
      )
    );
  }

  updateWorkspaceContext(
    createdFiles: string[],
    updatedFiles: string[],
    deletedFiles: string[]
  ): Promise<void> {
    return this.call((b) =>
      b.updateWorkspaceContext(createdFiles, updatedFiles, deletedFiles)
    );
  }

  runPreTasksExecution(
    context: PreTasksExecutionContext
  ): Promise<NodeJS.ProcessEnv[]> {
    return this.parsed((b) => b.runPreTasksExecution(JSON.stringify(context)));
  }

  shouldRunPostTasksExecution(): Promise<boolean> {
    return this.call((b) => b.shouldRunPostTasksExecution());
  }

  runPostTasksExecution(
    context: MaybeStubbedPostTasksExecutionContext
  ): Promise<void> {
    return this.call((b) => b.runPostTasksExecution(JSON.stringify(context)));
  }

  getNxConsoleStatus() {
    return this.call((b) => b.getNxConsoleStatus());
  }

  setNxConsolePreferenceAndInstall(preference: boolean) {
    return this.call((b) => b.setNxConsolePreferenceAndInstall(preference));
  }

  getConfigureAiAgentsStatus() {
    return this.call((b) => b.getConfigureAiAgentsStatus());
  }

  resetConfigureAiAgentsStatus() {
    return this.call((b) => b.resetConfigureAiAgentsStatus());
  }
}

function hashTasksRequest(
  ...args: Parameters<typeof hashTasksPayload>
): NativeHashTasksRequest {
  const payload = hashTasksPayload(...args);
  return {
    runnerOptions: JSON.stringify(payload.runnerOptions ?? null),
    tasks: JSON.stringify(payload.tasks),
    taskGraph: JSON.stringify(payload.taskGraph),
    taskEnvs: payload.taskEnvs,
    cwd: payload.cwd,
    collectInputs: payload.collectInputs,
    ultracacheConfigurationsVersion: payload.ultracacheConfigurationsVersion,
  };
}

function forward<T>(
  event: NativeDaemonSubscriptionEvent,
  callback: SubscriptionCallback<T>
) {
  switch (event.kind) {
    case 'data': {
      let data: T;
      try {
        data = JSON.parse(event.data!);
      } catch (e) {
        return callback(e instanceof Error ? e : new Error(String(e)), null);
      }
      return callback(null, data);
    }
    case 'watcherFailed':
      return callback(new WatcherFailedError(event.message!), null);
    case 'error':
      // `nx watch` and `nx graph --watch` exit on a daemon mismatch only when
      // they see its type.
      return callback(
        mismatchError(event.code) ?? new Error(event.message),
        null
      );
    case 'reconnecting':
    case 'reconnected':
    case 'closed':
      return callback(event.kind, null);
  }
}

function mismatchError(code: DaemonErrorCode | undefined): Error | undefined {
  switch (code) {
    case DaemonErrorCode.DaemonVersionMismatch:
      return new VersionMismatchError();
    case DaemonErrorCode.DaemonModeMismatch:
      // The daemon runs in the other mode from this client.
      return new DaemonModeMismatchError(!nativeExperimentEnabled());
  }
}

/** Rebuilds the error the TS client throws for the same failure. */
function toClientError(e: unknown): unknown {
  let details: DaemonErrorDetails;
  try {
    details = JSON.parse((e as Error).message);
  } catch {
    return e;
  }
  const mismatch = mismatchError(details.code);
  if (mismatch) {
    return mismatch;
  }
  switch (details.code) {
    case DaemonErrorCode.DaemonError:
      // Callers read the daemon's error object, e.g. its graph error.
      return details.detail
        ? JSON.parse(details.detail)
        : new Error(details.message);
    case DaemonErrorCode.DaemonConnectPermissionDenied:
      return daemonPermissionException(details.socketPath!, details.detail!);
    case DaemonErrorCode.DaemonConnectNotFound:
      return daemonProcessException(
        [
          'The Daemon Server is not running',
          ...(isSandbox() ? sandboxSocketHint() : []),
        ].join('\n')
      );
    case DaemonErrorCode.DaemonConnectRefused:
      return daemonProcessException(
        'A server instance had not been fully shut down. Please try running the command again.',
        { transient: true }
      );
    case DaemonErrorCode.DaemonConnectReset:
      return daemonProcessException(
        'Unable to connect to the daemon process.',
        {
          transient: true,
        }
      );
    case DaemonErrorCode.DaemonConnectionClosed:
      return daemonProcessException(details.message, { transient: true });
    case DaemonErrorCode.DaemonDeserialize:
      return daemonProcessException(
        [
          'Could not deserialize response from Nx daemon.',
          `Message: ${details.message}`,
          '\n',
          'Received:',
          details.tail,
          '\n',
        ].join('\n')
      );
    case DaemonErrorCode.DaemonStartRefusedBind:
    case DaemonErrorCode.DaemonStartFailed: {
      const certain = details.code === DaemonErrorCode.DaemonStartRefusedBind;
      return daemonProcessException(
        [
          details.message,
          ...(certain || isSandbox() ? sandboxSocketHint({ certain }) : []),
        ].join('\n')
      );
    }
    case DaemonErrorCode.DaemonNotRunning:
    case DaemonErrorCode.DaemonConnectFailed:
    case DaemonErrorCode.DaemonFraming:
    case DaemonErrorCode.DaemonIo:
    case DaemonErrorCode.DaemonPluginConnectionLost:
      return daemonProcessException(details.message);
    default:
      return new Error(details.message);
  }
}
