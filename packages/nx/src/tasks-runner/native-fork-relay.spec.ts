import { mkdtempSync, writeFileSync } from 'fs';
import { connect, createServer, Server, Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { relayFork } from './native-fork-relay';

// Unix sockets stand in for the named pipes: `net` treats both alike
describe('relayFork', () => {
  let dir: string;
  const servers: Server[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nx-relay-'));
  });

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  const listen = (name: string): [string, Promise<Socket>] => {
    const path = join(dir, name);
    const server = createServer();
    servers.push(server);
    const accepted = new Promise<Socket>((resolve) =>
      server.once('connection', resolve)
    );
    server.listen(path);
    return [path, accepted];
  };

  const script = (source: string) => {
    const path = join(dir, 'child.js');
    writeFileSync(path, source);
    return path;
  };

  const relay = (argv: string[], toParentPath: string, toChildPath: string) => {
    let exited: (code: number) => void;
    const exit = new Promise<number>((resolve) => (exited = resolve));
    const child = relayFork(
      argv,
      connect(toParentPath),
      connect(toChildPath),
      (code) => exited(code)
    );
    return { child, exit };
  };

  it('should carry messages each way as JSON lines and exit as its child did', async () => {
    const [toParentPath, toParent] = listen('to-parent');
    const [toChildPath, toChild] = listen('to-child');
    const child = script(`
      process.on('message', (message) => {
        process.send({ got: message, execArgv: process.execArgv });
        process.send({ last: '\\u2028' }, () => process.exit(3));
      });
    `);

    const { exit } = relay(['--no-warnings', child], toParentPath, toChildPath);
    (await toChild).write(`${JSON.stringify({ run: 'a b' })}\n`);
    let received = '';
    (await toParent).on('data', (chunk) => (received += chunk));

    expect(await exit).toBe(3);
    await new Promise((resolve) => setImmediate(resolve));
    expect(
      received
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    ).toEqual([
      { got: { run: 'a b' }, execArgv: ['--no-warnings'] },
      { last: ' ' },
    ]);
  });

  it('should disconnect its child once the parent closes its pipe', async () => {
    const [toParentPath, toParent] = listen('to-parent');
    const [toChildPath, toChild] = listen('to-child');
    const child = script(`process.on('disconnect', () => process.exit(4));`);

    const { exit } = relay([child], toParentPath, toChildPath);
    await toParent;
    (await toChild).end();

    expect(await exit).toBe(4);
  });

  it('should kill its child and fail when it cannot reach the parent', async () => {
    const [toChildPath] = listen('to-child');
    const child = script(`setInterval(() => {}, 1000);`);
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const { child: forked, exit } = relay(
      [child],
      join(dir, 'missing'),
      toChildPath
    );

    expect(await exit).toBe(1);
    expect(error.mock.calls[0][0]).toContain(
      "Nx could not reach the task's parent"
    );
    await new Promise((resolve) => forked.once('close', resolve));
    error.mockRestore();
  });
});
