import { chmodSync, existsSync } from 'fs';
import { isPermissionDenied } from '../../utils/permission-errors';
import { SOCKET_REFUSED_EXIT_CODE } from '../../utils/socket-refused-exit-code';
import { createServer, Server, Socket } from 'net';
import { join } from 'path';
import { startAnalytics } from '../../analytics';
import { coerceToError } from '../../project-graph/error-types';
import { hashArray } from '../../hasher/file-hasher';
import {
  hashFile,
  nativeExperimentEnabled,
  startDaemonLogRotation,
} from '../../native-bindings';
import { fileSignature } from '../../utils/file-signature';
import {
  consumeMessagesFromSocket,
  describeMessage,
  messageFormat,
  parseMessage,
} from '../../utils/consume-messages-from-socket';
import '../../utils/perf-logging';
import { nxVersion } from '../../utils/versions';
import { workspaceRoot } from '../../utils/workspace-root';
import { getDaemonProcessIdSync, writeDaemonJsonProcessCache } from '../cache';
import { isNxVersionMismatch } from '../is-nx-version-mismatch';
import { getInstalledNxVersion } from '../../utils/installed-nx-version';
import { serverLogger } from '../logger';
import { DAEMON_OUTPUT_LOG_FILE } from '../tmp-dir';
import {
  assertNotForeignWorkspaceMessage,
  isDaemonMessage,
} from '../message-types/daemon-message';
import {
  isDaemonRequest,
  type DaemonMessage,
  type DaemonRequestOf,
  type DaemonRequestType,
} from '../message-types/messages';
import {
  getFullOsSocketPath,
  isWindows,
  killSocketOrPath,
  serializedReply,
  serializeWithFallback,
} from '../socket-utils';
import { registerFileChangeListener } from './file-watching/file-change-events';
import {
  hasRegisteredFileWatcherSockets,
  notifyFileWatcherSocketsOfError,
  registerFileWatcherSocket,
  removeRegisteredFileWatcherSocket,
} from './file-watching/file-watcher-sockets';
import {
  handleGetConfigureAiAgentsStatus,
  handleResetConfigureAiAgentsStatus,
} from './handle-configure-ai-agents';
import { handleContextFileData } from './handle-context-file-data';
import { handleFlushSyncGeneratorChangesToDisk } from './handle-flush-sync-generator-changes-to-disk';
import { handleForceShutdown } from './handle-force-shutdown';
import { handleClientEnv } from './handle-client-env';
import { recordClientFormat } from './client-socket-context';
import type { HandlerResult, RequestResult } from './handler-result';
import type { SerializationFormat } from '../is-binary-serializer-enabled';
import { handleGetFilesInDirectory } from './handle-get-files-in-directory';
import { handleExpandFilesInput } from './handle-expand-files-input';
import { handleGetRegisteredSyncGenerators } from './handle-get-registered-sync-generators';
import { handleGetPluginCapabilities } from './handle-get-plugin-capabilities';
import { handleSelectAffectedTasks } from './handle-select-affected-tasks';
import { handleGetSyncGeneratorChanges } from './handle-get-sync-generator-changes';
import {
  handleGlob,
  handleGlobPluginFiles,
  handleMultiGlob,
} from './handle-glob';
import { handleHashGlob, handleHashMultiGlob } from './handle-hash-glob';
import {
  handleHashTasks,
  handleHashTasksSettled,
  handleHashTasksUpfront,
} from './handle-hash-tasks';
import {
  handleGetNxConsoleStatus,
  handleSetNxConsolePreferenceAndInstall,
} from './handle-nx-console';
import { handleNxWorkspaceFiles } from './handle-nx-workspace-files';
import {
  handleOutputsHashesMatchBatch,
  handleRecordOutputsHashBatch,
} from './handle-outputs-tracking';
import { handleProcessInBackground } from './handle-process-in-background';
import { handleRequestProjectGraph } from './handle-request-project-graph';
import { handleRequestShutdown } from './handle-request-shutdown';
import {
  handleGetEstimatedTaskTimings,
  handleGetFlakyTasks,
  handleRecordTaskRuns,
} from './handle-task-history';
import {
  handleRunPostTasksExecution,
  handleRunPreTasksExecution,
  handleShouldRunPostTasksExecution,
} from './handle-tasks-execution-hooks';
import { handleUpdateWorkspaceContext } from './handle-update-workspace-context';
import {
  getWatchTerminalError,
  handleWatchEvents,
} from './handle-watch-events';
import {
  registerProjectGraphRecomputationListener,
  resetIfCacheDirectoryMoved,
  routeAppliedChanges,
  scheduleInitialProjectGraphComputation,
} from './project-graph-incremental-recomputation';
import {
  registerDaemonForRestartChecks,
  relativeServerProcess,
  stopDaemonIfReplaced,
} from './restart-checks';
import {
  hasRegisteredProjectGraphListenerSockets,
  registeredProjectGraphListenerSockets,
  removeRegisteredProjectGraphListenerSocket,
} from './project-graph-listener-sockets';
import {
  handleServerProcessTermination,
  handleServerProcessTerminationWithRestart,
  resetInactivityTimeout,
  respondToClient,
  respondWithError,
  respondWithErrorAndExit,
  SERVER_INACTIVITY_TIMEOUT_MS,
} from './shutdown-utils';
import {
  clearSyncGeneratorsCache,
  collectAndScheduleSyncGenerators,
} from './sync-generators';

import {
  isWatchingWorkspaceContext,
  setupWorkspaceContext,
  subscribeToWatchEvents,
  subscribeToWorkspaceChanges,
  type WorkspaceChangesListener,
} from '../../utils/workspace-context';
import { isCI } from '../../utils/is-ci';

let workspaceWatcherError: Error | undefined;

global.NX_DAEMON = true;
process.env.NX_DAEMON_PROCESS = 'true';

let numberOfOpenConnections = 0;
export const openSockets: Set<Socket> = new Set();

const server = createServer(async (socket) => {
  numberOfOpenConnections += 1;
  openSockets.add(socket);
  serverLogger.log(
    `Established a connection. Number of open connections: ${numberOfOpenConnections}`
  );
  resetInactivityTimeout(handleInactivityTimeout);

  socket.on(
    'data',
    consumeMessagesFromSocket(
      async (message) => {
        // A rejection here would otherwise be unhandled and take the daemon
        // down with it, failing every other client's request too.
        await handleMessage(socket, message).catch(async (e) => {
          await respondWithError(socket, 'Error handling message', e);
        });
      },
      (err) => {
        serverLogger.log(`Framing error: ${err.message}`);
        // The stream cannot resynchronize, so close it and let the client
        // observe the disconnect instead of waiting on a reply.
        respondWithError(socket, 'Malformed message', err).finally(() =>
          socket.destroy()
        );
      }
    )
  );

  socket.on('error', (e) => {
    serverLogger.log(`Socket error: ${e.message}`);
    removeRegisteredFileWatcherSocket(socket);
    removeRegisteredProjectGraphListenerSocket(socket);
  });

  socket.on('close', () => {
    numberOfOpenConnections -= 1;
    openSockets.delete(socket);
    serverLogger.log(
      `Closed a connection. Number of open connections: ${numberOfOpenConnections}`
    );

    removeRegisteredFileWatcherSocket(socket);
    removeRegisteredProjectGraphListenerSocket(socket);
  });
});
registerProcessTerminationListeners();

export async function handleMessage(socket: Socket, data: Buffer) {
  // Reply in the format the client used, errors included.
  const mode = messageFormat(data);
  recordClientFormat(socket, mode);

  if (workspaceWatcherError) {
    await respondWithErrorAndExit(
      socket,
      `File watcher error in the workspace '${workspaceRoot}'.`,
      workspaceWatcherError
    );
  }
  const watchTerminalError = getWatchTerminalError();
  if (watchTerminalError) {
    await respondWithErrorAndExit(
      socket,
      `File watcher error in the workspace '${workspaceRoot}'.`,
      watchTerminalError
    );
  }

  resetInactivityTimeout(handleInactivityTimeout);

  const unparsedPayload = data;

  serverLogger.log(`Received raw message of length ${unparsedPayload.length}`);

  const parsed = tryParsePayload(unparsedPayload);
  if (!parsed) {
    await respondWithErrorAndExit(
      socket,
      `Invalid payload from the client`,
      new Error(
        `Unsupported payload sent to daemon server: ${describeMessage(
          unparsedPayload,
          { maxBytes: 200 }
        )}`
      )
    );
    return;
  }
  const payload = parsed.payload;
  serverLogger.log(`Received ${mode} message of type ${payload.type}`);

  // A mismatch means the client reached the wrong daemon (e.g. a shared
  // NX_SOCKET_DIR). Respond, but stay alive for our own workspace.
  if (isDaemonMessage(payload)) {
    try {
      assertNotForeignWorkspaceMessage(payload, workspaceRoot);
    } catch (e) {
      await respondWithError(
        socket,
        `Workspace root mismatch`,
        coerceToError(e)
      );
      return;
    }
  }

  if (isDaemonMessage(payload) && payload.env) {
    await handleClientEnv(payload.env, socket);
  }
  resetIfCacheDirectoryMoved();

  if (isDaemonRequest(payload, 'PING')) {
    return handleRequest(
      socket,
      payload,
      async () => ({ response: true, description: 'ping' }),
      mode
    );
  } else if (isDaemonRequest(payload, 'REQUEST_PROJECT_GRAPH')) {
    return handleRequest(
      socket,
      payload,
      () => handleRequestProjectGraph(socket),
      mode
    );
  } else if (isDaemonRequest(payload, 'HASH_TASKS')) {
    return handleRequest(socket, payload, () => handleHashTasks(payload), mode);
  } else if (isDaemonRequest(payload, 'HASH_TASKS_SETTLED')) {
    return handleRequest(
      socket,
      payload,
      () => handleHashTasksSettled(payload),
      mode
    );
  } else if (isDaemonRequest(payload, 'HASH_TASKS_UPFRONT')) {
    return handleRequest(
      socket,
      payload,
      () => handleHashTasksUpfront(payload),
      mode
    );
  } else if (isDaemonRequest(payload, 'PROCESS_IN_BACKGROUND')) {
    // The client names the module to run, so its failure says nothing about
    // the daemon's health. Respond, but stay alive for other clients.
    return handleRequest(
      socket,
      payload,
      () => handleProcessInBackground(payload),
      mode,
      respondWithError
    );
  } else if (isDaemonRequest(payload, 'RECORD_OUTPUTS_HASH_BATCH')) {
    return handleRequest(
      socket,
      payload,
      () => handleRecordOutputsHashBatch(payload),
      mode
    );
  } else if (isDaemonRequest(payload, 'OUTPUTS_HASHES_MATCH_BATCH')) {
    return handleRequest(
      socket,
      payload,
      () => handleOutputsHashesMatchBatch(payload),
      mode
    );
  } else if (isDaemonRequest(payload, 'REQUEST_SHUTDOWN')) {
    return handleRequest(
      socket,
      payload,
      () => handleRequestShutdown(server, numberOfOpenConnections),
      mode
    );
  } else if (isDaemonRequest(payload, 'REGISTER_FILE_WATCHER')) {
    return handleRegisterFileWatcher(socket, payload, mode);
  } else if (isDaemonRequest(payload, 'REGISTER_PROJECT_GRAPH_LISTENER')) {
    registeredProjectGraphListenerSockets.push(socket);
    return;
  } else if (isDaemonRequest(payload, 'GLOB')) {
    return handleRequest(
      socket,
      payload,
      () => handleGlob(payload.globs, payload.exclude),
      mode
    );
  } else if (isDaemonRequest(payload, 'MULTI_GLOB')) {
    return handleRequest(
      socket,
      payload,
      () => handleMultiGlob(payload.globs, payload.exclude),
      mode
    );
  } else if (isDaemonRequest(payload, 'GLOB_PLUGIN_FILES')) {
    return handleRequest(
      socket,
      payload,
      () => handleGlobPluginFiles(payload.plugins),
      mode
    );
  } else if (isDaemonRequest(payload, 'GET_NX_WORKSPACE_FILES')) {
    return handleRequest(
      socket,
      payload,
      () => handleNxWorkspaceFiles(payload.projectRootMap),
      mode
    );
  } else if (isDaemonRequest(payload, 'GET_FILES_IN_DIRECTORY')) {
    return handleRequest(
      socket,
      payload,
      () => handleGetFilesInDirectory(payload.dir),
      mode
    );
  } else if (isDaemonRequest(payload, 'EXPAND_FILES_INPUT')) {
    return handleRequest(
      socket,
      payload,
      () => handleExpandFilesInput(payload.globs, payload.projectRoots),
      mode
    );
  } else if (isDaemonRequest(payload, 'GET_CONTEXT_FILE_DATA')) {
    return handleRequest(socket, payload, () => handleContextFileData(), mode);
  } else if (isDaemonRequest(payload, 'HASH_GLOB')) {
    return handleRequest(
      socket,
      payload,
      () => handleHashGlob(payload.globs, payload.exclude),
      mode
    );
  } else if (isDaemonRequest(payload, 'HASH_MULTI_GLOB')) {
    return handleRequest(
      socket,
      payload,
      () => handleHashMultiGlob(payload.globGroups),
      mode
    );
  } else if (isDaemonRequest(payload, 'GET_FLAKY_TASKS')) {
    return handleRequest(
      socket,
      payload,
      () => handleGetFlakyTasks(payload.hashes),
      mode
    );
  } else if (isDaemonRequest(payload, 'GET_ESTIMATED_TASK_TIMINGS')) {
    return handleRequest(
      socket,
      payload,
      () => handleGetEstimatedTaskTimings(payload.targets),
      mode
    );
  } else if (isDaemonRequest(payload, 'RECORD_TASK_RUNS')) {
    return handleRequest(
      socket,
      payload,
      () => handleRecordTaskRuns(payload.taskRuns),
      mode
    );
  } else if (isDaemonRequest(payload, 'FORCE_SHUTDOWN')) {
    return handleRequest(
      socket,
      payload,
      () => handleForceShutdown(server),
      mode
    );
  } else if (isDaemonRequest(payload, 'GET_SYNC_GENERATOR_CHANGES')) {
    return handleRequest(
      socket,
      payload,
      () => handleGetSyncGeneratorChanges(payload.generators),
      mode
    );
  } else if (isDaemonRequest(payload, 'CLEAR_CACHED_SYNC_GENERATOR_CHANGES')) {
    return handleRequest(
      socket,
      payload,
      () => handleFlushSyncGeneratorChangesToDisk(payload.generators),
      mode
    );
  } else if (isDaemonRequest(payload, 'GET_REGISTERED_SYNC_GENERATORS')) {
    return handleRequest(
      socket,
      payload,
      () => handleGetRegisteredSyncGenerators(),
      mode
    );
  } else if (isDaemonRequest(payload, 'GET_PLUGIN_CAPABILITIES')) {
    return handleRequest(
      socket,
      payload,
      () => handleGetPluginCapabilities(),
      mode
    );
  } else if (isDaemonRequest(payload, 'SELECT_AFFECTED_TASKS')) {
    return handleRequest(
      socket,
      payload,
      () => handleSelectAffectedTasks(payload.request, socket),
      mode
    );
  } else if (isDaemonRequest(payload, 'UPDATE_WORKSPACE_CONTEXT')) {
    return handleRequest(
      socket,
      payload,
      () =>
        handleUpdateWorkspaceContext(
          payload.createdFiles,
          payload.updatedFiles,
          payload.deletedFiles
        ),
      mode
    );
  } else if (isDaemonRequest(payload, 'PRE_TASKS_EXECUTION')) {
    return handleRequest(
      socket,
      payload,
      () => handleRunPreTasksExecution(payload.context),
      mode
    );
  } else if (isDaemonRequest(payload, 'POST_TASKS_EXECUTION')) {
    return handleRequest(
      socket,
      payload,
      () => handleRunPostTasksExecution(payload.context),
      mode
    );
  } else if (isDaemonRequest(payload, 'SHOULD_RUN_POST_TASKS_EXECUTION')) {
    return handleRequest(
      socket,
      payload,
      () => handleShouldRunPostTasksExecution(),
      mode
    );
  } else if (isDaemonRequest(payload, 'GET_NX_CONSOLE_STATUS')) {
    return handleRequest(
      socket,
      payload,
      () => handleGetNxConsoleStatus(),
      mode
    );
  } else if (
    isDaemonRequest(payload, 'SET_NX_CONSOLE_PREFERENCE_AND_INSTALL')
  ) {
    return handleRequest(
      socket,
      payload,
      () => handleSetNxConsolePreferenceAndInstall(payload.preference),
      mode
    );
  } else if (isDaemonRequest(payload, 'GET_CONFIGURE_AI_AGENTS_STATUS')) {
    return handleRequest(
      socket,
      payload,
      () => handleGetConfigureAiAgentsStatus(),
      mode
    );
  } else if (isDaemonRequest(payload, 'RESET_CONFIGURE_AI_AGENTS_STATUS')) {
    return handleRequest(
      socket,
      payload,
      () => handleResetConfigureAiAgentsStatus(),
      mode
    );
  } else {
    // Every request type has a guard; only a malformed message lands here.
    payload satisfies never;
    return respondWithErrorAndExit(
      socket,
      `Invalid payload from the client`,
      new Error(
        `Unsupported payload sent to daemon server: ${describeMessage(
          unparsedPayload,
          { maxBytes: 200 }
        )}`
      )
    );
  }
}

/**
 * `handleResult` for a request: the handler must produce its response type.
 * The type comes from the request itself, so the label cannot drift from it.
 */
function handleRequest<K extends DaemonRequestType>(
  socket: Socket,
  request: { type: K },
  hrFn: () => Promise<RequestResult<NoInfer<K>>>,
  mode: SerializationFormat,
  respondToError = respondWithErrorAndExit
) {
  return handleResult(socket, request.type, hrFn, mode, respondToError);
}

async function handleRegisterFileWatcher(
  socket: Socket,
  payload: DaemonRequestOf<'REGISTER_FILE_WATCHER'>,
  mode: SerializationFormat
) {
  const { registrationId } = payload;
  // Registration throws on an invalid include/exclude glob. That is the
  // client's mistake, so report it to that client and keep the daemon alive
  // for every other watcher.
  try {
    registerFileWatcherSocket({ socket, config: payload.config });
    // A client must not announce readiness until this socket is subscribed.
    // Older clients do not request an acknowledgement and expect only changes.
    if (registrationId) {
      await handleRequest(
        socket,
        payload,
        async () => ({
          description: 'File watcher registered',
          response: {
            type: 'FILE_WATCHER_REGISTERED' as const,
            registrationId,
          },
        }),
        mode
      );
    }
  } catch (error) {
    const normalizedError =
      error instanceof Error ? error : new Error(String(error));
    if (registrationId) {
      serverLogger.requestLog(
        `Rejecting file watcher registration.`,
        normalizedError.message
      );
      await handleRequest(
        socket,
        payload,
        async () => ({
          description: 'File watcher registration failed',
          response: {
            type: 'FILE_WATCHER_REGISTRATION_FAILED' as const,
            registrationId,
            message: normalizedError.message,
          },
        }),
        mode
      );
    } else {
      await respondWithError(
        socket,
        '[REGISTER_FILE_WATCHER]',
        normalizedError
      );
    }
  }
}

export async function handleResult(
  socket: Socket,
  type: string,
  hrFn: () => Promise<HandlerResult>,
  mode: SerializationFormat,
  respondToError = respondWithErrorAndExit
) {
  let hr: HandlerResult;
  const startMark = new Date();
  try {
    hr = await hrFn();
  } catch (error) {
    hr = { description: `[${type}]`, error };
  }
  const doneHandlingMark = new Date();
  if (hr.error) {
    await respondToError(socket, hr.description, hr.error);
  } else {
    serverLogger.log(
      `Serializing response for ${type} message in ${mode} mode`
    );
    const response = Buffer.isBuffer(hr.response)
      ? hr.response
      : typeof hr.response === 'string'
        ? serializedReply(hr.response, mode)
        : serializeWithFallback(hr.response, mode);
    serverLogger.log(`Responding to ${type} message`);
    await respondToClient(socket, response, hr.description);
  }
  const endMark = new Date();
  serverLogger.log(
    `Handled ${mode} message ${type}. Handling time: ${
      doneHandlingMark.getTime() - startMark.getTime()
    }. Response time: ${endMark.getTime() - doneHandlingMark.getTime()}.`
  );
}

function handleInactivityTimeout() {
  if (
    hasRegisteredFileWatcherSockets() ||
    hasRegisteredProjectGraphListenerSockets()
  ) {
    serverLogger.log(
      `There are open file watchers or project graph listeners. Resetting inactivity timer.`
    );
    resetInactivityTimeout(handleInactivityTimeout);
  } else {
    handleServerProcessTermination({
      server,
      reason: `${SERVER_INACTIVITY_TIMEOUT_MS}ms of inactivity`,
      sockets: openSockets,
    });
  }
}

function registerProcessTerminationListeners() {
  process
    .on('SIGINT', () =>
      handleServerProcessTermination({
        server,
        reason: 'received process SIGINT',
        sockets: openSockets,
      })
    )
    .on('SIGTERM', () =>
      handleServerProcessTermination({
        server,
        reason: 'received process SIGTERM',
        sockets: openSockets,
      })
    )
    .on('SIGHUP', () =>
      handleServerProcessTermination({
        server,
        reason: 'received process SIGHUP',
        sockets: openSockets,
      })
    );
}

let existingLockHash: string | undefined;

function daemonIsOutdated(): string | null {
  if (isNxVersionMismatch()) {
    return 'NX_VERSION_CHANGED';
  } else if (lockFileHashChanged()) {
    return 'LOCK_FILES_CHANGED';
  }
  return null;
}

const lockFiles = [
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'bun.lock',
].map((file) => join(workspaceRoot, file));

let existingLockSignature: string | undefined;

function lockFileHashChanged(): boolean {
  // This runs every 20ms, so the lock files are hashed again only when the
  // stat data of one of them changes.
  const signature = lockFiles.map(fileSignature).join('|');
  if (signature === existingLockSignature) {
    return false;
  }
  existingLockSignature = signature;

  const existingFiles = lockFiles.filter((file) => existsSync(file));
  const lockHashes = existingFiles.map((file) => hashFile(file));
  const newHash = hashArray(lockHashes);

  if (existingLockHash && newHash != existingLockHash) {
    serverLogger.log(
      `[Server] lock file hash changed! old=${existingLockHash}, new=${newHash}`
    );
    existingLockHash = newHash;
    return true;
  } else {
    existingLockHash = newHash;
    return false;
  }
}

/**
 * When applicable files in the workspaces are changed (created, updated, deleted),
 * we need to recompute the cached serialized project graph so that it is readily
 * available for the next client request to the server.
 */
export const handleWorkspaceChanges: WorkspaceChangesListener = (
  err,
  batch
) => {
  if (workspaceWatcherError) {
    serverLogger.watcherLog(
      'Skipping handleWorkspaceChanges because of a previously recorded watcher error.'
    );
    return;
  }

  try {
    resetInactivityTimeout(handleInactivityTimeout);

    if (err) {
      let error = typeof err === 'string' ? new Error(err) : err;
      serverLogger.watcherLog(
        'Unexpected workspace watcher error',
        error.message
      );
      console.error(error);
      workspaceWatcherError = error;
      notifyFileWatcherSocketsOfError(error);
      return;
    }

    if (!batch) {
      throw new Error('The workspace watcher reported no changes');
    }
    routeAppliedChanges(batch);
  } catch (e) {
    const err = coerceToError(e);
    serverLogger.watcherLog(`Unexpected workspace error`, err.message);
    console.error(err);
    workspaceWatcherError = err;
    notifyFileWatcherSocketsOfError(err);
  }
};

function tryParsePayload(data: Buffer) {
  try {
    return { payload: parseMessage<DaemonMessage>(data) };
  } catch {
    return undefined;
  }
}

export async function startServer(): Promise<Server> {
  startDaemonLogRotation(DAEMON_OUTPUT_LOG_FILE);

  // The workspace context owns the daemon's one watch and starts it before
  // it scans, so a file written during boot is visible to one or the other.
  if (!isWatchingWorkspaceContext()) {
    registerDaemonForRestartChecks(server, openSockets);
    setupWorkspaceContext(workspaceRoot, {
      watch: true,
      alwaysWatch: [relativeServerProcess],
    });
    subscribeToWorkspaceChanges(workspaceRoot, handleWorkspaceChanges);
    serverLogger.watcherLog(
      `Subscribed to changes within: ${workspaceRoot} (native)`
    );
  }

  // Initialize analytics for daemon process
  await startAnalytics();

  const socketPath = getFullOsSocketPath();

  // Log daemon startup information for debugging
  serverLogger.log(`New daemon starting from: ${__filename}`);
  serverLogger.log(`New daemon __dirname: ${__dirname}`);
  serverLogger.log(`New daemon nxVersion: ${nxVersion}`);
  serverLogger.log(
    `New daemon getInstalledNxVersion(): ${getInstalledNxVersion()}`
  );

  // Persist metadata about the background process so that it can be cleaned up later if needed
  await writeDaemonJsonProcessCache({
    processId: process.pid,
    socketPath,
    nxVersion,
    nativeExperiment: nativeExperimentEnabled(),
  });

  // See notes in socket-command-line-utils.ts on OS differences regarding clean up of existings connections.
  if (!isWindows) {
    killSocketOrPath();
  }

  serverLogger.log(`[Server] Starting outdated check interval (20ms)`);

  setInterval(() => {
    if (getDaemonProcessIdSync() !== process.pid) {
      return handleServerProcessTermination({
        server,
        reason: 'this process is no longer the current daemon (native)',
        sockets: openSockets,
      });
    }

    const outdated = daemonIsOutdated();
    if (outdated) {
      serverLogger.log(`[Server] Daemon outdated: ${outdated}`);
      if (outdated === 'LOCK_FILES_CHANGED') {
        // Lock file changes - restart daemon, clients will reconnect
        serverLogger.log('[Server] Restarting daemon...');
        handleServerProcessTerminationWithRestart({
          server,
          reason: outdated,
          sockets: openSockets,
        });
      } else {
        // Version changes or other reasons - just shut down, don't restart
        serverLogger.log('[Server] Shutting down daemon (no restart)...');
        handleServerProcessTermination({
          server,
          reason: outdated,
          sockets: openSockets,
        });
      }
    }
  }, 20).unref();

  return new Promise(async (resolve, reject) => {
    // `listen` reports a failed bind asynchronously on the server, which the
    // try below cannot catch — without this an EACCES became an uncaught
    // exception whose only trace was the daemon log the client never reads.
    // The exit code is what carries the errno to the client, which otherwise
    // sees only a missing socket and cannot tell a refusal from a cold start.
    server.on('error', (error: NodeJS.ErrnoException) => {
      serverLogger.log(`Failed to listen on: ${socketPath} (${error.message})`);
      process.exit(isPermissionDenied(error) ? SOCKET_REFUSED_EXIT_CODE : 1);
    });

    try {
      server.listen(socketPath, async () => {
        try {
          serverLogger.log(`Started listening on: ${socketPath}`);

          // Linux gates connect() on write permission to the socket file; macOS/BSD gate
          // on the directory, which is already 0700. Done after listen because
          // net.Server.listen takes no mode and umask is process-global.
          if (!isWindows) {
            try {
              chmodSync(socketPath, 0o600);
            } catch {
              // Best effort; the 0700 socket directory is the primary control.
            }
          }

          // this triggers the storage of the lock file hash
          daemonIsOutdated();

          // Every event the watch delivers, gitignored outputs and dotenv
          // files included.
          subscribeToWatchEvents(workspaceRoot, (err, events) => {
            if (!err && events && stopDaemonIfReplaced(events)) {
              return;
            }
            if (err || events?.length) {
              handleWatchEvents(err, events);
            }
          });

          // listen for project graph recomputation events to collect and schedule sync generators
          registerProjectGraphRecomputationListener(
            collectAndScheduleSyncGenerators
          );
          // register file change listener to invalidate sync generator cache
          registerFileChangeListener(clearSyncGeneratorsCache);
          scheduleInitialProjectGraphComputation();

          // Prime the Nx Console and AI agents caches in the background. Both
          // pull nx@latest, and the CLI never shows their results in CI.
          if (!isCI()) {
            handleGetNxConsoleStatus().catch(() => {
              // Ignore errors, this is a background operation
            });
            handleGetConfigureAiAgentsStatus().catch(() => {
              // Ignore errors, this is a background operation
            });
          }

          return resolve(server);
        } catch (err) {
          await handleWorkspaceChanges(coerceToError(err), null);
        }
      });
    } catch (err) {
      reject(err);
    }
  });
}
