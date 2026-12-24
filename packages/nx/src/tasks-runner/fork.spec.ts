import { spawn } from 'child_process';
import { once } from 'events';
import { mkdtempSync, writeFileSync } from 'fs';
import { createServer, Server, Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  consumeMessagesFromSocket,
  parseMessage,
  writeMessage,
} from '../utils/consume-messages-from-socket';
import type { PseudoIPCMessage } from './pseudo-ipc';

// As the native orchestrator runs it: `fork.js ...execArgv script`
describe('fork.js for the native orchestrator', () => {
  let dir: string;
  const servers: Server[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nx-fork-'));
  });

  afterEach(() => {
    for (const server of servers.splice(0)) server.close();
  });

  const listen = (): [string, Promise<Socket>] => {
    const path =
      process.platform === 'win32'
        ? `\\\\.\\pipe\\nx-fork-${process.pid}-${Math.random()}`
        : join(dir, 'ipc.sock');
    const server = createServer();
    servers.push(server);
    const accepted = new Promise<Socket>((resolve) =>
      server.once('connection', resolve)
    );
    server.listen(path);
    return [path, accepted];
  };

  const received = (socket: Socket) => {
    const messages: PseudoIPCMessage[] = [];
    socket.on(
      'data',
      consumeMessagesFromSocket((m) => messages.push(parseMessage(m)))
    );
    return messages;
  };

  const send = (socket: Socket, message: Partial<PseudoIPCMessage>) =>
    writeMessage(socket, Buffer.from(JSON.stringify(message)));

  const script = (source: string) => {
    const path = join(dir, 'child.js');
    writeFileSync(path, source);
    return path;
  };

  const forkJs = (path: string, argv: string[]) => {
    const forked = spawn(
      process.execPath,
      [
        '-r',
        require.resolve('@swc-node/register'),
        join(__dirname, 'fork.ts'),
        ...argv,
      ],
      {
        env: {
          ...process.env,
          NX_PSEUDO_IPC_PATH: path,
          NX_PSEUDO_IPC_FORK_ID: '7',
        },
        stdio: ['inherit', 'inherit', 'pipe'],
      }
    );
    let stderr = '';
    forked.stderr!.on('data', (chunk) => (stderr += chunk));
    const exit = once(forked, 'exit').then(([code]) => code as number);
    return { forked, exit, stderr: () => stderr };
  };

  it('should carry messages each way and exit as its child did', async () => {
    const [path, accepted] = listen();
    const child = script(`
      process.on('message', (message) => {
        process.send({ got: message, execArgv: process.execArgv });
        process.send({ last: '\\u2028' }, () => process.exit(3));
      });
    `);

    const { exit } = forkJs(path, ['--no-warnings', child]);
    const parent = await accepted;
    const messages = received(parent);
    send(parent, { type: 'TO_CHILDREN_FROM_PARENT', message: { run: 'a b' } });

    expect(await exit).toBe(3);
    expect(messages).toEqual([
      { type: 'CHILD_READY', message: '7' },
      {
        type: 'TO_PARENT_FROM_CHILDREN',
        message: { got: { run: 'a b' }, execArgv: ['--no-warnings'] },
      },
      { type: 'TO_PARENT_FROM_CHILDREN', message: { last: ' ' } },
    ]);
  });

  it('should disconnect its child when the parent says so', async () => {
    const [path, accepted] = listen();
    const child = script(`process.on('disconnect', () => process.exit(4));`);

    const { exit } = forkJs(path, [child]);
    const parent = await accepted;
    send(parent, { type: 'DISCONNECT_CHILD' });
    // A disconnected child is not killed when the pipe closes
    parent.end();

    expect(await exit).toBe(4);
  });

  it('should exit once disconnected after its child exited', async () => {
    const [path, accepted] = listen();
    // The grandchild holds the channel open past the child's exit
    const child = script(`
      const { spawn } = require('child_process');
      const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
        stdio: ['ignore', 'ignore', 'ignore', 3],
      });
      process.send(holder.pid, () => process.exit(5));
    `);

    const { exit } = forkJs(path, [child]);
    const parent = await accepted;
    const messages = received(parent);
    let holder = 0;
    try {
      while (messages.length < 2) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      holder = messages[1].message as number;
      send(parent, { type: 'DISCONNECT_CHILD' });

      expect(await exit).toBe(5);
    } finally {
      // 0 would signal this whole process group
      if (holder > 0) process.kill(holder);
    }
  });

  it('should exit a second after its child, though a grandchild holds the channel', async () => {
    const [path, accepted] = listen();
    const child = script(`
      const { spawn } = require('child_process');
      const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
        stdio: ['ignore', 'ignore', 'ignore', 3],
      });
      process.send(holder.pid, () => process.exit(6));
    `);

    const { exit } = forkJs(path, [child]);
    const messages = received(await accepted);
    try {
      expect(await exit).toBe(6);
    } finally {
      const holder = messages[1]?.message as number;
      // 0 would signal this whole process group
      if (holder > 0) process.kill(holder);
    }
  });

  it('should kill its child and fail when it cannot reach the parent', async () => {
    const child = script(`setInterval(() => {}, 1000);`);

    const { exit, stderr } = forkJs(join(dir, 'missing'), [child]);

    expect(await exit).toBe(1);
    expect(stderr()).toContain("Nx could not reach the task's parent");
  });

  // `kill` sends no console Ctrl-C on Windows
  it.skipIf(process.platform === 'win32')(
    'should exit 130 after Ctrl-C once its child ends',
    async () => {
      const [path, accepted] = listen();
      const child = script(
        `process.on('SIGINT', () => {}); process.send('up'); setTimeout(() => process.exit(0), 500);`
      );
      const { forked, exit } = forkJs(path, [child]);
      const messages = received(await accepted);
      while (messages.length < 2) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      forked.kill('SIGINT');

      expect(await exit).toBe(130);
    }
  );
});
