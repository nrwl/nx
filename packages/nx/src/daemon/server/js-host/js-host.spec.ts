import type { Socket } from 'net';
import { Duplex } from 'stream';
import {
  consumeMessagesFromSocket,
  frameHeader,
} from '../../../utils/consume-messages-from-socket';
import { applyWorkspaceChanges } from '../../../utils/workspace-context';
import { handleClientEnv, onForwardEnvToDaemon } from '../handle-client-env';
import { handleWatchEvents } from '../handle-watch-events';
import { removeRegisteredProjectGraphListenerSocket } from '../project-graph-listener-sockets';
import {
  graphFromDaemon,
  onInvalidateDaemonGraph,
  receiveDaemonGraph,
  scheduleInitialProjectGraphComputation,
} from '../project-graph-incremental-recomputation';
import { handleMessage, handleWorkspaceChanges } from '../server';
import { respondWithError } from '../shutdown-utils';
import { cleanupLatestNx } from '../latest-nx';
import { cleanupPlugins } from '../../../project-graph/plugins/get-plugins';
import { flushAnalytics } from '../../../analytics';
import { JsHost } from './js-host';
import {
  decodeControl,
  decodeHostFrame,
  encodeControl,
  encodeHostFrame,
  HostFrameKind,
  type HostFrame,
} from './protocol';

vi.mock('../server', () => ({
  handleMessage: vi.fn(async () => {}),
  handleWorkspaceChanges: vi.fn(),
}));
vi.mock('../shutdown-utils', () => ({ respondWithError: vi.fn() }));
vi.mock('../latest-nx', () => ({ cleanupLatestNx: vi.fn(async () => {}) }));
vi.mock('../../../project-graph/plugins/get-plugins', () => ({
  cleanupPlugins: vi.fn(),
}));
vi.mock('../../../project-graph/native-project-graph-engine', () => ({
  disposeNativeProjectGraphEngine: vi.fn(),
}));
vi.mock('../../../analytics', () => ({ flushAnalytics: vi.fn() }));
vi.mock('./host-methods', () => ({
  hostMethods: {
    ECHO: vi.fn(async (args) => ({ echoed: args })),
    FAILS: vi.fn(async () => {
      throw new Error('could not read nx.json');
    }),
  },
}));
vi.mock('../../../utils/workspace-context', () => ({
  setupWorkspaceContext: vi.fn(),
  applyWorkspaceChanges: vi.fn(),
}));
vi.mock('../handle-client-env', () => ({
  handleClientEnv: vi.fn(async () => {}),
  onForwardEnvToDaemon: vi.fn(),
}));
vi.mock('../../../project-graph/plugins/isolation/isolated-plugin', () => ({
  pluginWorkerEnv: vi.fn(() => ({ SPAWN: '1' })),
}));
vi.mock('../handle-watch-events', () => ({ handleWatchEvents: vi.fn() }));
vi.mock('../handle-nx-console', () => ({
  handleGetNxConsoleStatus: vi.fn(async () => {}),
}));
vi.mock('../handle-configure-ai-agents', () => ({
  handleGetConfigureAiAgentsStatus: vi.fn(async () => {}),
}));
vi.mock('../project-graph-incremental-recomputation', () => ({
  graphFromDaemon: vi.fn(() => false),
  onInvalidateDaemonGraph: vi.fn(),
  receiveDaemonGraph: vi.fn(),
  registerProjectGraphRecomputationListener: vi.fn(),
  scheduleInitialProjectGraphComputation: vi.fn(),
}));
vi.mock('../file-watching/file-change-events', () => ({
  registerFileChangeListener: vi.fn(),
}));
vi.mock('../sync-generators', () => ({
  clearSyncGeneratorsCache: vi.fn(),
  collectAndScheduleSyncGenerators: vi.fn(),
}));
vi.mock('../file-watching/file-watcher-sockets', () => ({
  removeRegisteredFileWatcherSocket: vi.fn(),
}));
vi.mock('../project-graph-listener-sockets', () => ({
  removeRegisteredProjectGraphListenerSocket: vi.fn(),
}));
vi.mock('../../logger', () => ({ serverLogger: { log: vi.fn() } }));

/** The daemon's end of the host channel. */
class FakeChannel extends Duplex {
  readonly sent: HostFrame[] = [];
  private readonly parse = consumeMessagesFromSocket((payload) =>
    this.sent.push(decodeHostFrame(Buffer.from(payload)))
  );

  override _read() {}

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ) {
    this.parse(chunk);
    callback();
  }

  deliver(frame: Buffer) {
    this.emit('data', Buffer.concat([frameHeader(frame.length), frame]));
  }
}

function startHost() {
  const channel = new FakeChannel();
  new JsHost(channel as unknown as Socket).start();
  return channel;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('JsHost', () => {
  beforeEach(() => vi.clearAllMocks());

  it('tells the daemon it is ready once started', () => {
    const channel = startHost();

    expect(channel.sent).toHaveLength(1);
    expect(channel.sent[0].kind).toBe(HostFrameKind.Control);
    expect(decodeControl(channel.sent[0].body)).toEqual({ type: 'HOST_READY' });
  });

  it("hands a client's message to the server and relays the reply", async () => {
    const channel = startHost();
    vi.mocked(handleMessage).mockImplementationOnce(async (socket, body) => {
      socket.write(Buffer.from(`reply to ${body}`));
    });

    channel.deliver(
      encodeHostFrame(HostFrameKind.ClientData, 7, Buffer.from('PING'))
    );
    await settle();

    expect(handleMessage).toHaveBeenCalledWith(
      expect.anything(),
      Buffer.from('PING')
    );
    const reply = channel.sent[1];
    expect(reply.kind).toBe(HostFrameKind.ClientData);
    expect(reply.connection).toBe(7);
    expect(reply.body.toString()).toBe('reply to PING');
  });

  it('keeps one connection per client id', () => {
    const channel = startHost();

    channel.deliver(
      encodeHostFrame(HostFrameKind.ClientData, 3, Buffer.from('a'))
    );
    channel.deliver(
      encodeHostFrame(HostFrameKind.ClientData, 3, Buffer.from('b'))
    );
    channel.deliver(
      encodeHostFrame(HostFrameKind.ClientData, 4, Buffer.from('c'))
    );

    const sockets = vi.mocked(handleMessage).mock.calls.map(([s]) => s);
    expect(sockets[0]).toBe(sockets[1]);
    expect(sockets[2]).not.toBe(sockets[0]);
  });

  it('drops a client the daemon saw disconnect, without echoing the end', async () => {
    const channel = startHost();
    channel.deliver(
      encodeHostFrame(HostFrameKind.ClientData, 5, Buffer.from('x'))
    );
    const socket = vi.mocked(handleMessage).mock.calls[0][0];

    channel.deliver(
      encodeHostFrame(HostFrameKind.ClientEnd, 5, Buffer.alloc(0))
    );
    await settle();

    expect(socket.destroyed).toBe(true);
    expect(removeRegisteredProjectGraphListenerSocket).toHaveBeenCalledWith(
      socket
    );
    expect(channel.sent.map((f) => f.kind)).toEqual([HostFrameKind.Control]);
  });

  it('asks the daemon to close a client the server ends', async () => {
    const channel = startHost();
    channel.deliver(
      encodeHostFrame(HostFrameKind.ClientData, 9, Buffer.from('x'))
    );
    const socket = vi.mocked(handleMessage).mock.calls[0][0];

    socket.destroy();
    await settle();

    const end = channel.sent[1];
    expect(end.kind).toBe(HostFrameKind.ClientEnd);
    expect(end.connection).toBe(9);
  });

  it("applies a client's environment to that client's connection", () => {
    const channel = startHost();
    channel.deliver(
      encodeHostFrame(HostFrameKind.ClientData, 2, Buffer.from('x'))
    );
    const socket = vi.mocked(handleMessage).mock.calls[0][0];

    channel.deliver(encodeControl(2, { type: 'CLIENT_ENV', env: { A: '1' } }));

    expect(handleClientEnv).toHaveBeenCalledWith({ A: '1' }, socket);
  });

  it("runs a client's message only once its env is applied", async () => {
    const channel = startHost();
    let applied!: () => void;
    vi.mocked(handleClientEnv).mockImplementationOnce(
      () => new Promise<void>((resolve) => (applied = resolve))
    );

    channel.deliver(encodeControl(6, { type: 'CLIENT_ENV', env: { A: '1' } }));
    channel.deliver(
      encodeHostFrame(HostFrameKind.ClientData, 6, Buffer.from('graph'))
    );
    await settle();
    expect(handleMessage).not.toHaveBeenCalled();

    applied();
    await settle();
    expect(handleMessage).toHaveBeenCalledWith(
      expect.anything(),
      Buffer.from('graph')
    );
  });

  it('answers with an error when handling a message rejects', async () => {
    const channel = startHost();
    const failure = new Error('handler failed');
    vi.mocked(handleMessage).mockRejectedValueOnce(failure);

    channel.deliver(
      encodeHostFrame(HostFrameKind.ClientData, 8, Buffer.from('x'))
    );
    await settle();

    expect(respondWithError).toHaveBeenCalledWith(
      expect.anything(),
      'Error handling message',
      failure
    );
  });

  it('applies forwarded workspace changes before the server hears them', () => {
    const channel = startHost();
    const batch = { updated: [{ file: 'a.ts', hash: '1' }], deleted: [] };
    const order: string[] = [];
    vi.mocked(applyWorkspaceChanges).mockImplementation(() => {
      order.push('apply');
    });
    vi.mocked(handleWorkspaceChanges).mockImplementation(async () => {
      order.push('handle');
    });

    channel.deliver(
      encodeControl(0, { type: 'WORKSPACE_CHANGES', batch: batch as any })
    );

    expect(applyWorkspaceChanges).toHaveBeenCalledWith(
      expect.any(String),
      batch
    );
    expect(handleWorkspaceChanges).toHaveBeenCalledWith(null, batch);
    expect(order).toEqual(['apply', 'handle']);
  });

  it('cleans up what it started before it exits on SHUTDOWN', async () => {
    const order: string[] = [];
    const exit = vi
      .spyOn(process, 'exit')
      .mockImplementation((() => order.push('exit')) as any);
    let removed!: () => void;
    vi.mocked(cleanupLatestNx).mockImplementationOnce(
      () =>
        new Promise<void>(
          (resolve) => (removed = () => (order.push('latest-nx'), resolve()))
        )
    );
    const channel = startHost();

    channel.deliver(encodeControl(0, { type: 'SHUTDOWN', reason: 'stop' }));
    await settle();
    expect(order).toEqual([]);

    removed();
    await settle();
    expect(cleanupPlugins).toHaveBeenCalled();
    expect(flushAnalytics).toHaveBeenCalled();
    expect(order).toEqual(['latest-nx', 'exit']);
    exit.mockRestore();
  });

  it("answers the daemon's calls with what the method returned", async () => {
    const channel = startHost();

    channel.deliver(
      encodeControl(0, { type: 'CALL', id: 4, method: 'ECHO', args: [1] })
    );
    await settle();

    expect(decodeControl(channel.sent[1].body)).toEqual({
      type: 'REPLY',
      id: 4,
      value: { echoed: [1] },
    });
  });

  it("says a client's env is applied only once it is", async () => {
    const channel = startHost();
    let applied!: () => void;
    vi.mocked(handleClientEnv).mockImplementationOnce(
      () => new Promise<void>((resolve) => (applied = resolve))
    );

    channel.deliver(encodeControl(6, { type: 'CLIENT_ENV', env: { A: '1' } }));
    channel.deliver(
      encodeControl(0, {
        type: 'CALL',
        id: 7,
        method: 'CLIENT_ENV_APPLIED',
        args: 6,
      })
    );
    await settle();
    expect(channel.sent).toHaveLength(1);

    applied();
    await settle();
    expect(decodeControl(channel.sent[1].body)).toEqual({
      type: 'REPLY',
      id: 7,
      value: null,
    });
  });

  it('answers a call that throws, or has no method, with its error', async () => {
    const channel = startHost();

    channel.deliver(
      encodeControl(0, { type: 'CALL', id: 5, method: 'FAILS', args: null })
    );
    channel.deliver(
      encodeControl(0, { type: 'CALL', id: 6, method: 'MISSING', args: null })
    );
    await settle();

    // Replies carry their call's id, so their order does not matter.
    const replies = channel.sent.slice(1).map((f) => decodeControl(f.body));
    expect(replies).toHaveLength(2);
    expect(replies).toEqual(
      expect.arrayContaining([
        { type: 'REPLY', id: 5, error: 'could not read nx.json' },
        { type: 'REPLY', id: 6, error: 'The JS host has no method MISSING' },
      ])
    );
  });

  it('builds the graph itself only when its daemon does not', () => {
    startHost();
    expect(scheduleInitialProjectGraphComputation).toHaveBeenCalledTimes(1);

    vi.mocked(graphFromDaemon).mockReturnValueOnce(true);
    const channel = startHost();
    expect(scheduleInitialProjectGraphComputation).toHaveBeenCalledTimes(1);

    // An invalidation the host sees, such as an env change, goes to the daemon.
    vi.mocked(onInvalidateDaemonGraph).mock.calls[0][0]();
    expect(decodeControl(channel.sent.at(-1)!.body)).toEqual({
      type: 'INVALIDATE_GRAPH',
    });

    // So is a client env, for the plugin workers the daemon runs.
    vi.mocked(onForwardEnvToDaemon).mock.calls[0][0]({ NX_X: '1' });
    expect(decodeControl(channel.sent.at(-1)!.body)).toEqual({
      type: 'SET_WORKER_ENV',
      env: { NX_X: '1' },
      spawnEnv: { SPAWN: '1' },
    });
  });

  it('serves its graph readers from the revisions its daemon sends', () => {
    const channel = startHost();
    const revision = {
      revision: 3,
      projectGraph: { nodes: {}, dependencies: {} },
      sourceMaps: {},
      configurationErrors: [],
      errors: [],
      failure: null,
    };

    channel.deliver(
      encodeControl(0, { type: 'GRAPH_REVISION', ...revision } as any)
    );

    expect(receiveDaemonGraph).toHaveBeenCalledWith({
      type: 'GRAPH_REVISION',
      ...revision,
    });
  });

  it('passes watch events and watcher errors to the server', () => {
    const channel = startHost();
    const events = [{ path: 'a.ts', type: 'update' }];

    channel.deliver(
      encodeControl(0, { type: 'WATCH_EVENTS', events: events as any })
    );
    channel.deliver(
      encodeControl(0, { type: 'WATCHER_ERROR', message: 'gone' })
    );

    expect(handleWatchEvents).toHaveBeenCalledWith(null, events);
    expect(handleWorkspaceChanges).toHaveBeenCalledWith(
      new Error('gone'),
      null
    );
  });
});

describe('host frames', () => {
  it('round-trip their kind, connection id and body', () => {
    const frame = decodeHostFrame(
      encodeHostFrame(HostFrameKind.ClientData, 0xfffffffe, Buffer.from('hi'))
    );

    expect(frame.kind).toBe(HostFrameKind.ClientData);
    expect(frame.connection).toBe(0xfffffffe);
    expect(frame.body.toString()).toBe('hi');
  });

  it('refuse a payload shorter than the header', () => {
    expect(() => decodeHostFrame(Buffer.from([1, 0]))).toThrow(
      'A JS host frame needs 5 header bytes, got 2'
    );
  });
});
