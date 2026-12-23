import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IsolatedPlugin } from './isolated-plugin';

// Records the worker's pid, then blocks its main thread without using CPU.
const blockingPlugin = `
  require('fs').writeFileSync(__dirname + '/worker.pid', String(process.pid));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
`;

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function waitFor(condition: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 100));
  }
  return true;
}

describe('a plugin worker whose main thread is blocked', () => {
  let root: string;
  let workerPid: number | undefined;
  const readWorkerPid = async () => {
    const marker = join(root, 'worker.pid');
    expect(await waitFor(() => existsSync(marker), 20_000)).toBe(true);
    workerPid = Number(readFileSync(marker, 'utf8'));
    return workerPid;
  };

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nx-plugin-blocked-'));
    writeFileSync(join(root, 'nx.json'), '{}');
    writeFileSync(join(root, 'package.json'), '{"name":"blocked-test"}');
  });
  afterEach(() => {
    if (workerPid && isAlive(workerPid)) process.kill(workerPid, 'SIGKILL');
    workerPid = undefined;
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  });

  it('is killed when the host shuts it down', async () => {
    writeFileSync(
      join(root, 'plugin.js'),
      `exports.name = 'blocked';
      exports.createNodes = ['**/*.conf', () => { ${blockingPlugin} }];`
    );
    const plugin = await IsolatedPlugin.load('./plugin.js', root);
    plugin
      .createNodes![1](['a.conf'], {
        nxJsonConfiguration: {},
        workspaceRoot: root,
      })
      .catch(() => {});
    const pid = await readWorkerPid();

    plugin.shutdown();

    expect(await waitFor(() => !isAlive(pid), 10_000)).toBe(true);
  }, 40_000);

  it('exits once its host is killed', async () => {
    writeFileSync(join(root, 'plugin.js'), blockingPlugin);
    const workerArgs = [
      '--require',
      require.resolve('@swc-node/register'),
      join(__dirname, 'plugin-worker.ts'),
      join(root, 'worker.sock'),
      'blocked',
      root,
      // Imported eagerly, so the worker blocks before any host connects.
      join(root, 'plugin.js'),
      '0',
    ];
    // Starts a worker the way the host does, then waits to be killed.
    const host = spawn(
      process.execPath,
      [
        '-e',
        `require('child_process').spawn(
          process.execPath,
          [...JSON.parse(process.env.WORKER_ARGS), String(process.pid)],
          { detached: true, stdio: 'ignore' }
        ).unref();
        setInterval(() => {}, 1000);`,
      ],
      {
        cwd: root,
        stdio: 'ignore',
        env: { ...process.env, WORKER_ARGS: JSON.stringify(workerArgs) },
      }
    );
    const pid = await readWorkerPid();
    expect(isAlive(pid)).toBe(true);

    host.kill('SIGKILL');

    expect(await waitFor(() => !isAlive(pid), 5_000)).toBe(true);
  }, 40_000);
});
