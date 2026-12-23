import { type ChildProcess, spawn } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getPluginOsSocketPath } from '../../../daemon/socket-utils';
import { getPluginWorkerSocketId, IsolatedPlugin } from './isolated-plugin';

// Each file in the workspace root switches on one way of blocking the worker's
// main thread. Every hook call and blocked import publishes the worker's pid.
const pluginSource = `
  const fs = require('fs');
  const at = (file) => __dirname + '/' + file;
  const markStarted = () => {
    fs.writeFileSync(at('worker.pid.tmp'), String(process.pid));
    fs.renameSync(at('worker.pid.tmp'), at('worker.pid'));
  };
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  if (fs.existsSync(at('block-import'))) {
    markStarted();
    sleep(60_000);
  }
  exports.name = 'blocked';
  exports.createNodes = ['**/*.conf', ([file]) => {
    markStarted();
    if (fs.existsSync(at('block'))) sleep(60_000);
    // Longer than the host waits before killing a worker it shut down.
    if (fs.existsSync(at('slow'))) sleep(7_000);
    return [[file, { projects: {} }]];
  }];
`;

// The host's request and load timeout.
const MAX_MESSAGE_WAIT = 10 * 60 * 1000;

const isAlive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const hasExited = (worker: ChildProcess) =>
  worker.exitCode !== null || worker.signalCode !== null;

const exited = (worker: ChildProcess) =>
  new Promise<void>((resolve) =>
    hasExited(worker) ? resolve() : worker.once('exit', () => resolve())
  );

async function waitFor(condition: () => boolean, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 50));
  }
  return true;
}

describe('a plugin worker whose main thread is blocked', () => {
  let root: string;
  let plugin: IsolatedPlugin | undefined;
  const workerPids = new Set<number>();
  const hosts: ChildProcess[] = [];

  const marker = () => join(root, 'worker.pid');
  const startedWorkerPid = async () => {
    let pid = 0;
    const published = await waitFor(() => {
      pid = existsSync(marker()) ? Number(readFileSync(marker(), 'utf8')) : 0;
      return Number.isInteger(pid) && pid > 0;
    }, 20_000);
    expect(published).toBe(true);
    rmSync(marker());
    workerPids.add(pid);
    return pid;
  };
  const internals = () =>
    plugin as unknown as {
      worker: ChildProcess | null;
      socketPath: string | null;
      pendingCount: number;
      activeCalls: number;
      responseHandlers: Map<string, unknown>;
      _connectPromise: Promise<unknown> | null;
    };
  const createNodes = (file = 'a.conf') =>
    plugin!.createNodes![1]([file], {
      nxJsonConfiguration: {},
      workspaceRoot: root,
    });
  const shortenTimeouts = () => {
    const realSetTimeout = globalThis.setTimeout;
    return vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((
        callback: (...args: unknown[]) => void,
        ms?: number,
        ...args: unknown[]
      ) =>
        realSetTimeout(
          callback,
          ms === MAX_MESSAGE_WAIT ? 500 : ms,
          ...args
        )) as typeof setTimeout);
  };
  const expectNothingPending = () => {
    expect(internals().pendingCount).toBe(0);
    expect(internals().activeCalls).toBe(0);
    expect(internals().responseHandlers.size).toBe(0);
  };

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'nx-plugin-blocked-'));
    writeFileSync(join(root, 'nx.json'), '{}');
    writeFileSync(join(root, 'package.json'), '{"name":"blocked-test"}');
    writeFileSync(join(root, 'plugin.js'), pluginSource);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    plugin?.shutdown();
    plugin = undefined;
    for (const pid of workerPids) {
      if (isAlive(pid)) process.kill(pid, 'SIGKILL');
    }
    workerPids.clear();
    for (const host of hosts.splice(0)) {
      if (!hasExited(host)) host.kill('SIGKILL');
      await exited(host);
    }
    // Windows cannot delete the worker's working directory until it exits.
    rmSync(root, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 200,
    });
  });

  it('answers the call it is running when its plugin is released, then exits', async () => {
    plugin = await IsolatedPlugin.load('./plugin.js', root);
    writeFileSync(join(root, 'slow'), '');
    const call = createNodes();
    await startedWorkerPid();
    const worker = internals().worker!;

    plugin.dispose();

    await expect(call).resolves.toBeDefined();
    await exited(worker);
    expect(worker.signalCode).toBeNull();
    expectNothingPending();

    // A released plugin still answers, from a new worker it then stops.
    rmSync(join(root, 'slow'));
    await expect(createNodes()).resolves.toBeDefined();
    expect(await waitFor(() => internals().worker === null, 5_000)).toBe(true);
  }, 30_000);

  it('is killed when shut down, failing its call, and the next call retries', async () => {
    plugin = await IsolatedPlugin.load('./plugin.js', root);
    writeFileSync(join(root, 'block'), '');
    const call = createNodes();
    const pid = await startedWorkerPid();
    const worker = internals().worker!;
    const socketPath = internals().socketPath!;

    plugin.shutdown();

    await expect(call).rejects.toThrow('was shut down before it answered');
    expect(worker.signalCode).toBe('SIGKILL');
    expect(isAlive(pid)).toBe(false);
    if (process.platform !== 'win32') {
      expect(existsSync(socketPath)).toBe(false);
    }
    expectNothingPending();

    rmSync(join(root, 'block'));
    await expect(createNodes()).resolves.toBeDefined();
  }, 30_000);

  it('is stopped when a call times out, failing the other calls it holds', async () => {
    plugin = await IsolatedPlugin.load('./plugin.js', root);
    writeFileSync(join(root, 'block'), '');
    const timeouts = shortenTimeouts();
    const calls = [createNodes('a.conf'), createNodes('b.conf')];
    const pid = await startedWorkerPid();

    for (const call of calls) {
      await expect(call).rejects.toThrow('timed out');
    }
    expectNothingPending();
    expect(internals().worker).toBeNull();

    timeouts.mockRestore();
    rmSync(join(root, 'block'));
    await expect(createNodes()).resolves.toBeDefined();
    expect(await startedWorkerPid()).not.toBe(pid);
  }, 30_000);

  it('is stopped when its load times out, and the next call retries', async () => {
    plugin = await IsolatedPlugin.load('./plugin.js', root);
    const first = internals().worker!;
    plugin.shutdown();
    await exited(first);
    writeFileSync(join(root, 'block-import'), '');
    const timeouts = shortenTimeouts();

    await expect(createNodes()).rejects.toThrow('timed out');
    await startedWorkerPid();
    expect(internals()._connectPromise).toBeNull();
    expect(internals().worker).toBeNull();

    timeouts.mockRestore();
    rmSync(join(root, 'block-import'));
    await expect(createNodes()).resolves.toBeDefined();
  }, 30_000);

  it('exits once its host is killed', async () => {
    writeFileSync(join(root, 'block-import'), '');
    const workerArgs = [
      '--require',
      require.resolve('@swc-node/register'),
      join(__dirname, 'plugin-worker.ts'),
      getPluginOsSocketPath(getPluginWorkerSocketId()),
      'blocked',
      root,
      // Imported eagerly, so the worker blocks before any host connects.
      join(root, 'plugin.js'),
      '0',
    ];
    // Starts a worker the way the host does, reports its pid, then waits to be killed.
    const host = spawn(
      process.execPath,
      [
        '-e',
        `const worker = require('child_process').spawn(
          process.execPath,
          [...JSON.parse(process.env.WORKER_ARGS), String(process.pid)],
          { detached: true, stdio: 'ignore' }
        );
        worker.unref();
        process.stdout.write(String(worker.pid));
        setInterval(() => {}, 1000);`,
      ],
      {
        cwd: root,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, WORKER_ARGS: JSON.stringify(workerArgs) },
      }
    );
    hosts.push(host);
    const spawnedPid = await new Promise<number>((resolve) =>
      host.stdout!.once('data', (data) => resolve(Number(String(data))))
    );
    workerPids.add(spawnedPid);
    const pid = await startedWorkerPid();
    expect(pid).toBe(spawnedPid);

    host.kill('SIGKILL');
    await exited(host);

    expect(await waitFor(() => !isAlive(pid), 5_000)).toBe(true);
  }, 40_000);
});
