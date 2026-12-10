import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server, type Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { NativeDaemonClient as NativeBinding } from '../../native';
import {
  consumeMessagesFromSocket,
  parseMessage,
  writeMessage,
} from '../../utils/consume-messages-from-socket';
import { nxVersion } from '../../utils/versions';

// The real binding against a fake daemon: values cross napi in both
// directions and only the socket carries a serialized form.
describe('native daemon client binding', () => {
  let dir: string;
  let server: Server;
  let requests: any[];
  let reply: (request: any) => unknown;
  let sockets: Socket[];

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'nx-native-binding-'));
    const socketDir = join(dir, 's');
    mkdirSync(join(dir, 'workspace'));
    mkdirSync(join(dir, 'data', 'd'), { recursive: true });
    mkdirSync(socketDir);
    chmodSync(socketDir, 0o700);
    const socketPath = join(socketDir, 'd.sock');
    process.env.NX_WORKSPACE_DATA_DIRECTORY = join(dir, 'data');
    process.env.NX_NATIVE_EXPERIMENT = 'true';
    writeFileSync(
      join(dir, 'data', 'd', 'server-process.json'),
      JSON.stringify({
        processId: process.pid,
        socketPath,
        nxVersion,
        nativeExperiment: true,
      })
    );
    requests = [];
    sockets = [];
    server = createServer((socket: Socket) => {
      sockets.push(socket);
      socket.on(
        'data',
        consumeMessagesFromSocket((message) => {
          const request = parseMessage<any>(message);
          requests.push(request);
          writeMessage(socket, Buffer.from(JSON.stringify(reply(request))));
        })
      );
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  });

  afterEach(async () => {
    // Deleted rather than replaced: Rust reads the environment Node writes
    // through to.
    delete process.env.NX_WORKSPACE_DATA_DIRECTORY;
    delete process.env.NX_NATIVE_EXPERIMENT;
    sockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });

  function binding() {
    return new NativeBinding({
      workspaceRoot: join(dir, 'workspace'),
      nxVersion,
      isPluginWorker: false,
      daemonScript: join(dir, 'missing.js'),
      nodeArgs: [],
    });
  }

  it('sends and returns values as JSON.stringify and JSON.parse would', async () => {
    reply = (request) => request.data;
    const data = {
      when: new Date(0),
      skipped: undefined,
      fn: () => {},
      list: [1, undefined, 'x', { nested: true }],
      n: 1.5,
    };

    const result = await binding().processInBackground('./module', data);

    const expected = JSON.parse(JSON.stringify(data));
    expect(requests[0].data).toEqual(expected);
    expect(result).toEqual(expected);
  });

  it('returns results larger than napi converts as JSON', async () => {
    const files = Array.from({ length: 600_000 }, (_, i) => ({
      file: `f${i}`,
      hash: `${i}`,
    }));
    reply = () => files;

    const result = await binding().getWorkspaceContextFileData();

    expect(result).toHaveLength(files.length);
    expect(result[599_999]).toEqual({ file: 'f599999', hash: '599999' });
  });

  it('rejects with the error object the daemon answered with', async () => {
    reply = () => ({ error: { name: 'SomeError', message: 'boom', n: 1 } });

    const error = await binding()
      .glob(['*'])
      .catch((e) => e);

    expect(error.code).toBe('DAEMON_ERROR');
    expect(error.daemonError).toEqual({
      name: 'SomeError',
      message: 'boom',
      n: 1,
    });
  });

  it('refuses a string a Rust string cannot hold', async () => {
    reply = () => null;

    expect(() =>
      binding().processInBackground('./module', { s: '\ud800' })
    ).toThrow('unpaired UTF-16 surrogate');
  });
});
