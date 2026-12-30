import { connect, type Socket } from 'net';
import { workspaceRoot } from '../../../utils/workspace-root';
import {
  consumeMessagesFromSocket,
  writeMessage,
} from '../../../utils/consume-messages-from-socket';
import {
  applyWorkspaceChanges,
  setupWorkspaceContext,
} from '../../../utils/workspace-context';
import { isCI } from '../../../utils/is-ci';
import { serverLogger } from '../../logger';
import { handleClientEnv, onForwardEnvToDaemon } from '../handle-client-env';
import { handleWatchEvents } from '../handle-watch-events';
import { handleGetNxConsoleStatus } from '../handle-nx-console';
import { handleGetConfigureAiAgentsStatus } from '../handle-configure-ai-agents';
import { pluginWorkerEnv } from '../../../project-graph/plugins/isolation/isolated-plugin';
import {
  graphFromDaemon,
  onInvalidateDaemonGraph,
  receiveDaemonGraph,
  registerProjectGraphRecomputationListener,
  scheduleInitialProjectGraphComputation,
} from '../project-graph-incremental-recomputation';
import { registerFileChangeListener } from '../file-watching/file-change-events';
import {
  clearSyncGeneratorsCache,
  collectAndScheduleSyncGenerators,
} from '../sync-generators';
import { removeRegisteredFileWatcherSocket } from '../file-watching/file-watcher-sockets';
import { removeRegisteredProjectGraphListenerSocket } from '../project-graph-listener-sockets';
import { handleMessage, handleWorkspaceChanges } from '../server';
import { respondWithError } from '../shutdown-utils';
import { cleanupLatestNx } from '../latest-nx';
import { cleanupPlugins } from '../../../project-graph/plugins/get-plugins';
import { disposeNativeProjectGraphEngine } from '../../../project-graph/native-project-graph-engine';
import { flushAnalytics } from '../../../analytics';
import { ClientConnection } from './client-connection';
import { hostMethods } from './host-methods';
import {
  decodeControl,
  decodeHostFrame,
  encodeControl,
  encodeHostFrame,
  HostFrameKind,
  type DaemonToHost,
  type HostToDaemon,
} from './protocol';

/**
 * Serves the requests only JS can answer for the Rust daemon: the project
 * graph and its listeners, sync generators, task execution hooks and
 * `processInBackground`. The daemon owns the client sockets and the watcher;
 * it forwards client messages and workspace changes here and relays replies.
 */
export class JsHost {
  private readonly connections = new Map<number, ClientConnection>();
  /** Each client's env apply still running, which its messages wait for. */
  private readonly envApplies = new Map<number, Promise<void>>();

  constructor(private readonly channel: Socket) {}

  start() {
    setupWorkspaceContext(workspaceRoot);

    registerProjectGraphRecomputationListener(collectAndScheduleSyncGenerators);
    registerFileChangeListener(clearSyncGeneratorsCache);
    // A daemon that builds the graph sends each revision instead, and
    // rebuilds it when a change it cannot see, such as the env, calls for it.
    if (graphFromDaemon()) {
      onInvalidateDaemonGraph(() =>
        this.send(encodeControl(0, { type: 'INVALIDATE_GRAPH' }))
      );
      // Sent before any invalidation it causes, which the daemon keeps.
      onForwardEnvToDaemon((env) =>
        this.send(
          encodeControl(0, {
            type: 'SET_WORKER_ENV',
            env,
            spawnEnv: pluginWorkerEnv(),
          })
        )
      );
    } else {
      scheduleInitialProjectGraphComputation();
    }

    if (!isCI()) {
      handleGetNxConsoleStatus().catch(() => {});
      handleGetConfigureAiAgentsStatus().catch(() => {});
    }

    this.channel.on(
      'data',
      consumeMessagesFromSocket(
        (payload) => this.handleFrame(payload),
        (error) => {
          serverLogger.log(`[JS Host] Framing error: ${error.message}`);
          this.channel.destroy();
        }
      )
    );
    this.send(encodeControl(0, { type: 'HOST_READY' }));
  }

  private handleFrame(payload: Buffer) {
    const frame = decodeHostFrame(payload);
    switch (frame.kind) {
      case HostFrameKind.ClientData: {
        const connection = this.connection(frame.connection);
        const dispatch = () => this.dispatch(connection, frame.body);
        const applying = this.envApplies.get(frame.connection);
        if (applying) {
          applying.then(dispatch, dispatch);
        } else {
          dispatch();
        }
        return;
      }
      case HostFrameKind.ClientEnd: {
        const connection = this.connections.get(frame.connection);
        this.connections.delete(frame.connection);
        connection?.destroy();
        return;
      }
      case HostFrameKind.Control:
        return this.handleControl(
          frame.connection,
          decodeControl<DaemonToHost>(frame.body)
        );
    }
  }

  private handleControl(connectionId: number, message: DaemonToHost) {
    switch (message.type) {
      case 'CLIENT_ENV': {
        // A client's next message must not run before its env is applied.
        const applying = handleClientEnv(
          message.env,
          this.connection(connectionId) as unknown as Socket
        );
        this.envApplies.set(connectionId, applying);
        const settled = () => {
          if (this.envApplies.get(connectionId) === applying) {
            this.envApplies.delete(connectionId);
          }
        };
        applying.then(settled, settled);
        return;
      }
      case 'WORKSPACE_CHANGES':
        applyWorkspaceChanges(workspaceRoot, message.batch);
        return handleWorkspaceChanges(null, message.batch);
      case 'WATCH_EVENTS':
        return handleWatchEvents(null, message.events);
      case 'WATCHER_ERROR':
        return handleWorkspaceChanges(new Error(message.message), null);
      case 'SHUTDOWN':
        return exitHost(message.reason);
      case 'CALL':
        return this.answer(message.id, message.method, message.args);
      case 'GRAPH_REVISION':
        return receiveDaemonGraph(message);
    }
  }

  private async answer(id: number, method: string, args: unknown) {
    let reply: HostToDaemon;
    try {
      if (method === 'CLIENT_ENV_APPLIED') {
        // What the env changes was sent to the daemon before this answer.
        await this.envApplies.get(args as number)?.catch(() => {});
        return this.send(encodeControl(0, { type: 'REPLY', id, value: null }));
      }
      const handler = hostMethods[method];
      if (!handler) {
        throw new Error(`The JS host has no method ${method}`);
      }
      reply = { type: 'REPLY', id, value: await handler(args) };
    } catch (e) {
      reply = {
        type: 'REPLY',
        id,
        error: e instanceof Error ? e.message : String(e),
      };
    }
    this.send(encodeControl(0, reply));
  }

  private dispatch(connection: ClientConnection, body: Buffer) {
    const socket = connection as unknown as Socket;
    // A rejection here would otherwise be unhandled and take the host down,
    // and with it every client that reached it.
    handleMessage(socket, body).catch((e) =>
      respondWithError(socket, 'Error handling message', e)
    );
  }

  private connection(id: number): ClientConnection {
    let connection = this.connections.get(id);
    if (!connection) {
      connection = new ClientConnection(
        id,
        (data, callback) =>
          this.send(
            encodeHostFrame(HostFrameKind.ClientData, id, data),
            callback
          ),
        () => {
          if (this.connections.delete(id)) {
            this.send(
              encodeHostFrame(HostFrameKind.ClientEnd, id, Buffer.alloc(0))
            );
          }
        }
      );
      connection.on('close', () => {
        removeRegisteredFileWatcherSocket(connection as unknown as Socket);
        removeRegisteredProjectGraphListenerSocket(
          connection as unknown as Socket
        );
      });
      this.connections.set(id, connection);
    }
    return connection;
  }

  private send(frame: Buffer, callback?: (error?: Error | null) => void) {
    writeMessage(this.channel, frame, callback);
  }
}

let exiting: Promise<void> | undefined;

/**
 * Cleans up what the host started, as the TS daemon does on shutdown, then
 * exits. The daemon owns the process file, so it stays.
 */
export function exitHost(reason: string): Promise<void> {
  exiting ??= (async () => {
    try {
      serverLogger.log(`[JS Host] Stopping: ${reason}`);
      cleanupPlugins();
      disposeNativeProjectGraphEngine();
      // `process.exit` drops pending work, so this must be awaited.
      await cleanupLatestNx();
      flushAnalytics();
    } finally {
      process.exit(0);
    }
  })();
  return exiting;
}

export function startJsHost(channelPath: string): Promise<JsHost> {
  return new Promise((resolve, reject) => {
    const channel = connect(channelPath);
    channel.once('error', reject);
    channel.once('connect', () => {
      channel.off('error', reject);
      // The host lives only as long as the daemon that started it.
      channel.on('close', () => exitHost('the daemon closed the channel'));
      channel.on('error', (error) => {
        serverLogger.log(`[JS Host] Channel error: ${error.message}`);
      });
      const host = new JsHost(channel);
      host.start();
      resolve(host);
    });
  });
}
