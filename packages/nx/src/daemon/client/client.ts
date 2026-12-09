import { ChildProcess, spawn } from 'child_process';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'path';
import { performance } from 'perf_hooks';
import { readNxJson } from '../../config/configuration';
import { hasNxJson, NxJsonConfiguration } from '../../config/nx-json';
import { FileData, ProjectGraph } from '../../config/project-graph';
import { Task, TaskGraph } from '../../config/task-graph';
import { shareTaskEnvs } from '../message-types/task-envs';
import { pruneTaskGraph } from '../../tasks-runner/prune-task-graph';
import { Hash } from '../../hasher/task-hasher';
import {
  IS_WASM,
  nativeExperimentEnabled,
  NxWorkspaceFiles,
  PluginGlobs,
  TaskOutputs,
  TaskRun,
  TaskTarget,
} from '../../native';
import {
  coerceToError,
  isDaemonProjectGraphError,
  ProjectGraphError,
} from '../../project-graph/error-types';
import { PreTasksExecutionContext } from '../../project-graph/plugins/public-api';
import type { MaybeStubbedPostTasksExecutionContext } from '../../project-graph/plugins/task-results-stub';
import { getPluginResolveConditionNodeArgs } from '../../plugins/js/utils/typescript';
import { preventRecursionInGraphConstruction } from '../../project-graph/prevent-recursion';
import { ConfigurationSourceMaps } from '../../project-graph/utils/project-configuration/source-maps';
import {
  describeMessage,
  MessageFramingError,
  parseMessage,
} from '../../utils/consume-messages-from-socket';
import type { DelayedSpinner } from '../../utils/delayed-spinner';
import { handleImport } from '../../utils/handle-import';
import { isCI } from '../../utils/is-ci';
import { isSandbox } from '../../utils/is-sandbox';
import { output } from '../../utils/output';
import { isPermissionDenied } from '../../utils/permission-errors';
import { PromisedBasedQueue } from '../../utils/promised-based-queue';
import type {
  FlushSyncGeneratorChangesResult,
  SyncGeneratorRunResult,
} from '../../utils/sync-generators';
import { waitForSocketConnection } from '../../utils/wait-for-socket-connection';
import { workspaceRoot } from '../../utils/workspace-root';
import { getDaemonProcessIdSync, readDaemonProcessJsonCache } from '../cache';
import { isNxVersionMismatch } from '../is-nx-version-mismatch';
import { clientLogger } from '../logger';
import type {
  ChangedFile,
  ConfigureAiAgentsStatusResponse,
  DaemonEnvelope,
  DaemonMessage,
  DaemonRequestOf,
  DaemonRequestType,
  DaemonResponseOf,
  FileWatcherChanges,
  FileWatcherConfig,
  HashTasksPayload,
  NxConsoleStatusResponse,
  SelectAffectedTasksResponse,
  SetNxConsolePreferenceAndInstallResponse,
  UltracacheConfigurationVersion,
} from '../generated/daemon-messages';
import type { AffectedTasksRequest } from '../../project-graph/affected/affected-tasks';
import type { NxPluginCapabilities } from '../../project-graph/plugins/nx-plugin-capabilities';
import { isEmitLogMessage } from '../generated/message-types/emit-log';
import { isUpdateProgressMessage } from '../generated/message-types/update-progress-message';
import {
  DAEMON_DIR_FOR_CURRENT_WORKSPACE,
  DAEMON_OUTPUT_LOG_FILE,
  isDaemonDisabledForThisProcess,
  readDaemonDisabledMarker,
  removeSocketDir,
} from '../tmp-dir';
import { connectToDaemonSocket } from '../socket-utils';
import { sandboxSocketHint } from '../sandbox-socket-hint';
import { SOCKET_REFUSED_EXIT_CODE } from '../../utils/socket-refused-exit-code';
import {
  DaemonSocketMessenger,
  DaemonMismatchError,
} from './daemon-socket-messenger';

import { getDaemonEnv, getDaemonSpawnEnv } from './daemon-environment';
import {
  CLEAR_CACHED_SYNC_GENERATOR_CHANGES,
  type ClearCachedSyncGeneratorChangesRequest,
} from '../generated/message-types/clear-cached-sync-generator-changes';
import {
  GET_CONFIGURE_AI_AGENTS_STATUS,
  type GetConfigureAiAgentsStatusRequest,
} from '../generated/message-types/get-configure-ai-agents-status';
import {
  GET_CONTEXT_FILE_DATA,
  type GetContextFileDataRequest,
} from '../generated/message-types/get-context-file-data';
import {
  GET_ESTIMATED_TASK_TIMINGS,
  type GetEstimatedTaskTimingsRequest,
} from '../generated/message-types/get-estimated-task-timings';
import {
  GET_FILES_IN_DIRECTORY,
  type GetFilesInDirectoryRequest,
} from '../generated/message-types/get-files-in-directory';
import {
  GET_FLAKY_TASKS,
  type GetFlakyTasksRequest,
} from '../generated/message-types/get-flaky-tasks';
import {
  GET_NX_CONSOLE_STATUS,
  type GetNxConsoleStatusRequest,
} from '../generated/message-types/get-nx-console-status';
import {
  GET_NX_WORKSPACE_FILES,
  type GetNxWorkspaceFilesRequest,
} from '../generated/message-types/get-nx-workspace-files';
import {
  GET_PLUGIN_CAPABILITIES,
  type GetPluginCapabilitiesRequest,
} from '../generated/message-types/get-plugin-capabilities';
import {
  GET_REGISTERED_SYNC_GENERATORS,
  type GetRegisteredSyncGeneratorsRequest,
} from '../generated/message-types/get-registered-sync-generators';
import {
  GET_SYNC_GENERATOR_CHANGES,
  type GetSyncGeneratorChangesRequest,
} from '../generated/message-types/get-sync-generator-changes';
import { GLOB, type GlobRequest } from '../generated/message-types/glob';
import {
  GLOB_PLUGIN_FILES,
  type GlobPluginFilesRequest,
} from '../generated/message-types/glob-plugin-files';
import {
  HASH_GLOB,
  type HashGlobRequest,
} from '../generated/message-types/hash-glob';
import {
  HASH_MULTI_GLOB,
  type HashMultiGlobRequest,
} from '../generated/message-types/hash-multi-glob';
import { HASH_TASKS } from '../generated/message-types/hash-tasks';
import { HASH_TASKS_UPFRONT } from '../generated/message-types/hash-tasks-upfront';
import {
  MULTI_GLOB,
  type MultiGlobRequest,
} from '../generated/message-types/multi-glob';
import { OUTPUTS_HASHES_MATCH_BATCH } from '../generated/message-types/outputs-hashes-match-batch';
import {
  POST_TASKS_EXECUTION,
  type PostTasksExecutionRequest,
} from '../generated/message-types/post-tasks-execution';
import {
  PRE_TASKS_EXECUTION,
  type PreTasksExecutionRequest,
} from '../generated/message-types/pre-tasks-execution';
import { PROCESS_IN_BACKGROUND } from '../generated/message-types/process-in-background';
import { RECORD_OUTPUTS_HASH_BATCH } from '../generated/message-types/record-outputs-hash-batch';
import {
  RECORD_TASK_RUNS,
  type RecordTaskRunsRequest,
} from '../generated/message-types/record-task-runs';
import { REGISTER_FILE_WATCHER } from '../generated/message-types/register-file-watcher';
import { REGISTER_PROJECT_GRAPH_LISTENER } from '../generated/message-types/register-project-graph-listener';
import { REQUEST_PROJECT_GRAPH } from '../generated/message-types/request-project-graph';
import { REQUEST_SHUTDOWN } from '../generated/message-types/request-shutdown';
import {
  RESET_CONFIGURE_AI_AGENTS_STATUS,
  type ResetConfigureAiAgentsStatusRequest,
} from '../generated/message-types/reset-configure-ai-agents-status';
import {
  SELECT_AFFECTED_TASKS,
  type SelectAffectedTasksRequest,
} from '../generated/message-types/select-affected-tasks';
import {
  SET_NX_CONSOLE_PREFERENCE_AND_INSTALL,
  type SetNxConsolePreferenceAndInstallRequest,
} from '../generated/message-types/set-nx-console-preference-and-install';
import {
  SHOULD_RUN_POST_TASKS_EXECUTION,
  type ShouldRunPostTasksExecutionRequest,
} from '../generated/message-types/should-run-post-tasks-execution';
import {
  UPDATE_WORKSPACE_CONTEXT,
  type UpdateWorkspaceContextRequest,
} from '../generated/message-types/update-workspace-context';

/** A refused connect: the errno, and the path it was made against. */
type ConnectRefusal = {
  error: NodeJS.ErrnoException;
  socketPath: string;
};

declare global {
  var NX_PLUGIN_WORKER: boolean | undefined;
}

export type UnregisterCallback = () => void;

export enum DaemonStatus {
  CONNECTING,
  DISCONNECTED,
  CONNECTED,
}

const WAIT_FOR_SERVER_CONFIG = {
  delayMs: 10,
  maxAttempts: 6000, // 6000 * 10ms = 60 seconds
};

/**
 * The daemon's workspace watcher died. Nothing it serves will see file changes
 * again, so a watching client has to restart rather than keep waiting.
 */
export class WatcherFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WatcherFailedError';
    Object.setPrototypeOf(this, WatcherFailedError.prototype);
  }
}

/**
 * A framing failure repeats on every redial, so the watcher channels stop
 * re-dialing once this many land back to back without a message in between.
 */
const MAX_CONSECUTIVE_FRAMING_FAILURES = 3;

// Task results get written back onto these task objects as the run
// progresses — hash/hashDetails/timestamps by hashing and the orchestrator,
// terminalOutput by the Nx Cloud life cycle (untyped) — so a later message
// would otherwise re-ship every earlier result.
function withoutTaskResults(
  tasks: Task[],
  taskGraph: TaskGraph
): { tasks: Task[]; taskGraph: TaskGraph } {
  const pruned = pruneTaskGraph(taskGraph);
  return { tasks: tasks.map((t) => pruned.tasks[t.id]), taskGraph: pruned };
}

export class DaemonClient {
  private readonly nxJson: NxJsonConfiguration | null;

  constructor() {
    try {
      this.nxJson = readNxJson();
    } catch (e) {
      this.nxJson = null;
    }
    this.reset();
  }

  private queue = new PromisedBasedQueue();
  private socketMessenger: DaemonSocketMessenger | null = null;

  private currentMessage: DaemonMessage | null = null;
  private currentResolve: ((value: unknown) => void) | null = null;
  private currentReject: ((reason: unknown) => void) | null = null;
  // Tracks the spinner owned by the in-flight request so streamed
  // progress updates are routed to the caller's spinner instead of
  // mutating the process-wide globalSpinner (which may belong to an
  // unrelated command).
  private currentSpinner: DelayedSpinner | null = null;

  private _enabled: boolean | undefined;
  private _disabledMarkerReason: string | undefined;
  private _daemonStatus: DaemonStatus = DaemonStatus.DISCONNECTED;
  private _waitForDaemonReady: Promise<void> | null = null;
  private _daemonReady: () => void = () => {};
  private _daemonReadyFailed: ((err: unknown) => void) | null = null;
  // Terminal once set — see `handleConnectionError`.
  private _pluginWorkerConnectionLost: Error | null = null;

  // Shared file watcher connection state
  private fileWatcherMessenger: DaemonSocketMessenger | undefined;
  private fileWatcherReconnecting: boolean = false;
  private fileWatcherFramingFailures = 0;
  private fileWatcherRegistrations = new Map<
    string,
    { resolve: () => void; reject: (error: Error) => void }
  >();
  private fileWatcherCallbacks: Map<
    string,
    (
      error: Error | null | 'reconnecting' | 'reconnected' | 'closed',
      data: FileWatcherChanges | null
    ) => void
  > = new Map();
  private fileWatcherConfigs: Map<string, FileWatcherConfig> = new Map();

  // Shared project graph listener connection state
  private projectGraphListenerMessenger: DaemonSocketMessenger | undefined;
  private projectGraphListenerReconnecting: boolean = false;
  private projectGraphListenerFramingFailures = 0;
  private projectGraphListenerCallbacks: Map<
    string,
    (
      error: Error | null | 'reconnecting' | 'reconnected' | 'closed',
      data: {
        projectGraph: ProjectGraph;
        sourceMaps: ConfigurationSourceMaps;
        error: Error | null;
      } | null
    ) => void
  > = new Map();

  enabled() {
    if (this._enabled === undefined) {
      this._disabledMarkerReason = undefined;
      const useDaemonProcessOption = this.nxJson?.useDaemonProcess;
      const env = process.env.NX_DAEMON;

      // env takes precedence
      // option=true,env=false => no daemon
      // option=false,env=undefined => no daemon
      // option=false,env=false => no daemon

      // option=undefined,env=undefined => daemon
      // option=true,env=true => daemon
      // option=false,env=true => daemon

      // CI=true,env=undefined => no daemon
      // CI=true,env=false => no daemon
      // CI=true,env=true => daemon

      // docker=true,env=undefined => no daemon
      // docker=true,env=false => no daemon
      // docker=true,env=true => daemon
      // WASM => no daemon because file watching does not work
      // version mismatch => no daemon because the installed nx version differs from the running one

      // disabled marker,env=undefined => no daemon
      // disabled marker,env=true => daemon
      if (
        isNxVersionMismatch() ||
        ((isCI() || isDocker()) && env !== 'true') ||
        isDaemonDisabledForThisProcess() ||
        nxJsonIsNotPresent() ||
        (useDaemonProcessOption === undefined && env === 'false') ||
        (useDaemonProcessOption === true && env === 'false') ||
        (useDaemonProcessOption === false && env === undefined) ||
        (useDaemonProcessOption === false && env === 'false')
      ) {
        this._enabled = false;
      } else if (IS_WASM) {
        output.warn({
          title:
            'The Nx Daemon is unsupported in WebAssembly environments. Some things may be slower than or not function as expected.',
        });
        this._enabled = false;
      } else {
        this._disabledMarkerReason =
          env === 'true' ? undefined : readDaemonDisabledMarker();
        this._enabled = this._disabledMarkerReason === undefined;
      }
    }
    return this._enabled;
  }

  /**
   * Says why the daemon is off when the on-disk marker is the cause. Kept out
   * of `enabled()` so `nx reset`, which reads it to clear the marker, stays quiet.
   */
  warnIfDisabledByMarker() {
    this.enabled();
    if (this._disabledMarkerReason !== undefined) {
      warnDaemonDisabledByMarker(this._disabledMarkerReason);
    }
  }

  reset() {
    this.rejectFileWatcherRegistrations(new Error('Daemon client reset'));
    this.socketMessenger?.close();
    this.socketMessenger = null;
    this.queue = new PromisedBasedQueue();
    this.currentMessage = null;
    this.currentResolve = null;
    this.currentReject = null;
    this._enabled = undefined;

    // Clean up file watcher and project graph listener connections
    this.fileWatcherMessenger?.close();
    this.fileWatcherMessenger = undefined;
    this.projectGraphListenerMessenger?.close();
    this.projectGraphListenerMessenger = undefined;

    this._daemonStatus = DaemonStatus.DISCONNECTED;
    this._pluginWorkerConnectionLost = null;
    this._waitForDaemonReady = this.createReadyPromise();
  }

  private createReadyPromise(): Promise<void> {
    const promise = new Promise<void>((resolve, reject) => {
      this._daemonReady = resolve;
      this._daemonReadyFailed = reject;
    });
    // Callers don't always await — swallow the unhandled-rejection warning
    // so a rejected ready promise that no one observes doesn't crash the
    // process. Real awaiters still see the rejection.
    promise.catch(() => {});
    return promise;
  }

  // Move out of CONNECTING and surface an error to every caller parked on
  // `_waitForDaemonReady`. Without this, a failure while CONNECTING leaves
  // concurrent callers waiting on a promise that will never settle.
  private failDaemonReady(err: unknown) {
    this._daemonStatus = DaemonStatus.DISCONNECTED;
    this._daemonReadyFailed?.(err);
  }

  private getSocketPath(): string {
    const daemonProcessJson = readDaemonProcessJsonCache();

    if (daemonProcessJson?.socketPath) {
      return daemonProcessJson.socketPath;
    } else {
      throw daemonProcessException(
        'Unable to connect to daemon: no socket path available'
      );
    }
  }

  async requestShutdown(): Promise<void> {
    return this.sendToDaemonViaQueue({
      type: REQUEST_SHUTDOWN,
    });
  }

  async getProjectGraphAndSourceMaps(): Promise<{
    projectGraph: ProjectGraph;
    sourceMaps: ConfigurationSourceMaps;
  }> {
    preventRecursionInGraphConstruction();
    try {
      const response = await this.sendWithGraphSpinner({
        type: REQUEST_PROJECT_GRAPH,
      });
      return {
        projectGraph: response.projectGraph,
        sourceMaps: response.sourceMaps,
      };
    } catch (e) {
      if (isDaemonProjectGraphError(e)) {
        throw ProjectGraphError.fromDaemonProjectGraphError(e);
      } else {
        throw e;
      }
    }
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
    return this.sendToDaemonViaQueue({
      type: HASH_TASKS,
      runnerOptions,
      taskEnvs: shareTaskEnvs(perTaskEnvs) as HashTasksPayload['taskEnvs'],
      ...withoutTaskResults(tasks, taskGraph),
      cwd,
      collectInputs,
      // An External cannot cross the socket: the version names the stored set
      // to hash from. Absent means native hashing.
      ultracacheConfigurationsVersion,
    });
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
    return this.sendToDaemonViaQueue({
      type: HASH_TASKS_UPFRONT,
      runnerOptions,
      taskEnvs: shareTaskEnvs(perTaskEnvs) as HashTasksPayload['taskEnvs'],
      ...withoutTaskResults(tasks, taskGraph),
      cwd,
      collectInputs,
      ultracacheConfigurationsVersion,
    });
  }

  async registerFileWatcher(
    config: FileWatcherConfig,
    callback: (
      error: Error | null | 'reconnecting' | 'reconnected' | 'closed',
      data: FileWatcherChanges | null
    ) => void
  ): Promise<UnregisterCallback> {
    try {
      await this.getProjectGraphAndSourceMaps();
    } catch (e) {
      if (config.allowPartialGraph && e instanceof ProjectGraphError) {
        // we are fine with partial graph
      } else {
        throw e;
      }
    }

    // Generate unique ID for this callback
    const callbackId = Math.random().toString(36).substring(2, 11);

    await this.queue
      .sendToQueue(async () => {
        // Only registrations whose queue entry has started belong to this
        // connection. A failed earlier entry must not reconnect a queued one.
        this.fileWatcherCallbacks.set(callbackId, callback);
        this.fileWatcherConfigs.set(callbackId, config);
        // If we already have a connection, just register the new config
        if (this.fileWatcherMessenger) {
          await this.sendFileWatcherRegistration(callbackId);
          return;
        }

        await this.startDaemonIfNecessary();

        const socketPath = this.getSocketPath();

        this.fileWatcherMessenger = new DaemonSocketMessenger(
          connectToDaemonSocket(socketPath)
        ).listen(
          (message) => {
            try {
              const parsedMessage = parseMessage<any>(message);
              if (this.handleFileWatcherRegistration(parsedMessage)) return;
              // A delivered message means the stream is healthy again.
              this.fileWatcherFramingFailures = 0;
              if (this.handleFileWatcherSideChannelMessage(parsedMessage)) {
                return;
              }
              // Notify all callbacks
              for (const cb of this.fileWatcherCallbacks.values()) {
                cb(null, parsedMessage);
              }
            } catch (e) {
              for (const cb of this.fileWatcherCallbacks.values()) {
                cb(coerceToError(e), null);
              }
            }
          },
          () => {
            // Connection closed - trigger reconnection
            clientLogger.log(
              `[FileWatcher] Socket closed, triggering reconnection`
            );
            this.fileWatcherMessenger = undefined;
            this.rejectFileWatcherRegistrations(
              new Error(
                'Daemon disconnected before watcher registration completed'
              )
            );
            for (const cb of this.fileWatcherCallbacks.values()) {
              cb('reconnecting', null);
            }
            this.reconnectFileWatcher();
          },
          (err) => {
            if (err instanceof DaemonMismatchError) {
              for (const cb of this.fileWatcherCallbacks.values()) {
                cb('closed', null);
              }
              process.exit(1);
            }
            for (const cb of this.fileWatcherCallbacks.values()) {
              cb(err, null);
            }
            if (err instanceof MessageFramingError) {
              this.fileWatcherFramingFailures++;
            }
            // Close so 'close' fires and the reconnect path runs; a framing
            // failure would otherwise leave this channel silent forever.
            this.fileWatcherMessenger?.close();
          }
        );
        await this.sendFileWatcherRegistration(callbackId);
      })
      .catch((error) => {
        this.fileWatcherCallbacks.delete(callbackId);
        this.fileWatcherConfigs.delete(callbackId);
        throw error;
      });

    // Return unregister function
    return () => {
      this.fileWatcherCallbacks.delete(callbackId);
      this.fileWatcherConfigs.delete(callbackId);

      // If no more callbacks, close the connection
      if (this.fileWatcherCallbacks.size === 0) {
        this.fileWatcherMessenger?.close();
        this.fileWatcherMessenger = undefined;
      }
    };
  }

  private sendFileWatcherRegistration(callbackId: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timeout);
        this.fileWatcherRegistrations.delete(callbackId);
      };
      const fail = (error: unknown) => {
        cleanup();
        this.fileWatcherCallbacks.delete(callbackId);
        this.fileWatcherConfigs.delete(callbackId);
        reject(error);
        if (this.fileWatcherCallbacks.size === 0) {
          this.fileWatcherMessenger?.close();
        }
      };
      const timeout = setTimeout(
        () =>
          fail(new Error('Timed out waiting for daemon watcher registration')),
        WAIT_FOR_SERVER_CONFIG.maxAttempts * WAIT_FOR_SERVER_CONFIG.delayMs
      );
      this.fileWatcherRegistrations.set(callbackId, {
        resolve: () => {
          cleanup();
          resolve();
        },
        reject: fail,
      });
      try {
        if (!this.fileWatcherMessenger) {
          throw new Error('The file watcher connection is not open');
        }
        this.fileWatcherMessenger.sendMessage({
          type: REGISTER_FILE_WATCHER,
          config: this.fileWatcherConfigs.get(callbackId)!,
          registrationId: callbackId,
        });
      } catch (error) {
        fail(error);
      }
    });
  }

  private handleFileWatcherRegistration(message: any): boolean {
    if (message?.type === 'FILE_WATCHER_REGISTERED') {
      this.fileWatcherRegistrations.get(message.registrationId)?.resolve();
      return true;
    }
    if (message?.type === 'FILE_WATCHER_REGISTRATION_FAILED') {
      this.fileWatcherRegistrations
        .get(message.registrationId)
        ?.reject(new Error(message.message));
      return true;
    }
    return false;
  }

  private rejectFileWatcherRegistrations(error: Error) {
    for (const registration of [...this.fileWatcherRegistrations.values()]) {
      registration.reject(error);
    }
  }

  /**
   * Handles the messages that can arrive on a watch socket without being a
   * file-change notification, and reports whether the message was one of them.
   *
   * Besides registration acknowledgements, the watch socket carries three
   * kinds of traffic: the FILE-WATCH-CHANGED notifications the callbacks exist
   * for, log lines the daemon wants shown in this terminal (e.g. "your filter
   * dropped every changed file"), and an error response when the daemon
   * failed to handle a message. Only the first is a `data` payload — handing
   * either of the others to the callbacks would have them read
   * `changedProjects` off the wrong shape.
   */
  private handleFileWatcherSideChannelMessage(parsedMessage: any): boolean {
    if (isEmitLogMessage(parsedMessage)) {
      console[parsedMessage.level](parsedMessage.message);
      return true;
    }

    if (parsedMessage?.watcherError) {
      const error = new WatcherFailedError(parsedMessage.watcherError);
      for (const cb of this.fileWatcherCallbacks.values()) {
        cb(error, null);
      }
      return true;
    }

    if (parsedMessage?.error) {
      const error =
        parsedMessage.error instanceof Error
          ? parsedMessage.error
          : new Error(
              parsedMessage.error.message ?? String(parsedMessage.error)
            );
      for (const cb of this.fileWatcherCallbacks.values()) {
        cb(error, null);
      }
      return true;
    }

    return false;
  }

  private async reconnectFileWatcher() {
    // Guard against concurrent reconnection attempts
    if (this.fileWatcherReconnecting) {
      return;
    }

    // The concurrency guard above is cleared before this method recurses, so it
    // bounds overlap rather than iterations. A framing failure is deterministic
    // — re-dialing replays it — so without this the channel would reconnect and
    // re-fail forever. Reaching a payload over NX_MAX_MESSAGE_SIZE does exactly
    // that on every notification.
    if (this.fileWatcherFramingFailures >= MAX_CONSECUTIVE_FRAMING_FAILURES) {
      clientLogger.log(
        `[FileWatcher] Giving up after ${this.fileWatcherFramingFailures} consecutive framing failures`
      );
      this.fileWatcherReconnecting = false;
      for (const cb of this.fileWatcherCallbacks.values()) {
        cb('closed', null);
      }
      return;
    }

    if (this.fileWatcherCallbacks.size === 0) {
      return; // No callbacks to reconnect
    }

    this.fileWatcherReconnecting = true;
    clientLogger.log(
      `[FileWatcher] Starting reconnection for ${this.fileWatcherCallbacks.size} callbacks`
    );

    // Wait for daemon server to be available before trying to reconnect
    let serverAvailable: boolean;
    try {
      ({ available: serverAvailable } = await this.waitForServerToBeAvailable({
        ignoreVersionMismatch: false,
      }));
    } catch (err) {
      // Daemon mismatch - pass error to callbacks so they can handle it
      clientLogger.log(
        `[FileWatcher] Error during reconnection: ${errorMessage(err)}`
      );
      this.fileWatcherReconnecting = false;
      for (const cb of this.fileWatcherCallbacks.values()) {
        cb(coerceToError(err), null);
      }
      return;
    }

    if (!serverAvailable) {
      // Failed to reconnect after all attempts - notify as closed
      clientLogger.log(
        `[FileWatcher] Failed to reconnect - server unavailable`
      );
      this.fileWatcherReconnecting = false;
      for (const cb of this.fileWatcherCallbacks.values()) {
        cb('closed', null);
      }
      return;
    }

    try {
      // Try to reconnect
      const socketPath = this.getSocketPath();
      this.fileWatcherMessenger = new DaemonSocketMessenger(
        connectToDaemonSocket(socketPath)
      ).listen(
        (message) => {
          try {
            const parsedMessage = parseMessage<any>(message);
            if (this.handleFileWatcherRegistration(parsedMessage)) return;
            // A delivered message means the stream is healthy again.
            this.fileWatcherFramingFailures = 0;
            if (this.handleFileWatcherSideChannelMessage(parsedMessage)) {
              return;
            }
            for (const cb of this.fileWatcherCallbacks.values()) {
              cb(null, parsedMessage);
            }
          } catch (e) {
            for (const cb of this.fileWatcherCallbacks.values()) {
              cb(coerceToError(e), null);
            }
          }
        },
        () => {
          // Connection closed - trigger reconnection again
          this.fileWatcherMessenger = undefined;
          this.rejectFileWatcherRegistrations(
            new Error(
              'Daemon disconnected before watcher registration completed'
            )
          );
          // Reset reconnection flag before triggering reconnection
          this.fileWatcherReconnecting = false;
          for (const cb of this.fileWatcherCallbacks.values()) {
            cb('reconnecting', null);
          }
          this.reconnectFileWatcher();
        },
        (err) => {
          if (err instanceof DaemonMismatchError) {
            for (const cb of this.fileWatcherCallbacks.values()) {
              cb('closed', null);
            }
            process.exit(1);
          }
          if (err instanceof MessageFramingError) {
            this.fileWatcherFramingFailures++;
          }
          // The retry loop is driven by 'close', which a framing failure does
          // not emit, so close explicitly to hand off to it.
          this.fileWatcherMessenger?.close();
        }
      );

      // Re-register all stored configs
      for (const cfg of this.fileWatcherConfigs.values()) {
        this.fileWatcherMessenger.sendMessage({
          type: REGISTER_FILE_WATCHER,
          config: cfg,
        });
      }

      // Successfully reconnected - notify callbacks
      clientLogger.log(`[FileWatcher] Reconnected successfully`);
      for (const cb of this.fileWatcherCallbacks.values()) {
        cb('reconnected', null);
      }
      this.fileWatcherReconnecting = false;
    } catch (e) {
      // Failed to reconnect - notify as closed
      clientLogger.log(`[FileWatcher] Reconnection failed: ${errorMessage(e)}`);
      this.fileWatcherReconnecting = false;
      for (const cb of this.fileWatcherCallbacks.values()) {
        cb('closed', null);
      }
    }
  }

  async registerProjectGraphRecomputationListener(
    callback: (
      error: Error | null | 'reconnecting' | 'reconnected' | 'closed',
      data: {
        projectGraph: ProjectGraph;
        sourceMaps: ConfigurationSourceMaps;
        error: Error | null;
      } | null
    ) => void
  ): Promise<UnregisterCallback> {
    // Generate unique ID for this callback
    const callbackId = Math.random().toString(36).substring(2, 11);

    // Store callback
    this.projectGraphListenerCallbacks.set(callbackId, callback);

    await this.queue.sendToQueue(async () => {
      // If we already have a connection, just send the registration
      if (this.projectGraphListenerMessenger) {
        this.projectGraphListenerMessenger.sendMessage({
          type: REGISTER_PROJECT_GRAPH_LISTENER,
        });
        return;
      }

      await this.startDaemonIfNecessary();

      const socketPath = this.getSocketPath();

      this.projectGraphListenerMessenger = new DaemonSocketMessenger(
        connectToDaemonSocket(socketPath)
      ).listen(
        (message) => {
          try {
            const parsedMessage = parseMessage<any>(message);
            // A delivered message means the stream is healthy again.
            this.projectGraphListenerFramingFailures = 0;
            // Notify all callbacks
            for (const cb of this.projectGraphListenerCallbacks.values()) {
              cb(null, parsedMessage);
            }
          } catch (e) {
            for (const cb of this.projectGraphListenerCallbacks.values()) {
              cb(coerceToError(e), null);
            }
          }
        },
        () => {
          // Connection closed - trigger reconnection
          clientLogger.log(
            `[ProjectGraphListener] Socket closed, triggering reconnection`
          );
          this.projectGraphListenerMessenger = undefined;
          for (const cb of this.projectGraphListenerCallbacks.values()) {
            cb('reconnecting', null);
          }
          this.reconnectProjectGraphListener();
        },
        (err) => {
          if (err instanceof DaemonMismatchError) {
            for (const cb of this.projectGraphListenerCallbacks.values()) {
              cb('closed', null);
            }
            process.exit(1);
          }
          for (const cb of this.projectGraphListenerCallbacks.values()) {
            cb(err, null);
          }
          if (err instanceof MessageFramingError) {
            this.projectGraphListenerFramingFailures++;
          }
          this.projectGraphListenerMessenger?.close();
        }
      );
      this.projectGraphListenerMessenger.sendMessage({
        type: REGISTER_PROJECT_GRAPH_LISTENER,
      });
    });

    // Return unregister function
    return () => {
      this.projectGraphListenerCallbacks.delete(callbackId);

      // If no more callbacks, close the connection
      if (this.projectGraphListenerCallbacks.size === 0) {
        this.projectGraphListenerMessenger?.close();
        this.projectGraphListenerMessenger = undefined;
      }
    };
  }

  private async reconnectProjectGraphListener() {
    // Guard against concurrent reconnection attempts
    if (this.projectGraphListenerReconnecting) {
      return;
    }

    // See reconnectFileWatcher: a framing failure repeats on every redial, so
    // the concurrency guard alone cannot bound it.
    if (
      this.projectGraphListenerFramingFailures >=
      MAX_CONSECUTIVE_FRAMING_FAILURES
    ) {
      clientLogger.log(
        `[ProjectGraphListener] Giving up after ${this.projectGraphListenerFramingFailures} consecutive framing failures`
      );
      this.projectGraphListenerReconnecting = false;
      for (const cb of this.projectGraphListenerCallbacks.values()) {
        cb('closed', null);
      }
      return;
    }

    if (this.projectGraphListenerCallbacks.size === 0) {
      return; // No callbacks to reconnect
    }

    this.projectGraphListenerReconnecting = true;
    clientLogger.log(
      `[ProjectGraphListener] Starting reconnection for ${this.projectGraphListenerCallbacks.size} callbacks`
    );

    // Wait for daemon server to be available before trying to reconnect
    let serverAvailable: boolean;
    try {
      ({ available: serverAvailable } = await this.waitForServerToBeAvailable({
        ignoreVersionMismatch: false,
      }));
    } catch (err) {
      // Daemon mismatch - pass error to callbacks so they can handle it
      clientLogger.log(
        `[ProjectGraphListener] Error during reconnection: ${errorMessage(err)}`
      );
      this.projectGraphListenerReconnecting = false;
      for (const cb of this.projectGraphListenerCallbacks.values()) {
        cb(coerceToError(err), null);
      }
      return;
    }

    if (!serverAvailable) {
      // Failed to reconnect after all attempts - notify as closed
      clientLogger.log(
        `[ProjectGraphListener] Failed to reconnect - server unavailable`
      );
      this.projectGraphListenerReconnecting = false;
      for (const cb of this.projectGraphListenerCallbacks.values()) {
        cb('closed', null);
      }
      return;
    }

    try {
      const socketPath = this.getSocketPath();

      // Try to reconnect
      this.projectGraphListenerMessenger = new DaemonSocketMessenger(
        connectToDaemonSocket(socketPath)
      ).listen(
        (message) => {
          try {
            const parsedMessage = parseMessage<any>(message);
            // A delivered message means the stream is healthy again.
            this.projectGraphListenerFramingFailures = 0;
            for (const cb of this.projectGraphListenerCallbacks.values()) {
              cb(null, parsedMessage);
            }
          } catch (e) {
            for (const cb of this.projectGraphListenerCallbacks.values()) {
              cb(coerceToError(e), null);
            }
          }
        },
        () => {
          // Connection closed - trigger reconnection again
          this.projectGraphListenerMessenger = undefined;
          // Reset reconnection flag before triggering reconnection
          this.projectGraphListenerReconnecting = false;
          for (const cb of this.projectGraphListenerCallbacks.values()) {
            cb('reconnecting', null);
          }
          this.reconnectProjectGraphListener();
        },
        (err) => {
          if (err instanceof DaemonMismatchError) {
            for (const cb of this.projectGraphListenerCallbacks.values()) {
              cb('closed', null);
            }
            process.exit(1);
          }
          if (err instanceof MessageFramingError) {
            this.projectGraphListenerFramingFailures++;
          }
          // The retry loop is driven by 'close', which a framing failure does
          // not emit, so close explicitly to hand off to it.
          this.projectGraphListenerMessenger?.close();
        }
      );

      // Re-register
      this.projectGraphListenerMessenger.sendMessage({
        type: REGISTER_PROJECT_GRAPH_LISTENER,
      });

      // Successfully reconnected - notify callbacks
      clientLogger.log(`[ProjectGraphListener] Reconnected successfully`);
      for (const cb of this.projectGraphListenerCallbacks.values()) {
        cb('reconnected', null);
      }
      this.projectGraphListenerReconnecting = false;
    } catch (e) {
      // Failed to reconnect - notify as closed
      clientLogger.log(
        `[ProjectGraphListener] Reconnection failed: ${errorMessage(e)}`
      );
      this.projectGraphListenerReconnecting = false;
      for (const cb of this.projectGraphListenerCallbacks.values()) {
        cb('closed', null);
      }
    }
  }

  processInBackground(requirePath: string, data: any): Promise<any> {
    return this.sendToDaemonViaQueue({
      type: PROCESS_IN_BACKGROUND,
      requirePath,
      data,
    });
  }

  recordOutputsHashBatch(entries: TaskOutputs[]): Promise<any> {
    return this.sendToDaemonViaQueue({
      type: RECORD_OUTPUTS_HASH_BATCH,
      data: entries,
    });
  }

  outputsHashesMatchBatch(entries: TaskOutputs[]): Promise<boolean[]> {
    return this.sendToDaemonViaQueue({
      type: OUTPUTS_HASHES_MATCH_BATCH,
      data: entries,
    });
  }

  glob(globs: string[], exclude?: string[]): Promise<string[]> {
    const message: GlobRequest = {
      type: GLOB,
      globs,
      exclude,
    };
    return this.sendToDaemonViaQueue(message);
  }

  multiGlob(globs: string[], exclude?: string[]): Promise<string[][]> {
    const message: MultiGlobRequest = {
      type: MULTI_GLOB,
      globs,
      exclude,
    };
    return this.sendToDaemonViaQueue(message);
  }

  globPluginFiles(plugins: PluginGlobs[]): Promise<string[][]> {
    const message: GlobPluginFilesRequest = {
      type: GLOB_PLUGIN_FILES,
      plugins,
    };
    return this.sendToDaemonViaQueue(message);
  }

  getWorkspaceContextFileData(): Promise<FileData[]> {
    const message: GetContextFileDataRequest = {
      type: GET_CONTEXT_FILE_DATA,
    };
    return this.sendToDaemonViaQueue(message);
  }

  getWorkspaceFiles(
    projectRootMap: Record<string, string>
  ): Promise<NxWorkspaceFiles> {
    const message: GetNxWorkspaceFilesRequest = {
      type: GET_NX_WORKSPACE_FILES,
      projectRootMap,
    };
    return this.sendToDaemonViaQueue(message);
  }

  getFilesInDirectory(dir: string): Promise<string[]> {
    const message: GetFilesInDirectoryRequest = {
      type: GET_FILES_IN_DIRECTORY,
      dir,
    };
    return this.sendToDaemonViaQueue(message);
  }

  expandFilesInput(globs: string[], projectRoots: string[]): Promise<string[]> {
    const message: HandleExpandFilesInputMessage = {
      type: EXPAND_FILES_INPUT,
      globs,
      projectRoots,
    };
    return this.sendToDaemonViaQueue(message);
  }

  hashGlob(globs: string[], exclude?: string[]): Promise<string> {
    const message: HashGlobRequest = {
      type: HASH_GLOB,
      globs,
      exclude,
    };
    return this.sendToDaemonViaQueue(message);
  }

  hashMultiGlob(globGroups: string[][]): Promise<string[]> {
    const message: HashMultiGlobRequest = {
      type: HASH_MULTI_GLOB,
      globGroups: globGroups,
    };
    return this.sendToDaemonViaQueue(message);
  }

  getFlakyTasks(hashes: string[]): Promise<string[]> {
    const message: GetFlakyTasksRequest = {
      type: GET_FLAKY_TASKS,
      hashes,
    };

    return this.sendToDaemonViaQueue(message);
  }

  async getEstimatedTaskTimings(
    targets: TaskTarget[]
  ): Promise<Record<string, number>> {
    const message: GetEstimatedTaskTimingsRequest = {
      type: GET_ESTIMATED_TASK_TIMINGS,
      targets,
    };

    return this.sendToDaemonViaQueue(message);
  }

  recordTaskRuns(taskRuns: TaskRun[]): Promise<void> {
    const message: RecordTaskRunsRequest = {
      type: RECORD_TASK_RUNS,
      taskRuns,
    };
    return this.sendToDaemonViaQueue(message);
  }

  getSyncGeneratorChanges(
    generators: string[]
  ): Promise<SyncGeneratorRunResult[]> {
    const message: GetSyncGeneratorChangesRequest = {
      type: GET_SYNC_GENERATOR_CHANGES,
      generators,
    };
    return this.sendToDaemonViaQueue(message);
  }

  flushSyncGeneratorChangesToDisk(
    generators: string[]
  ): Promise<FlushSyncGeneratorChangesResult> {
    const message: ClearCachedSyncGeneratorChangesRequest = {
      type: CLEAR_CACHED_SYNC_GENERATOR_CHANGES,
      generators,
    };
    return this.sendToDaemonViaQueue(message);
  }

  getRegisteredSyncGenerators(): Promise<{
    globalGenerators: string[];
    taskGenerators: string[];
  }> {
    const message: GetRegisteredSyncGeneratorsRequest = {
      type: GET_REGISTERED_SYNC_GENERATORS,
    };
    return this.sendToDaemonViaQueue(message);
  }

  getPluginCapabilities(): Promise<NxPluginCapabilities[]> {
    const message: GetPluginCapabilitiesRequest = {
      type: GET_PLUGIN_CAPABILITIES,
    };
    return this.sendToDaemonViaQueue(message);
  }

  /** Selection runs where hashing does, so the plans it builds are reused. */
  selectAffectedTasks(
    request: AffectedTasksRequest
  ): Promise<SelectAffectedTasksResponse> {
    const message: SelectAffectedTasksRequest = {
      type: SELECT_AFFECTED_TASKS,
      request,
    };
    return this.sendWithGraphSpinner(message);
  }

  updateWorkspaceContext(
    createdFiles: string[],
    updatedFiles: string[],
    deletedFiles: string[]
  ): Promise<void> {
    const message: UpdateWorkspaceContextRequest = {
      type: UPDATE_WORKSPACE_CONTEXT,
      createdFiles,
      updatedFiles,
      deletedFiles,
    };
    return this.sendToDaemonViaQueue(message);
  }

  async runPreTasksExecution(
    context: PreTasksExecutionContext
  ): Promise<NodeJS.ProcessEnv[]> {
    const message: PreTasksExecutionRequest = {
      type: PRE_TASKS_EXECUTION,
      context,
    };
    return this.sendToDaemonViaQueue(message);
  }

  shouldRunPostTasksExecution(): Promise<boolean> {
    const message: ShouldRunPostTasksExecutionRequest = {
      type: SHOULD_RUN_POST_TASKS_EXECUTION,
    };
    return this.sendToDaemonViaQueue(message);
  }

  async runPostTasksExecution(
    context: MaybeStubbedPostTasksExecutionContext
  ): Promise<void> {
    const message: PostTasksExecutionRequest = {
      type: POST_TASKS_EXECUTION,
      context,
    };
    return this.sendToDaemonViaQueue(message);
  }

  getNxConsoleStatus(): Promise<NxConsoleStatusResponse> {
    const message: GetNxConsoleStatusRequest = {
      type: GET_NX_CONSOLE_STATUS,
    };
    return this.sendToDaemonViaQueue(message);
  }

  setNxConsolePreferenceAndInstall(
    preference: boolean
  ): Promise<SetNxConsolePreferenceAndInstallResponse> {
    const message: SetNxConsolePreferenceAndInstallRequest = {
      type: SET_NX_CONSOLE_PREFERENCE_AND_INSTALL,
      preference,
    };
    return this.sendToDaemonViaQueue(message);
  }

  getConfigureAiAgentsStatus(): Promise<ConfigureAiAgentsStatusResponse> {
    const message: GetConfigureAiAgentsStatusRequest = {
      type: GET_CONFIGURE_AI_AGENTS_STATUS,
    };
    return this.sendToDaemonViaQueue(message);
  }

  resetConfigureAiAgentsStatus(): Promise<{ success: boolean }> {
    const message: ResetConfigureAiAgentsStatusRequest = {
      type: RESET_CONFIGURE_AI_AGENTS_STATUS,
    };
    return this.sendToDaemonViaQueue(message);
  }

  /**
   * The pre-start probe, returning why it failed rather than leaving it on the
   * instance: `_daemonStatus` does not serialize `isServerAvailable`'s five
   * public callers against `startDaemonIfNecessary`.
   */
  private async probeServer(): Promise<{
    available: boolean;
    refusal?: ConnectRefusal;
  }> {
    return new Promise((resolve, reject) => {
      try {
        const socketPath = this.getSocketPath();
        if (!socketPath) {
          resolve({ available: false });
          return;
        }
        const socket = connectToDaemonSocket(socketPath, () => {
          socket.destroy();
          resolve({ available: true });
        });
        socket.once('error', (err) => {
          // The only place the errno for "the socket is there but refuses us"
          // is produced, and the only thing separating it from "no daemon yet".
          resolve({ available: false, refusal: { error: err, socketPath } });
        });
      } catch (err) {
        if (err instanceof DaemonMismatchError) {
          reject(err); // Let a daemon mismatch bubble up
        }
        resolve({ available: false });
      }
    });
  }

  async isServerAvailable(): Promise<boolean> {
    return (await this.probeServer()).available;
  }

  private async startDaemonIfNecessary() {
    if (this._pluginWorkerConnectionLost) {
      throw this._pluginWorkerConnectionLost;
    }
    if (this._daemonStatus == DaemonStatus.CONNECTED) {
      return;
    }
    // Ensure daemon is running and socket path is available
    if (this._daemonStatus == DaemonStatus.DISCONNECTED) {
      // Create a fresh ready promise for any concurrent caller that hits
      // the CONNECTING branch below before this attempt resolves.
      this._waitForDaemonReady = this.createReadyPromise();
      this._daemonStatus = DaemonStatus.CONNECTING;

      let daemonPid: number | null | undefined = null;
      try {
        let probe: { available: boolean; refusal?: ConnectRefusal };
        try {
          probe = await this.probeServer();
        } catch (err) {
          // Daemon mismatch - treat as server not available, start new one
          if (err instanceof DaemonMismatchError) {
            probe = { available: false };
          } else {
            throw err;
          }
        }
        if (!probe.available) {
          // Carried as a value so no other caller's probe can substitute for it.
          daemonPid = await this.startInBackground(probe.refusal);
        }
        this.setUpConnection();
        this._daemonStatus = DaemonStatus.CONNECTED;
        this._daemonReady();
      } catch (err) {
        // Reset to DISCONNECTED and reject the ready promise so every
        // concurrent caller parked on the CONNECTING branch gets the
        // error instead of hanging forever.
        this.failDaemonReady(err);
        throw err;
      }

      // Outside the try: the connection is established by now, and a throw
      // from here must not undo it.
      daemonPid ??= getDaemonProcessIdSync();
      // Fire-and-forget - don't block daemon connection by waiting for metrics registration
      this.registerDaemonProcessWithMetricsService(daemonPid);
    } else if (this._daemonStatus == DaemonStatus.CONNECTING) {
      await this._waitForDaemonReady;
      const daemonPid = getDaemonProcessIdSync();
      // Fire-and-forget - don't block daemon connection by waiting for metrics registration
      this.registerDaemonProcessWithMetricsService(daemonPid);
    }
  }

  /** Shows the daemon's streamed graph and selection progress while waiting. */
  private async sendWithGraphSpinner<K extends DaemonRequestType>(
    messageToDaemon: DaemonRequestOf<K> & DaemonEnvelope
  ): Promise<DaemonResponseOf<K>> {
    const { DelayedSpinner } = await handleImport<
      typeof import('../../utils/delayed-spinner')
    >('../../utils/delayed-spinner.js', __dirname);
    const spinner = new DelayedSpinner(
      'Calculating the project graph on the Nx Daemon'
    );
    try {
      return await this.sendToDaemonViaQueue(messageToDaemon, spinner);
    } finally {
      spinner.cleanup();
    }
  }

  protected async sendToDaemonViaQueue<K extends DaemonRequestType>(
    messageToDaemon: DaemonRequestOf<K> & DaemonEnvelope,
    spinner?: DelayedSpinner
  ): Promise<DaemonResponseOf<K>> {
    return this.queue.sendToQueue(async () => {
      // Set inside the queued function so a waiting request cannot take
      // over the in-flight request's spinner.
      this.currentSpinner = spinner ?? null;
      try {
        return await this.sendMessageToDaemon(messageToDaemon);
      } finally {
        this.currentSpinner = null;
      }
    });
  }

  private setUpConnection() {
    const socketPath = this.getSocketPath();

    const socket = connectToDaemonSocket(socketPath);
    // Unref the socket so it doesn't keep the process alive. The
    // sendMessageToDaemon method uses a keep-alive setTimeout to
    // explicitly hold the event loop open while awaiting a response.
    socket.unref();
    this.socketMessenger = new DaemonSocketMessenger(socket).listen(
      (message) => this.handleMessage(message),
      () => {
        // it's ok for the daemon to terminate if the client doesn't wait on
        // any messages from the daemon
        if (this.queue.isEmpty()) {
          this.reset();
        } else {
          // Connection closed while we had pending work - try to reconnect
          this._daemonStatus = DaemonStatus.DISCONNECTED;
          this.handleConnectionError(
            daemonProcessException(
              'Daemon process terminated and closed the connection',
              { transient: true }
            )
          );
        }
      },
      (err) => {
        // Every recovery path below is keyed on the socket 'close' event, and a
        // framing failure emits neither 'close' nor 'error'. Without the
        // teardown at the end of this handler the connection stays open and
        // permanently deaf, and the next request waits out the keep-alive.
        if (!err.message) {
          this.inFlightRequest().reject(daemonProcessException(err.toString()));
          this.socketMessenger?.close();
          return;
        }

        let error: any;
        if (isPermissionDenied(err)) {
          // Checked before the ENOENT branch so a refusal can never be read as
          // an absent socket. The 0700 dir and 0600 socket mean the OS refuses
          // this rather than the connect silently succeeding.
          error = daemonPermissionException(socketPath, err.message);
        } else if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
          error = daemonProcessException(
            [
              'The Daemon Server is not running',
              // A denied bind leaves no socket file behind, so the client sees
              // a missing socket rather than a refused connection. Outside a
              // sandbox this is just the ordinary "not started yet" case.
              ...(isSandbox() ? sandboxSocketHint() : []),
            ].join('\n')
          );
        } else if (err.message.startsWith('connect ECONNREFUSED')) {
          error = daemonProcessException(
            `A server instance had not been fully shut down. Please try running the command again.`,
            { transient: true }
          );
        } else if (err.message.startsWith('read ECONNRESET')) {
          error = daemonProcessException(
            `Unable to connect to the daemon process.`,
            { transient: true }
          );
        } else {
          error = daemonProcessException(err.toString());
        }
        this.inFlightRequest().reject(error);
        this.socketMessenger?.close();
      }
    );
  }

  private async handleConnectionError(error: Error) {
    clientLogger.log(`[Reconnect] Connection error detected: ${error.message}`);

    // A plugin worker cannot bring a daemon back — `startInBackground` throws
    // in one — and it is usually hosted by the daemon that just died, so the
    // 60s reconnect poll almost always ends in the same failure. Make the loss
    // terminal instead: the in-flight message and every later one fail fast
    // with a clear error. The cost is that a CLI-hosted worker no longer
    // survives a daemon restart, and that command fails.
    if (global.NX_PLUGIN_WORKER) {
      const pluginWorkerError = daemonProcessException(
        `Plugin worker lost its daemon connection and cannot reconnect: ${error.message}`
      );
      this._pluginWorkerConnectionLost = pluginWorkerError;
      if (this.currentReject) {
        this.currentReject(pluginWorkerError);
      }
      this.failDaemonReady(pluginWorkerError);
      return;
    }

    // Create a new ready promise for new requests to wait on
    this._waitForDaemonReady = this.createReadyPromise();

    // Set status to CONNECTING so new requests will wait for reconnection
    this._daemonStatus = DaemonStatus.CONNECTING;

    try {
      const { available } = await this.waitForServerToBeAvailable({
        ignoreVersionMismatch: false,
      });
      if (!available) {
        // Out of reconnect attempts, so the error that started this stands.
        throw error;
      }
      clientLogger.log(
        `[Reconnect] Reconnection successful, re-establishing connection`
      );
      // Server is back up, establish connection and signal ready
      this.establishConnection();

      // Resend the pending message if one exists
      if (this.currentMessage && this.currentResolve && this.currentReject) {
        // Retry the message directly (not through the queue) to resolve the
        // pending promise that the original queue entry is waiting on.
        // This allows the original queue entry to complete naturally.
        const msg = this.currentMessage;
        const res = this.currentResolve;
        const rej = this.currentReject;
        this.sendMessageToDaemon(msg).then(res, rej);
      }
    } catch (err) {
      this.failDaemonReady(err);
      // A new daemon on a different version and an exhausted reconnect are
      // both answers for the in-flight caller; anything else is unexpected
      // and propagates.
      if (err instanceof DaemonMismatchError || err === error) {
        if (this.currentReject) {
          this.currentReject(err);
        }
        return;
      }
      throw err;
    }
  }

  private establishConnection() {
    this._daemonStatus = DaemonStatus.DISCONNECTED;
    this.setUpConnection();
    this._daemonStatus = DaemonStatus.CONNECTED;
    this._daemonReady();
  }

  /**
   * Wait for daemon server to be available.
   * Used for reconnection - throws DaemonMismatchError if the daemon must be replaced.
   */
  private async waitForServerToBeAvailable(options: {
    ignoreVersionMismatch: boolean;
  }): Promise<{ available: boolean; refusal?: ConnectRefusal }> {
    clientLogger.log(
      `[Client] Waiting for server (max: ${WAIT_FOR_SERVER_CONFIG.maxAttempts} attempts, ${WAIT_FOR_SERVER_CONFIG.delayMs}ms interval)`
    );

    // Poll-scoped, not instance state: reconnect paths have their own flags, so
    // several attempts can be in flight and a shared slot would let one report
    // another's socket.
    let stoppedOnRefusal = false;
    let refusal: ConnectRefusal | undefined;

    const socket = await waitForSocketConnection(
      () => {
        try {
          return this.getSocketPath();
        } catch (err) {
          if (err instanceof DaemonMismatchError) {
            if (!options.ignoreVersionMismatch) {
              throw err;
            }
          }
          // Socket path not available yet — keep polling
          return null;
        }
      },
      {
        maxAttempts: WAIT_FOR_SERVER_CONFIG.maxAttempts,
        delayMs: WAIT_FOR_SERVER_CONFIG.delayMs,
        connect: connectToDaemonSocket,
        onConnectError: (error, socketPath) => {
          refusal = { error, socketPath };
          // A refusal is not expected to become an acceptance, so polling the
          // full 60s budget only delays the same answer. Not absolute:
          // `server.ts` binds before it chmods to 0600, so under a umask that
          // strips owner write a same-user connect can lose a microsecond race
          // and see EACCES. That costs a specific error rather than a retry — a
          // better trade than a 60s hang.
          return (stoppedOnRefusal = isPermissionDenied(error));
        },
      }
    );

    if (socket) {
      socket.destroy();
      clientLogger.log(`[Client] Server available`);
      return { available: true };
    }

    // Keyed on the early exit taken, not on whether an errno was recorded:
    // every failed connect records one, including an ordinary cold start's
    // ENOENT.
    clientLogger.log(
      stoppedOnRefusal
        ? `[Client] Server refused the connection (${refusal?.error.code}), stopped polling`
        : `[Client] Server not available after ${WAIT_FOR_SERVER_CONFIG.maxAttempts} attempts`
    );
    return { available: false, refusal };
  }

  private envReflectionSent = false;
  private async sendMessageToDaemon(message: DaemonMessage): Promise<any> {
    // the first message sent to the daemon includes an env prop
    // that updates the process.env values on the daemon.
    if (!this.envReflectionSent && !global.NX_PLUGIN_WORKER) {
      message.env = getDaemonEnv() as DaemonEnvelope['env'];
      this.envReflectionSent = true;
    }
    await this.startDaemonIfNecessary();

    let keepAlive: NodeJS.Timeout;
    return new Promise((resolve, reject) => {
      performance.mark('sendMessageToDaemon-start');

      // An open promise isn't enough to keep the event loop
      // alive, so we set a timeout here and clear it when we hear
      // back. This **must** be longer than the message timeout used
      // in the plugin isolation messages, or the daemon will timeout before
      // a plugin worker would, and that can result in odd exit behavior.
      keepAlive = setTimeout(
        () => {
          reject(
            new Error('The daemon timed out while processing ' + message.type)
          );
        },
        20 * 60 * 1000
      );

      this.currentMessage = message;
      this.currentResolve = resolve;
      this.currentReject = reject;

      if (!this.socketMessenger) {
        throw new Error('The daemon connection is not open');
      }
      this.socketMessenger.sendMessage(message);
    }).finally(() => {
      clearTimeout(keepAlive);
    });
  }

  protected async registerDaemonProcessWithMetricsService(
    daemonPid: number | null
  ) {
    if (!daemonPid) {
      return;
    }

    try {
      const { getProcessMetricsService } = await handleImport(
        '../../tasks-runner/process-metrics-service.js',
        __dirname
      );
      getProcessMetricsService().registerDaemonProcess(daemonPid);
    } catch {
      // don't error, this is a secondary concern that should not break task execution
    }
  }

  private inFlightRequest() {
    const message = this.currentMessage;
    const resolve = this.currentResolve;
    const reject = this.currentReject;
    if (!message || !resolve || !reject) {
      throw new Error('Received a daemon response with no request in flight');
    }
    return { message, resolve, reject };
  }

  private handleMessage(serializedResult: Buffer) {
    const message = this.currentMessage;
    if (!message) {
      throw new Error('Received a daemon response with no request in flight');
    }
    try {
      performance.mark('result-parse-start-' + message.type);
      const parsedResult = parseMessage<any>(serializedResult);
      performance.mark('result-parse-end-' + message.type);
      performance.measure(
        'deserialize daemon response - ' + message.type,
        'result-parse-start-' + message.type,
        'result-parse-end-' + message.type
      );
      // Streaming messages fire side-effects on the client but do not
      // resolve the pending request promise — the daemon can push several
      // of these before finally sending the real response. Progress
      // updates route through the in-flight request's own spinner so
      // we don't stomp on unrelated commands' spinner text.
      if (isUpdateProgressMessage(parsedResult)) {
        this.currentSpinner?.setMessage(parsedResult.message);
        return;
      }
      if (isEmitLogMessage(parsedResult)) {
        console[parsedResult.level](parsedResult.message);
        return;
      }
      const { resolve, reject } = this.inFlightRequest();
      if (parsedResult.error) {
        reject(parsedResult.error);
      } else {
        performance.measure(
          `${message.type} round trip`,
          'sendMessageToDaemon-start',
          'result-parse-end-' + message.type
        );

        return resolve(parsedResult);
      }
    } catch (e) {
      const endOfResponse = describeMessage(serializedResult, {
        from: 'end',
      });
      this.inFlightRequest().reject(
        daemonProcessException(
          [
            'Could not deserialize response from Nx daemon.',
            `Message: ${errorMessage(e)}`,
            '\n',
            `Received:`,
            endOfResponse,
            '\n',
          ].join('\n')
        )
      );
    }
  }

  /**
   * @param probeRefusal what the caller's pre-start probe saw. The only evidence
   *        when a daemon refuses us and then exits — the poll cannot reproduce it
   *        once the process json is gone. `nx daemon --start` passes nothing.
   */
  async startInBackground(
    probeRefusal?: ConnectRefusal
  ): Promise<ChildProcess['pid']> {
    if (global.NX_PLUGIN_WORKER) {
      throw new Error(
        'Fatal Error: Something unexpected has occurred. Plugin Workers should not start a new daemon process. Please report this issue.'
      );
    }

    mkdirSync(DAEMON_DIR_FOR_CURRENT_WORKSPACE, { recursive: true });
    if (!existsSync(DAEMON_OUTPUT_LOG_FILE)) {
      writeFileSync(DAEMON_OUTPUT_LOG_FILE, '');
    }

    // Redirect the detached daemon's stdout/stderr into the log file. The
    // child dup's these descriptors at spawn, so we close ours right after
    // instead of holding them for the life of this process (Node >=26 turns a
    // file descriptor closed during garbage collection into a fatal error).
    const outFd = openSync(DAEMON_OUTPUT_LOG_FILE, 'a');
    const errFd = openSync(DAEMON_OUTPUT_LOG_FILE, 'a');

    clientLogger.log(`[Client] Starting new daemon server in background`);

    const backgroundProcess = spawn(
      process.execPath,
      [
        // Spawn with the same resolve conditions Nx uses for plugin entries so a
        // source-loaded plugin's transitive workspace imports resolve to source.
        ...getPluginResolveConditionNodeArgs(),
        join(__dirname, `../server/start.js`),
      ],
      {
        cwd: workspaceRoot,
        stdio: ['ignore', outFd, errFd],
        detached: true,
        windowsHide: true,
        shell: false,
        env: getDaemonSpawnEnv(),
      }
    );
    // The child now owns dup'd copies of the descriptors, so release ours.
    closeSync(outFd);
    closeSync(errFd);

    // A refused bind leaves no socket, so the poll below sees only ENOENT and
    // cannot tell a sandbox refusal from a daemon that has not come up yet. The
    // server exits with SOCKET_REFUSED_EXIT_CODE when its own bind hits
    // EPERM/EACCES, which is the only way that errno reaches this process.
    // Attached before `unref` so the listener is registered before the child can
    // exit; `unref` only stops the child holding the event loop open.
    let daemonRefusedSocket = false;
    backgroundProcess.once('exit', (code) => {
      daemonRefusedSocket = code === SOCKET_REFUSED_EXIT_CODE;
    });
    // if this process is the process that spawned the daemon,
    // the daemon env is already up to date
    this.envReflectionSent = true;
    backgroundProcess.unref();

    /**
     * Ensure the server is actually available to connect to via IPC before resolving
     */
    const { available, refusal: polled } =
      await this.waitForServerToBeAvailable({ ignoreVersionMismatch: true });
    if (available) {
      clientLogger.log(
        `[Client] Daemon server started, pid=${backgroundProcess.pid}`
      );
      return backgroundProcess.pid;
    } else {
      // A permission refusal from either source wins, then the poll's errno,
      // then the probe's. Recency alone would report a daemon's ENOENT over the
      // EACCES the probe saw a moment earlier, losing the diagnosis.
      const refusal =
        [polled, probeRefusal].find((r) => r && isPermissionDenied(r.error)) ??
        polled ??
        probeRefusal;
      if (refusal && isPermissionDenied(refusal.error)) {
        // Reported here rather than as a generic startup failure, so it degrades
        // without disabling the daemon until `nx reset`. Both operands come from
        // the refusal: resolving a path here instead would throw once a daemon
        // that failed to bind has unlinked its process json.
        throw daemonPermissionException(
          refusal.socketPath,
          refusal.error.message
        );
      }
      throw daemonProcessException(
        [
          'Failed to start or connect to the Nx Daemon process.',
          // The daemon can fail to start for many reasons, so the guidance is
          // withheld unless its own errno proved a refusal or the environment
          // already says a sandbox is in play. The errno arm is what reaches an
          // agent whose sandbox `isSandbox()` cannot see, such as Copilot CLI.
          ...(daemonRefusedSocket || isSandbox()
            ? sandboxSocketHint({ certain: daemonRefusedSocket })
            : []),
        ].join('\n')
      );
    }
  }

  async stop(): Promise<void> {
    try {
      const pid = getDaemonProcessIdSync();
      if (pid) {
        process.kill(pid, 'SIGTERM');
      }
    } catch (err) {
      if (
        !(
          typeof err === 'object' &&
          err !== null &&
          'code' in err &&
          err.code === 'ESRCH'
        )
      ) {
        output.error({
          title:
            (err instanceof Error && err.message) ||
            'Something unexpected went wrong when stopping the daemon server',
        });
      }
    }

    removeSocketDir();
  }
}

export const daemonClient: DaemonClient = createDaemonClient();

function createDaemonClient(): DaemonClient {
  // The WASM build has no Rust daemon client.
  if (IS_WASM || !nativeExperimentEnabled()) {
    return new DaemonClient();
  }
  // Required here: native-client.ts extends DaemonClient, which must exist first.
  const { NativeDaemonClient } =
    require('./native-client') as typeof import('./native-client');
  return new NativeDaemonClient();
}

let warnedAboutDisabledMarker = false;

function warnDaemonDisabledByMarker(reason: string) {
  // A task's stderr is cached with its output, and the command that owns a
  // plugin worker prints this itself.
  if (
    warnedAboutDisabledMarker ||
    process.env.NX_TASK_TARGET_PROJECT ||
    global.NX_PLUGIN_WORKER
  ) {
    return;
  }
  warnedAboutDisabledMarker = true;
  const [summary] = reason.trim().split('\n');
  output.warn({
    title:
      'Nx Daemon is disabled for this workspace because of an earlier failure, so commands run slower.',
    bodyLines: [
      ...(summary ? [`Reason: ${summary}`] : []),
      'Run "nx reset --only-daemon" to turn it back on, or set NX_DAEMON=true to use it regardless.',
    ],
  });
}

/** Exported for tests: the warning fires once per process. */
export function resetDisabledMarkerWarningForTesting() {
  warnedAboutDisabledMarker = false;
}

export function isDaemonEnabled() {
  return daemonClient.enabled();
}

function isDocker() {
  try {
    statSync('/.dockerenv');
    return true;
  } catch {
    try {
      return readFileSync('/proc/self/cgroup', 'utf8')?.includes('docker');
    } catch {}

    return false;
  }
}

function nxJsonIsNotPresent() {
  return !hasNxJson(workspaceRoot);
}

/**
 * The operating system refused the connection. Most often the socket belongs to
 * another user, which is the guarantee the owner-only socket directory buys —
 * but a sandbox that denies unix-socket connects produces the same errno, so the
 * message does not assert which. Either way it is an environment condition
 * rather than a defect in Nx, and it deliberately does not
 * carry `internalDaemonError`: that tag tells the user to file an issue and
 * disables the daemon until `nx reset`, which would outlast the stale socket
 * that caused it.
 *
 * It also skips the daemon log that `daemonProcessException` appends. The log
 * belongs to *our* daemon; the process holding this socket is someone else's, so
 * quoting it would describe an unrelated run.
 */
export function daemonPermissionException(socketPath: string, cause: string) {
  const error = new Error(
    [
      `The operating system refused the connection to the Nx Daemon socket (${cause}).`,
      '',
      `Socket: ${socketPath}`,
      '',
      'Most often the socket belongs to a different user: a daemon left behind by running Nx under `sudo`, a different uid inside a container, or a working copy shared between accounts. If the socket is your own, a sandbox is refusing the connection instead.',
      'If it belongs to another user, delete the socket above or set NX_SOCKET_DIR to a directory only your user can reach. If you are in a sandbox, allow unix sockets under the Nx socket root: `nx configure-ai-agents` writes that for Claude Code, and the per-agent setting is listed at https://nx.dev/docs/kb/nx-sandbox-unix-sockets',
    ].join('\n')
  );
  (error as any).daemonPermissionError = true;
  return error;
}

/**
 * Exported for testing: the `internalDaemonError` tag decides whether a daemon
 * failure degrades to a daemonless graph build or aborts the command.
 *
 * `transient` marks a failure the next command is not expected to repeat, such
 * as a dropped connection. It turns the daemon off for the process only.
 */
export function daemonProcessException(
  message: string,
  { transient = false }: { transient?: boolean } = {}
) {
  // The log is an enrichment, not the classifier: it is absent on a first run,
  // which is exactly when the daemon is most likely to fail to start.
  let body = message;
  try {
    let log = readFileSync(DAEMON_OUTPUT_LOG_FILE).toString().split('\n');
    if (log.length > 20) {
      log = log.slice(log.length - 20);
    }
    body = [
      message,
      '',
      'Messages from the log:',
      ...log,
      '\n',
      `More information: ${DAEMON_OUTPUT_LOG_FILE}`,
    ].join('\n');
  } catch {}

  const error = new Error(body);
  (error as any).internalDaemonError = true;
  if (transient) {
    (error as any).transientDaemonError = true;
  }
  return error;
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
