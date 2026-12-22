import type { FileData, ProjectGraph } from '../../config/project-graph';
import type { Task, TaskGraph } from '../../config/task-graph';
import type { Hash } from '../../hasher/task-hasher';
import {
  DaemonErrorCode,
  nativeExperimentEnabled,
  NativeDaemonClient as NativeBinding,
  type NativeDaemonLaunch,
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
import { ensureSecureNativeFileCacheLocation } from '../../native/native-file-cache-location';
import { adoptDaemonProjectGraph } from '../../native/transform-objects';
import { preventRecursionInGraphConstruction } from '../../project-graph/prevent-recursion';
import type { ConfigurationSourceMaps } from '../../project-graph/utils/project-configuration/source-maps';
import { sharedWorkspaceDataDirectory } from '../../utils/db-connection';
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
} from '../message-types/messages';
import { sandboxSocketHint } from '../sandbox-socket-hint';
import {
  cacheDirectoryForWorkspace,
  workspaceDataDirectoryForWorkspace,
} from '../../utils/cache-directory';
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
import { findNxBinary } from './nx-binary';
import {
  asProjectGraphError,
  hashTasksPayload,
  projectGraphFromDaemon,
  registerDaemonProcessWithMetricsService,
  withGraphSpinner,
} from './requests';

interface GraphSubscription {
  listeners: Map<symbol, SubscriptionCallback<ProjectGraphRecomputation>>;
  registered: Promise<UnregisterCallback>;
}

/**
 * How to start the Rust daemon. Without an `nx` binary the client starts the
 * TS server.
 */
function nativeDaemonLaunch(): NativeDaemonLaunch | undefined {
  const binary = findNxBinary();
  if (!binary) {
    return undefined;
  }
  let installedNxPackageJson: string | undefined;
  try {
    installedNxPackageJson = require.resolve('nx/package.json', {
      paths: [workspaceRoot],
    });
  } catch {}
  return {
    binary,
    copyBinaryTo: binaryCopyDirectory(),
    jsHostScript: join(__dirname, '../server/js-host/start.js'),
    workspaceDataDirectory: workspaceDataDirectoryForWorkspace(workspaceRoot),
    dbDirectory: sharedWorkspaceDataDirectory(workspaceRoot),
    cacheDirectory: cacheDirectoryForWorkspace(workspaceRoot),
    installedNxPackageJson,
  };
}

/** Only Windows locks an executable while it runs. */
function binaryCopyDirectory(): string | undefined {
  return process.platform === 'win32' &&
    process.env.NX_SKIP_NATIVE_FILE_CACHE !== 'true'
    ? (ensureSecureNativeFileCacheLocation() ?? undefined)
    : undefined;
}

/**
 * The daemon client behind `NX_NATIVE_EXPERIMENT`: each method calls its
 * counterpart on the Rust client (`native/daemon`). Arguments and results cross
 * the binding as JS values; only the socket carries a serialized form.
 */
export class NativeDaemonClient implements DaemonClient {
  private readonly enablement = new DaemonEnablement();
  private native: NativeBinding | undefined;
  private graphSubscription: GraphSubscription | undefined;

  private binding(): NativeBinding {
    this.native ??= new NativeBinding(
      {
        workspaceRoot,
        nxVersion,
        isPluginWorker: !!global.NX_PLUGIN_WORKER,
        daemonScript: join(__dirname, '../server/start.js'),
        nativeDaemon: global.NX_PLUGIN_WORKER
          ? undefined
          : nativeDaemonLaunch(),
        // A plugin worker never starts a daemon.
        nodeArgs: global.NX_PLUGIN_WORKER
          ? []
          : getPluginResolveConditionNodeArgs(),
      },
      (pid) => registerDaemonProcessWithMetricsService(pid),
      ({ level, message }) => console[level](message)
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

  enabled(): boolean {
    return this.enablement.enabled();
  }

  nativeBinding(): NativeBinding {
    return this.binding();
  }

  warnIfDisabledByMarker(): void {
    this.enablement.warnIfDisabledByMarker();
  }

  reset(): void {
    this.enablement.reset();
    this.graphSubscription = undefined;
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
    return projectGraphFromDaemon(async () => {
      const { handle, ...graph } = await withGraphSpinner((spinner) =>
        this.call((b) =>
          b.getProjectGraphAndSourceMaps((m) => spinner.setMessage(m))
        )
      );
      adoptDaemonProjectGraph(graph.projectGraph, handle);
      return graph;
    });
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
    return this.call((b) => b.hashTasks(request));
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
    return this.call((b) => b.hashTasksUpfront(request));
  }

  async registerFileWatcher(
    config: FileWatcherConfig,
    callback: SubscriptionCallback<FileWatcherChanges>
  ): Promise<UnregisterCallback> {
    preventRecursionInGraphConstruction();
    try {
      return await withGraphSpinner((spinner) =>
        this.subscribe((b) =>
          b.registerFileWatcher(
            config,
            (event) => forward(event, callback),
            (message) => spinner.setMessage(message)
          )
        )
      );
    } catch (e) {
      throw asProjectGraphError(e);
    }
  }

  /**
   * Graph listeners share one native subscription, so a recomputed graph is
   * converted to JS once, however many listeners there are.
   */
  async registerProjectGraphRecomputationListener(
    callback: SubscriptionCallback<ProjectGraphRecomputation>
  ): Promise<UnregisterCallback> {
    const subscription = (this.graphSubscription ??= this.subscribeToGraph());
    const id = Symbol();
    subscription.listeners.set(id, callback);
    let unsubscribe: UnregisterCallback;
    try {
      unsubscribe = await subscription.registered;
    } catch (e) {
      subscription.listeners.delete(id);
      this.retireGraphSubscription(subscription);
      throw e;
    }
    return () => {
      if (
        subscription.listeners.delete(id) &&
        subscription.listeners.size === 0
      ) {
        this.retireGraphSubscription(subscription);
        unsubscribe();
      }
    };
  }

  private subscribeToGraph(): GraphSubscription {
    const subscription: GraphSubscription = {
      listeners: new Map(),
      registered: this.subscribe((b) =>
        b.registerProjectGraphListener((event) => {
          // Rust ends the subscription after `closed`, and after an error while
          // reconnecting, which looks like any other error here. Later
          // listeners get a new subscription; these keep this one.
          if (event.kind === 'closed' || event.kind === 'error') {
            this.retireGraphSubscription(subscription);
          }
          forward<ProjectGraphRecomputation>(event, (error, data) => {
            for (const listener of subscription.listeners.values()) {
              listener(error, data);
            }
          });
        })
      ),
    };
    return subscription;
  }

  private retireGraphSubscription(subscription: GraphSubscription): void {
    if (this.graphSubscription === subscription) {
      this.graphSubscription = undefined;
    }
  }

  private async subscribe(
    register: (binding: NativeBinding) => Promise<NativeDaemonSubscription>
  ): Promise<UnregisterCallback> {
    const subscription = await this.call(register);
    return () => subscription.unsubscribe();
  }

  processInBackground(requirePath: string, data: any): Promise<any> {
    return this.call((b) => b.processInBackground(requirePath, data));
  }

  recordOutputsHashBatch(entries: TaskOutputs[]): Promise<void> {
    return this.call((b) => b.recordOutputsHashBatch(entries));
  }

  outputsHashesMatchBatch(entries: TaskOutputs[]): Promise<boolean[]> {
    return this.call((b) => b.outputsHashesMatchBatch(entries));
  }

  glob(globs: string[], exclude?: string[]): Promise<string[]> {
    return this.call((b) => b.glob(globs, exclude));
  }

  multiGlob(globs: string[], exclude?: string[]): Promise<string[][]> {
    return this.call((b) => b.multiGlob(globs, exclude));
  }

  globPluginFiles(plugins: PluginGlobs[]): Promise<string[][]> {
    return this.call((b) => b.globPluginFiles(plugins));
  }

  getWorkspaceContextFileData(): Promise<FileData[]> {
    return this.call((b) => b.getWorkspaceContextFileData());
  }

  getWorkspaceFiles(
    projectRootMap: Record<string, string>
  ): Promise<NxWorkspaceFiles> {
    return this.call((b) => b.getWorkspaceFiles(projectRootMap));
  }

  getFilesInDirectory(dir: string): Promise<string[]> {
    return this.call((b) => b.getFilesInDirectory(dir));
  }

  expandFilesInput(globs: string[], projectRoots: string[]): Promise<string[]> {
    return this.call((b) => b.expandFilesInput(globs, projectRoots));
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
    return this.call((b) => b.getEstimatedTaskTimings(targets));
  }

  recordTaskRuns(taskRuns: TaskRun[]): Promise<void> {
    return this.call((b) => b.recordTaskRuns(taskRuns));
  }

  getSyncGeneratorChanges(
    generators: string[]
  ): Promise<SyncGeneratorRunResult[]> {
    return this.call((b) => b.getSyncGeneratorChanges(generators));
  }

  flushSyncGeneratorChangesToDisk(
    generators: string[]
  ): Promise<FlushSyncGeneratorChangesResult> {
    return this.call((b) => b.flushSyncGeneratorChangesToDisk(generators));
  }

  getRegisteredSyncGenerators(): Promise<{
    globalGenerators: string[];
    taskGenerators: string[];
  }> {
    return this.call((b) => b.getRegisteredSyncGenerators());
  }

  getPluginCapabilities(): Promise<NxPluginCapabilities[]> {
    return this.call((b) => b.getPluginCapabilities());
  }

  selectAffectedTasks(
    request: AffectedTasksRequest
  ): Promise<SelectAffectedTasksResponse> {
    return withGraphSpinner((spinner) =>
      this.call((b) =>
        b.selectAffectedTasks(request, (m) => spinner.setMessage(m))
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
    return this.call((b) => b.runPreTasksExecution(context));
  }

  shouldRunPostTasksExecution(): Promise<boolean> {
    return this.call((b) => b.shouldRunPostTasksExecution());
  }

  runPostTasksExecution(
    context: MaybeStubbedPostTasksExecutionContext
  ): Promise<void> {
    return this.call((b) => b.runPostTasksExecution(context));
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
    runnerOptions: payload.runnerOptions ?? null,
    tasks: payload.tasks,
    taskGraph: payload.taskGraph,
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
    case 'data':
      return callback(null, event.data);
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
export function toClientError(e: unknown): unknown {
  const details = e as
    | (Error & Omit<Partial<DaemonErrorDetails>, 'message'>)
    | undefined;
  if (
    typeof details?.code !== 'string' ||
    !details.code.startsWith('DAEMON_')
  ) {
    return e;
  }
  const mismatch = mismatchError(details.code);
  if (mismatch) {
    return mismatch;
  }
  switch (details.code) {
    case DaemonErrorCode.DaemonError:
      // Callers read the daemon's error object, e.g. its graph error.
      return details.daemonError ?? new Error(details.message);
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
