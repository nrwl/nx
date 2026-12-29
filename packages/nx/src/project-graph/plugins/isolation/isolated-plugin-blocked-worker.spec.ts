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

// Files in the workspace root make the worker block its main thread: `import-ms`
// while importing the plugin, `call-ms` in each createNodes call. `big` makes
// createNodes answer with a large result, and `mark-exit` makes the worker leave
// `exited` behind from an exit handler. Every blocked import and every call
// publishes the worker's pid.
const pluginSource = `
  const fs = require('fs');
  const at = (file) => __dirname + '/' + file;
  const ms = (file) => (fs.existsSync(at(file)) ? Number(fs.readFileSync(at(file), 'utf8')) : 0);
  const markStarted = () => {
    const tmp = at('worker.pid.' + process.pid);
    fs.writeFileSync(tmp, String(process.pid));
    fs.renameSync(tmp, at('worker.pid'));
  };
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  if (fs.existsSync(at('mark-exit'))) {
    process.once('exit', () => fs.writeFileSync(at('exited'), ''));
  }
  const importMs = ms('import-ms');
  if (importMs) {
    markStarted();
    sleep(importMs);
  }
  exports.name = 'blocked';
  exports.createNodes = ['**/*.conf', ([file]) => {
    markStarted();
    const padding = fs.existsSync(at('big')) ? 'x'.repeat(250_000) : '';
    sleep(ms('call-ms'));
    return [[file, { projects: {}, padding }]];
  }];
  exports.createDependencies = () => [];
`;

// Longer than a worker has to exit once it is shut down or its host is gone.
const PAST_GRACE_MS = 7_000;

// The host's request and load timeouts, with and without NX_PLUGIN_NO_TIMEOUTS.
const MESSAGE_WAITS = [10 * 60 * 1000, 2147483647];

type Settled = { ok: true; value: unknown } | { ok: false; error: Error };
// Handled from the start, so a slow poll cannot leave a rejection unhandled.
const settle = (promise: Promise<unknown>): Promise<Settled> =>
  promise.then(
    (value) => ({ ok: true, value }),
    (error) => ({ ok: false, error })
  );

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
  const maxMessageSize = process.env.NX_MAX_MESSAGE_SIZE;

  const write = (file: string, content = '') =>
    writeFileSync(join(root, file), content);
  const remove = (file: string) => rmSync(join(root, file), { force: true });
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
      startingCalls: number;
      responseHandlers: Map<string, unknown>;
      _alive: boolean;
      _connectPromise: Promise<unknown> | null;
    };
  /** The worker the plugin has connected to, with its socket. */
  const connectedWorker = async () => {
    expect(await waitFor(() => !!internals().worker, 20_000)).toBe(true);
    return { worker: internals().worker!, socketPath: internals().socketPath! };
  };
  /** Waits for the host to kill a worker it gave up on and remove its socket. */
  const expectKilledAndCleanedUp = async (retired: {
    worker: ChildProcess;
    socketPath: string;
  }) => {
    await exited(retired.worker);
    expect(retired.worker.signalCode).toBe('SIGKILL');
    if (process.platform !== 'win32') {
      expect(existsSync(retired.socketPath)).toBe(false);
    }
  };
  const createNodes = (file = 'a.conf', context: object = {}) =>
    plugin!.createNodes![1]([file], {
      nxJsonConfiguration: {},
      workspaceRoot: root,
      ...context,
    });
  const shortenTimeouts = (ms: number) => {
    const realSetTimeout = globalThis.setTimeout;
    return vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation(((
        callback: (...args: unknown[]) => void,
        delay?: number,
        ...args: unknown[]
      ) =>
        realSetTimeout(
          callback,
          MESSAGE_WAITS.includes(delay!) ? ms : delay,
          ...args
        )) as typeof setTimeout);
  };
  const expectNothingPending = () => {
    expect(internals().pendingCount).toBe(0);
    expect(internals().activeCalls).toBe(0);
    expect(internals().startingCalls).toBe(0);
    expect(internals().responseHandlers.size).toBe(0);
  };
  const loadPluginWithoutWorker = async () => {
    plugin = await IsolatedPlugin.load('./plugin.js', root);
    const first = internals().worker!;
    plugin.shutdown();
    await exited(first);
  };
  const expectConnecting = () => {
    expect(internals()._connectPromise).not.toBeNull();
    expect(internals().worker).toBeNull();
  };
  /**
   * Starts a worker the way the host does, from a process that connects to it
   * and then waits to be killed.
   */
  const startHostWithWorker = async () => {
    const socketPath = getPluginOsSocketPath(getPluginWorkerSocketId());
    const workerArgs = [
      '--require',
      require.resolve('@swc-node/register'),
      join(__dirname, 'plugin-worker.ts'),
      socketPath,
      'blocked',
      root,
      join(root, 'plugin.js'),
      '0',
    ];
    const host = spawn(
      process.execPath,
      [
        '-e',
        `const [socketPath, workerArgs] = JSON.parse(process.env.HOST_ARGS);
        const worker = require('child_process').spawn(
          process.execPath,
          [...workerArgs, String(process.pid)],
          { detached: true, stdio: 'ignore' }
        );
        worker.unref();
        const connect = () =>
          require('net')
            .connect(socketPath)
            .once('connect', () => process.stdout.write(String(worker.pid)))
            .once('error', () => setTimeout(connect, 50));
        connect();
        setInterval(() => {}, 1000);`,
      ],
      {
        cwd: root,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {
          ...process.env,
          HOST_ARGS: JSON.stringify([socketPath, workerArgs]),
        },
      }
    );
    hosts.push(host);
    const spawnedPid = await new Promise<number>((resolve) =>
      host.stdout!.once('data', (data) => resolve(Number(String(data))))
    );
    workerPids.add(spawnedPid);
    const pid = await startedWorkerPid();
    expect(pid).toBe(spawnedPid);
    return { host, pid, socketPath };
  };

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'nx-plugin-blocked-'));
    write('nx.json', '{}');
    write('package.json', '{"name":"blocked-test"}');
    write('plugin.js', pluginSource);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (maxMessageSize === undefined) delete process.env.NX_MAX_MESSAGE_SIZE;
    else process.env.NX_MAX_MESSAGE_SIZE = maxMessageSize;
    plugin?.shutdown();
    plugin = undefined;
    // Workers clean up after themselves, or are killed by the host; this only
    // kills what a failed test left behind.
    await waitFor(() => [...workerPids].every((pid) => !isAlive(pid)), 7_000);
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
    write('call-ms', String(PAST_GRACE_MS));
    const call = settle(createNodes());
    await startedWorkerPid();
    const worker = internals().worker!;

    plugin.dispose();

    expect(await call).toMatchObject({ ok: true });
    await exited(worker);
    expect(worker.signalCode).toBeNull();
    expectNothingPending();

    // A released plugin still answers, from a new worker it then stops.
    remove('call-ms');
    expect(await settle(createNodes())).toMatchObject({ ok: true });
    expect(await waitFor(() => internals().worker === null, 5_000)).toBe(true);
  }, 30_000);

  it('stops a released worker once the env update it was holding is answered', async () => {
    plugin = await IsolatedPlugin.load('./plugin.js', root);
    write('call-ms', '1500');
    const call = settle(createNodes());
    await startedWorkerPid();
    const worker = internals().worker!;
    const envUpdate = settle(
      plugin.setWorkerEnv({ ...process.env } as Record<string, string>)
    );

    plugin.dispose();

    expect(await call).toMatchObject({ ok: true });
    expect(await envUpdate).toMatchObject({ ok: true });
    expect(await waitFor(() => hasExited(worker), 5_000)).toBe(true);
    expect(worker.signalCode).toBeNull();
    expectNothingPending();
  }, 30_000);

  it('answers a call whose worker is still connecting when its plugin is released', async () => {
    await loadPluginWithoutWorker();
    const call = settle(createNodes());
    expectConnecting();

    plugin!.dispose();

    expect(await call).toMatchObject({ ok: true });
    expect(await waitFor(() => internals().worker === null, 5_000)).toBe(true);
    expectNothingPending();
  }, 30_000);

  it('answers a call whose worker is still loading when its plugin is released', async () => {
    await loadPluginWithoutWorker();
    write('import-ms', '1500');
    const call = settle(createNodes());
    await startedWorkerPid();
    const { worker } = await connectedWorker();

    plugin!.dispose();

    expect(await call).toMatchObject({ ok: true });
    await exited(worker);
    expect(worker.signalCode).toBeNull();
    expect(internals().worker).toBeNull();
    expectNothingPending();
  }, 30_000);

  it('stops the worker of a released plugin that fails to load', async () => {
    await loadPluginWithoutWorker();
    write('plugin.js', `${pluginSource}\nthrow new Error('broken plugin');`);
    write('import-ms', '1500');
    const calls = [settle(createNodes()), settle(createNodes('b.conf'))];
    await startedWorkerPid();
    const { worker } = await connectedWorker();

    plugin!.dispose();

    for (const call of calls) {
      const result = await call;
      expect(result).toMatchObject({ ok: false });
      expect((result as { error: Error }).error.message).toContain(
        'broken plugin'
      );
    }
    expect(internals().worker).toBeNull();
    await exited(worker);
    expectNothingPending();
  }, 30_000);

  it('retires a worker that connects after the host shut it down', async () => {
    await loadPluginWithoutWorker();
    // Published at startup, as the worker can exit before it imports the plugin.
    write(
      'publish-pid.js',
      `require('fs').writeFileSync(__dirname + '/worker.pid', String(process.pid));`
    );
    vi.stubEnv(
      'NODE_OPTIONS',
      `--require ${JSON.stringify(join(root, 'publish-pid.js'))}`
    );
    const call = settle(createNodes());
    expectConnecting();

    plugin!.shutdown();

    const pid = await startedWorkerPid();
    const result = await call;
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: Error }).error.message).toContain(
      'was shut down before it loaded'
    );
    expect(internals().worker).toBeNull();
    expect(await waitFor(() => !isAlive(pid), 5_000)).toBe(true);
    expectNothingPending();
  }, 30_000);

  it('keeps the replacement when the connect it abandoned fails', async () => {
    await loadPluginWithoutWorker();
    write('import-ms', '3000');
    const workersBefore = global.nxPluginWorkerCount;
    const abandoned = settle(createNodes());
    expectConnecting();
    plugin!.shutdown();
    const second = settle(createNodes('b.conf'));
    const replacement = internals()._connectPromise;

    expect(await abandoned).toMatchObject({ ok: false });
    expect(internals()._connectPromise).toBe(replacement);
    expect(internals()._alive).toBe(false);
    const third = settle(createNodes('c.conf'));

    expect(await second).toMatchObject({ ok: true });
    expect(await third).toMatchObject({ ok: true });
    expect(global.nxPluginWorkerCount - workersBefore).toBe(2);
    expectNothingPending();
  }, 30_000);

  it('is killed when shut down, failing its call, and the next call retries', async () => {
    plugin = await IsolatedPlugin.load('./plugin.js', root);
    write('call-ms', '60000');
    const call = settle(createNodes());
    await startedWorkerPid();
    const retired = await connectedWorker();

    plugin.shutdown();

    const result = await call;
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: Error }).error.message).toContain(
      'was shut down before it answered'
    );
    await expectKilledAndCleanedUp(retired);
    expectNothingPending();

    remove('call-ms');
    expect(await settle(createNodes())).toMatchObject({ ok: true });
  }, 30_000);

  it('fails a load it gave up on without touching the replacement, on either side of the kill', async () => {
    await loadPluginWithoutWorker();
    write('import-ms', '60000');
    const abandoned = settle(createNodes());
    await startedWorkerPid();
    const retired = await connectedWorker();

    plugin!.shutdown();

    const result = await abandoned;
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: Error }).error.message).toContain(
      'was shut down before it loaded'
    );

    // Still loading when the retired worker is killed, and done after.
    write('import-ms', String(PAST_GRACE_MS));
    const first = settle(createNodes('b.conf'));
    const replacementPid = await startedWorkerPid();
    const second = settle(createNodes('c.conf'));
    await expectKilledAndCleanedUp(retired);
    expect(internals().worker?.pid).toBe(replacementPid);

    expect(await first).toMatchObject({ ok: true });
    expect(await second).toMatchObject({ ok: true });
    expect(internals().worker?.pid).toBe(replacementPid);
    expectNothingPending();
  }, 40_000);

  it('ignores a load answered after the host gave up on it', async () => {
    await loadPluginWithoutWorker();
    write('import-ms', '1500');
    const abandoned = settle(createNodes());
    await startedWorkerPid();
    const { worker } = await connectedWorker();

    plugin!.shutdown();

    expect(await abandoned).toMatchObject({ ok: false });
    // It finishes importing within the grace, sees the closed socket and exits.
    await exited(worker);
    expect(worker.signalCode).toBeNull();
    expect(internals()._alive).toBe(false);
    expect(internals().worker).toBeNull();
    expectNothingPending();

    remove('import-ms');
    expect(await settle(createNodes())).toMatchObject({ ok: true });
  }, 30_000);

  it('does not let a retired socket that breaks framing fail the replacement', async () => {
    process.env.NX_MAX_MESSAGE_SIZE = '120000';
    plugin = await IsolatedPlugin.load('./plugin.js', root);
    write('call-ms', '2000');
    write('big');
    const oversized = settle(createNodes());
    await startedWorkerPid();
    const retired = internals().worker!;

    plugin.shutdown();
    remove('call-ms');
    remove('big');
    expect(await settle(createNodes('b.conf'))).toMatchObject({ ok: true });
    const replacement = internals().worker;

    expect(await oversized).toMatchObject({ ok: false });
    await exited(retired);
    expect(internals()._alive).toBe(true);
    expect(await settle(createNodes('c.conf'))).toMatchObject({ ok: true });
    expect(internals().worker).toBe(replacement);
  }, 30_000);

  it('takes back a request it could not send', async () => {
    plugin = await IsolatedPlugin.load('./plugin.js', root);
    const worker = internals().worker;

    // Neither v8 nor JSON serialization can encode this.
    const result = await settle(
      createNodes('a.conf', { unsendable: [() => {}, 1n] })
    );

    expect(result).toMatchObject({ ok: false });
    expectNothingPending();
    expect(await settle(createNodes())).toMatchObject({ ok: true });
    expect(internals().worker).toBe(worker);
  }, 30_000);

  it('is stopped when a call times out, failing the other calls it holds', async () => {
    plugin = await IsolatedPlugin.load('./plugin.js', root);
    write('call-ms', '60000');
    const retired = {
      worker: internals().worker!,
      socketPath: internals().socketPath!,
    };
    const timeouts = shortenTimeouts(500);
    const calls = [
      settle(createNodes('a.conf')),
      settle(createNodes('b.conf')),
    ];

    for (const call of calls) {
      const result = await call;
      expect(result).toMatchObject({ ok: false });
      expect((result as { error: Error }).error.message).toContain('timed out');
    }
    expectNothingPending();
    expect(internals().worker).toBeNull();
    await expectKilledAndCleanedUp(retired);

    timeouts.mockRestore();
    remove('call-ms');
    expect(await settle(createNodes())).toMatchObject({ ok: true });
    expect(internals().worker?.pid).not.toBe(retired.worker.pid);
  }, 30_000);

  it('is stopped when its load times out, and the next call retries', async () => {
    await loadPluginWithoutWorker();
    write('import-ms', '60000');
    const timeouts = shortenTimeouts(3_000);

    const call = settle(createNodes());
    await startedWorkerPid();
    const retired = await connectedWorker();
    const result = await call;
    expect(result).toMatchObject({ ok: false });
    expect((result as { error: Error }).error.message).toContain('timed out');
    expect(internals()._connectPromise).toBeNull();
    expect(internals().worker).toBeNull();
    await expectKilledAndCleanedUp(retired);

    timeouts.mockRestore();
    remove('import-ms');
    expect(await settle(createNodes())).toMatchObject({ ok: true });
  }, 30_000);

  it('is killed once its host is killed, and its socket removed', async () => {
    write('import-ms', '60000');
    const { host, pid, socketPath } = await startHostWithWorker();
    if (process.platform !== 'win32') {
      expect(existsSync(socketPath)).toBe(true);
    }

    host.kill('SIGKILL');
    await exited(host);

    expect(await waitFor(() => !isAlive(pid), 15_000)).toBe(true);
    if (process.platform !== 'win32') {
      expect(existsSync(socketPath)).toBe(false);
    }
  }, 50_000);

  it('runs its exit handlers when it unblocks soon after its host is killed', async () => {
    write('mark-exit');
    write('import-ms', '2500');
    const { host, pid } = await startHostWithWorker();

    host.kill('SIGKILL');
    await exited(host);

    expect(await waitFor(() => !isAlive(pid), 15_000)).toBe(true);
    expect(existsSync(join(root, 'exited'))).toBe(true);
  }, 50_000);
});
