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
import { handleClientEnv } from '../handle-client-env';
import { handleWatchEvents } from '../handle-watch-events';
import { handleGetNxConsoleStatus } from '../handle-nx-console';
import { handleGetConfigureAiAgentsStatus } from '../handle-configure-ai-agents';
import {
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
import { ClientConnection } from './client-connection';
import {
  decodeControl,
  decodeHostFrame,
  encodeControl,
  encodeHostFrame,
  HostFrameKind,
  type DaemonToHost,
} from './protocol';

/**
 * Serves the requests only JS can answer for the Rust daemon: the project
 * graph and its listeners, sync generators, task execution hooks and
 * `processInBackground`. The daemon owns the client sockets and the watcher;
 * it forwards client messages and workspace changes here and relays replies.
 */
export class JsHost {
  private readonly connections = new Map<number, ClientConnection>();

  constructor(private readonly channel: Socket) {}

  start() {
    setupWorkspaceContext(workspaceRoot);

    registerProjectGraphRecomputationListener(collectAndScheduleSyncGenerators);
    registerFileChangeListener(clearSyncGeneratorsCache);
    scheduleInitialProjectGraphComputation();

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
        handleMessage(connection as unknown as Socket, frame.body);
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
      case 'CLIENT_ENV':
        return handleClientEnv(
          message.env,
          this.connection(connectionId) as unknown as Socket
        );
      case 'WORKSPACE_CHANGES':
        applyWorkspaceChanges(workspaceRoot, message.batch);
        return handleWorkspaceChanges(null, message.batch);
      case 'WATCH_EVENTS':
        return handleWatchEvents(null, message.events);
      case 'WATCHER_ERROR':
        return handleWorkspaceChanges(new Error(message.message), null);
      case 'SHUTDOWN':
        serverLogger.log(`[JS Host] Stopping: ${message.reason}`);
        process.exit(0);
    }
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

export function startJsHost(channelPath: string): Promise<JsHost> {
  return new Promise((resolve, reject) => {
    const channel = connect(channelPath);
    channel.once('error', reject);
    channel.once('connect', () => {
      channel.off('error', reject);
      // The host lives only as long as the daemon that started it.
      channel.on('close', () => process.exit(0));
      channel.on('error', (error) => {
        serverLogger.log(`[JS Host] Channel error: ${error.message}`);
      });
      const host = new JsHost(channel);
      host.start();
      resolve(host);
    });
  });
}
