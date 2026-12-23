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
// createNodes answer with a large result. Every blocked import and every call
// publishes the worker's pid.
const pluginSource = `
  const fs = require('fs');
  const at = (file) => __dirname + '/' + file;
  const ms = (file) => (fs.existsSync(at(file)) ? Number(fs.readFileSync(at(file), 'utf8')) : 0);
  const markStarted = () => {
    fs.writeFileSync(at('worker.pid.tmp'), String(process.pid));
    fs.renameSync(at('worker.pid.tmp'), at('worker.pid'));
  };
  const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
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

// Longer than the host waits before killing a worker it shut down.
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
    expect(internals().responseHandlers.size).toBe(0);
  };
  const loadPluginWithoutWorker = async () => {
    plugin = await IsolatedPlugin.load('./plugin.js', root);
    const first = internals().worker!;
    plugin.shutdown();
    await exited(first);
  };

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), 'nx-plugin-blocked-'));
    write('nx.json', '{}');
    write('package.json', '{"name":"blocked-test"}');
    write('plugin.js', pluginSource);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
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

  it('exits once its host is killed', async () => {
    write('import-ms', '60000');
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
