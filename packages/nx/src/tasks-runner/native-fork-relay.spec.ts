import { spawn } from 'child_process';
import { once } from 'events';
import { mkdtempSync, writeFileSync } from 'fs';
import { connect, createServer, Server, Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { relayFork, TO_CHILD_ENV, TO_PARENT_ENV } from './native-fork-relay';

// `net` treats unix sockets and named pipes alike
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
    const path =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\nx-relay-${process.pid}-${Math.random()}-${name}`
        : join(dir, name);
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
      { last: '\u2028' },
    ]);
  });

  // `kill` sends no console Ctrl-C on Windows
  it.skipIf(process.platform === 'win32')(
    'should exit 130 after Ctrl-C once its child ends, as fork.js reports it',
    async () => {
      const [toParentPath, toParent] = listen('to-parent');
      const [toChildPath] = listen('to-child');
      const child = script(
        `process.send('up'); setTimeout(() => process.exit(0), 500);`
      );
      const relay = spawn(
        process.execPath,
        [
          '-r',
          require.resolve('@swc-node/register'),
          join(__dirname, 'native-fork-relay.ts'),
          child,
        ],
        {
          env: {
            ...process.env,
            [TO_PARENT_ENV]: toParentPath,
            [TO_CHILD_ENV]: toChildPath,
          },
          stdio: 'inherit',
        }
      );
      // Its child is up, so its own handler is too
      await once(await toParent, 'data');
      relay.kill('SIGINT');

      const [code] = await once(relay, 'exit');
      expect(code).toBe(130);
    }
  );

  it('should pass on messages that span chunks or share one', async () => {
    const [toParentPath, toParent] = listen('to-parent');
    const [toChildPath, toChild] = listen('to-child');
    const child = script(`
      const got = [];
      process.on('message', (message) => {
        got.push(message);
        if (got.length === 2) process.send(got, () => process.exit(0));
      });
    `);

    const { exit } = relay([child], toParentPath, toChildPath);
    const parent = await toChild;
    parent.write('{"a":');
    await new Promise((resolve) => setTimeout(resolve, 20));
    parent.write('1}\n{"b":2}\n');
    let received = '';
    (await toParent).on('data', (chunk) => (received += chunk));

    expect(await exit).toBe(0);
    await new Promise((resolve) => setImmediate(resolve));
    expect(JSON.parse(received)).toEqual([{ a: 1 }, { b: 2 }]);
  });

  it('should exit once the parent closes its pipe after its child exited', async () => {
    const [toParentPath, toParent] = listen('to-parent');
    const [toChildPath, toChild] = listen('to-child');
    // The grandchild holds the channel open past the child's exit
    const child = script(`
      const { spawn } = require('child_process');
      const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
        stdio: ['ignore', 'ignore', 'ignore', 3],
      });
      process.send(holder.pid, () => process.exit(5));
    `);

    const { child: forked, exit } = relay([child], toParentPath, toChildPath);
    let holder = 0;
    (await toParent).on('data', (chunk) => (holder = Number(chunk)));
    try {
      if (forked.exitCode === null) {
        await new Promise((resolve) => forked.once('exit', resolve));
      }
      (await toChild).end();

      expect(await exit).toBe(5);
    } finally {
      // 0 would signal this whole process group
      if (holder > 0) {
        process.kill(holder);
      }
    }
    expect(holder).toBeGreaterThan(0);
  });

  it('should disconnect its child once the parent closes its pipe', async () => {
    const [toParentPath, toParent] = listen('to-parent');
    const [toChildPath, toChild] = listen('to-child');
    const child = script(`process.on('disconnect', () => process.exit(4));`);

    const { exit } = relay([child], toParentPath, toChildPath);
    await toParent;
    // As Rust dropping its pipe: a named pipe has no half-close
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
