import { CallTrace } from '../../../native';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn } from 'child_process';
import type { Mock } from 'vitest';
import { waitForSocketConnection } from '../../../utils/wait-for-socket-connection';
import {
  applyDaemonEnvFromClient,
  getDaemonClientEnvGeneration,
} from '../../../daemon/client/daemon-environment';
import { CreateNodesCache, LoadResultCache } from './evaluation-cache';
import { IsolatedPlugin, type WorkerFallback } from './isolated-plugin';

const mocks = vi.hoisted(() => ({
  stamp: 0n,
  stampAtSpawn: 0n,
  tracing: true,
  carry: true,
  loadStore: vi.fn(),
  evaluationStore: vi.fn(),
  handedToStore: vi.fn(),
  forget: vi.fn(),
  recordUnstored: vi.fn(),
  callTraced: true,
  traceArrives: undefined as Promise<void> | undefined,
  metadataLookup: vi.fn(),
  metadataStore: vi.fn(),
  depsLookup: vi.fn(),
  depsStore: vi.fn(),
}));

vi.mock('./read-tracing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./read-tracing')>()),
  isReadTracingEnabled: () => mocks.tracing,
  traceWorkerCommand: () => ({
    command: 'node',
    args: [],
    env: {},
    logPath: '/log',
  }),
  hostValuesForTracedWorker: async () => ({}),
}));

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  spawn: vi.fn(),
}));

vi.mock('../../../utils/wait-for-socket-connection', () => ({
  waitForSocketConnection: vi.fn(),
}));

vi.mock('../../../daemon/socket-utils', () => ({
  getPluginOsSocketPath: vi.fn(() => '/mock/socket/path'),
}));

vi.mock('./evaluation-cache', async (importOriginal) => {
  const { CallTrace } =
    await vi.importActual<typeof import('../../../native')>('../../../native');
  const trace = new CallTrace({
    reads: [],
    listings: [],
    probes: [],
    writes: [],
  });
  class UnstoredCounter {
    private unstored = 0;
    isUnstorable() {
      return this.unstored > 0;
    }
    recordUnstored(lasting: boolean) {
      mocks.recordUnstored(lasting);
      this.unstored++;
    }
    protected counting(store: (...args: unknown[]) => unknown) {
      return async (...args: unknown[]) => {
        mocks.handedToStore(JSON.stringify(args[2]));
        const settled = await Promise.all(args);
        // No reads, because the trace was incomplete.
        if (settled.includes(null)) return false;
        const stored = await store(...settled);
        if (stored) this.unstored = 0;
        else if (args.at(-1)) this.unstored++;
        return stored;
      };
    }
  }
  return {
    ...(await importOriginal<typeof import('./evaluation-cache')>()),
    startStamp: () => ++mocks.stamp,
    readLoadTrace: async () => trace,
    readCallTrace: async () => {
      await mocks.traceArrives;
      return mocks.callTraced ? trace : null;
    },
    LoadResultCache: class {
      lookup() {
        return null;
      }
      store = mocks.loadStore;
    },
    CreateNodesCache: class extends UnstoredCounter {
      stamp = null;
      startCall() {}
      async storeUnmatched() {}
      hasEntry() {
        return true;
      }
      canCarryForward() {
        return mocks.carry;
      }
      async lookup() {
        return null;
      }
      store = this.counting(mocks.evaluationStore);
      forget = mocks.forget;
    },
    CreateDependenciesCache: class extends UnstoredCounter {
      canCarryForward() {
        return true;
      }
      hasEntry() {
        return false;
      }
      lookup = mocks.depsLookup;
      store = this.counting(mocks.depsStore);
      forget = mocks.forget;
    },
    CreateMetadataCache: class extends UnstoredCounter {
      canCarryForward() {
        return true;
      }
      lookup = mocks.metadataLookup;
      store = this.counting(mocks.metadataStore);
      forget = mocks.forget;
    },
  };
});

vi.mock('../../../utils/installation-directory', () => ({
  getNxRequirePaths: vi.fn(() => ['/mock/require/path']),
}));

vi.mock('../resolve-plugin', () => ({
  resolveNxPlugin: vi.fn().mockResolvedValue({
    name: 'test-plugin',
    pluginPath: '/mock/plugin/path',
    shouldRegisterTSTranspiler: false,
  }),
}));

const noEnv = { names: [], all: false };

async function loadPlugin(hooks: object = {}): Promise<IsolatedPlugin> {
  vi.spyOn(IsolatedPlugin.prototype as any, 'shutdown').mockReturnValue(
    undefined
  );
  vi.spyOn(IsolatedPlugin.prototype as any, 'ensureAlive').mockResolvedValue(
    undefined
  );
  vi.spyOn(
    IsolatedPlugin.prototype as any,
    'spawnAndConnect'
  ).mockImplementation(async function (this: any) {
    this.readTrace = { logPath: '/log', workerScript: '/worker.js' };
    this.workerEnvGeneration = getDaemonClientEnvGeneration();
    return {
      name: 'test-plugin',
      createNodesPattern: '**/config.js',
      envReads: noEnv,
      ...hooks,
    };
  });
  return IsolatedPlugin.load('test-plugin', '/root');
}

describe('IsolatedPlugin caches', () => {
  beforeEach(() => {
    mocks.tracing = true;
    mocks.carry = true;
    mocks.callTraced = true;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  function startWorker() {
    const worker = Object.assign(new EventEmitter(), {
      pid: 4242,
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      unref: () => {},
      kill: () => true,
    });
    vi.mocked(spawn).mockImplementation(() => {
      mocks.stampAtSpawn = mocks.stamp;
      return worker as any;
    });
    vi.mocked(waitForSocketConnection).mockResolvedValue(
      Object.assign(new PassThrough(), {
        unref: () => {},
        ref: () => {},
      }) as any
    );
    vi.spyOn(
      IsolatedPlugin.prototype as any,
      'registerProcessMetrics'
    ).mockReturnValue(undefined);
    vi.spyOn(
      IsolatedPlugin.prototype as any,
      'sendLoadMessage'
    ).mockResolvedValue({
      name: 'test-plugin',
      envReads: noEnv,
    });
    vi.spyOn(IsolatedPlugin.prototype as any, 'shutdown').mockReturnValue(
      undefined
    );
  }

  it('still loads the plugin when its load result cannot be written', async () => {
    mocks.loadStore.mockImplementation(() => {
      throw new Error('ENOSPC: no space left on device');
    });
    startWorker();

    const plugin = await IsolatedPlugin.load('test-plugin', '/root');
    (plugin as any).flushLoadStore();

    await vi.waitFor(() => expect(mocks.loadStore).toHaveBeenCalledTimes(1));
    expect(plugin.name).toBe('test-plugin');
  });

  it('stores the load result of a plugin that matched no files before its worker stops', async () => {
    startWorker();
    vi.spyOn(
      IsolatedPlugin.prototype as any,
      'sendLoadMessage'
    ).mockResolvedValue({
      name: 'test-plugin',
      createNodesPattern: '**/config.js',
      envReads: noEnv,
    });
    const plugin = await IsolatedPlugin.load('test-plugin', '/root');

    expect(await plugin.createNodes![1]([], {} as any)).toEqual([]);

    await vi.waitFor(() => expect(mocks.loadStore).toHaveBeenCalledTimes(1));
    expect((IsolatedPlugin.prototype as any).shutdown).not.toHaveBeenCalled();
  });

  it('stores the load result after the first call is sent, or on shutdown', async () => {
    startWorker();
    vi.spyOn(
      IsolatedPlugin.prototype as any,
      'sendLoadMessage'
    ).mockResolvedValue({
      name: 'test-plugin',
      createNodesPattern: '**/config.js',
      envReads: noEnv,
    });
    const plugin = await IsolatedPlugin.load('test-plugin', '/root');
    expect(mocks.loadStore).not.toHaveBeenCalled();
    let storedBeforeSend: boolean | undefined;
    vi.spyOn(plugin as any, 'sendRequest').mockImplementation(async () => {
      storedBeforeSend = mocks.loadStore.mock.calls.length > 0;
      await vi.waitFor(() => expect(mocks.loadStore).toHaveBeenCalled());
      return { success: true, result: [], envReads: noEnv };
    });
    (plugin as any)._alive = true;
    await plugin.createNodes![1](['config.js'], undefined, {} as any);
    expect(storedBeforeSend).toBe(false);
    expect(mocks.loadStore).toHaveBeenCalledTimes(1);

    const unused = await IsolatedPlugin.load('test-plugin', '/root');
    vi.mocked((IsolatedPlugin.prototype as any).shutdown).mockRestore();
    unused.shutdown();
    await vi.waitFor(() => expect(mocks.loadStore).toHaveBeenCalledTimes(2));
  });

  it("checks a call's load-time reads against when the worker started loading", async () => {
    startWorker();
    vi.spyOn(
      IsolatedPlugin.prototype as any,
      'sendLoadMessage'
    ).mockResolvedValue({
      name: 'test-plugin',
      createNodesPattern: '**/config.js',
      envReads: noEnv,
    });
    const plugin = await IsolatedPlugin.load('test-plugin', '/root');
    vi.spyOn(plugin as any, 'ensureAlive').mockResolvedValue(undefined);
    vi.spyOn(plugin as any, 'sendRequest').mockResolvedValue({
      success: true,
      result: [],
      envReads: noEnv,
    });
    mocks.evaluationStore.mockResolvedValue(true);

    await plugin.createNodes![1](['a/config.js'], {
      nxJsonConfiguration: {},
      workspaceRoot: '/root',
    } as any);

    const [, , , call, callStartedNs] = mocks.evaluationStore.mock.calls[0];
    expect(call.loadStartedNs).toBeDefined();
    expect(call.loadStartedNs).toBeLessThanOrEqual(mocks.stampAtSpawn);
    expect(call.loadStartedNs).toBeLessThan(callStartedNs);
  });

  describe('a createNodes call', () => {
    it('hands over its result before a caller can change it', async () => {
      const plugin = await loadPlugin();
      const results = [['test-plugin', 'a/config.js', { projects: { a: {} } }]];
      vi.spyOn(plugin as any, 'sendRequest').mockResolvedValue({
        success: true,
        result: results,
        envReads: noEnv,
      });
      const before = JSON.stringify(results);
      let arrive!: () => void;
      mocks.traceArrives = new Promise((resolve) => (arrive = resolve));

      const answer = await plugin.createNodes![1](['a/config.js'], {} as any);
      (answer[0][2] as any).projects.a.tags = ['merged'];
      arrive();
      mocks.traceArrives = undefined;
      await (plugin as any).recording;

      expect(mocks.handedToStore.mock.calls).toEqual([[before]]);
    });

    const call = async (
      plugin: IsolatedPlugin,
      response: object = { success: true, result: [], envReads: noEnv }
    ) => {
      vi.spyOn(plugin as any, 'sendRequest').mockResolvedValue(response);
      return plugin.createNodes![1](['a/config.js'], {
        nxJsonConfiguration: {},
        workspaceRoot: '/root',
      } as any);
    };

    it('keeps the evaluation entry it stored', async () => {
      const plugin = await loadPlugin();
      mocks.evaluationStore.mockResolvedValue(true);

      await call(plugin);
      await (plugin as any).recording;

      expect(mocks.evaluationStore).toHaveBeenCalled();
      expect(mocks.forget).not.toHaveBeenCalled();
    });

    it('drops the evaluation entry when it is not stored', async () => {
      const plugin = await loadPlugin();
      mocks.evaluationStore.mockResolvedValue(false);

      await call(plugin);
      await (plugin as any).recording;

      expect(mocks.forget).toHaveBeenCalled();
    });

    it('drops the evaluation entry when it is untraced', async () => {
      const plugin = await loadPlugin();
      (plugin as any).readTrace = null;

      await call(plugin);
      await (plugin as any).recording;

      expect(mocks.evaluationStore).not.toHaveBeenCalled();
      expect(mocks.forget).toHaveBeenCalled();
    });

    it('leaves the cache alone while it is off', async () => {
      mocks.tracing = false;
      const plugin = await loadPlugin();

      await call(plugin);
      await (plugin as any).recording;

      expect(mocks.evaluationStore).not.toHaveBeenCalled();
      expect(mocks.forget).not.toHaveBeenCalled();
    });

    it('drops the evaluation entry when the plugin throws', async () => {
      const plugin = await loadPlugin();

      await expect(
        call(plugin, { success: false, error: new Error('boom') })
      ).rejects.toThrow('boom');

      expect(mocks.forget).toHaveBeenCalled();
    });
  });

  describe('a createNodes call that starts a cache entry', () => {
    // A worker that answered a call holds modules and memos from it, so a
    // call there would not read them.
    const call = async (plugin: IsolatedPlugin) => {
      const send = vi
        .spyOn(plugin as any, 'sendRequest')
        .mockResolvedValue({ success: true, result: [], envReads: noEnv });
      await plugin.createNodes![1](['a/config.js'], {
        nxJsonConfiguration: {},
        workspaceRoot: '/root',
      } as any);
      return send.mock.lastCall![1] as {
        traceId?: string;
        bypassPluginCaches: boolean;
      };
    };

    it('runs in the worker it has when that worker answered nothing yet', async () => {
      const plugin = await loadPlugin();
      const restart = vi
        .spyOn(plugin as any, 'restartWorker')
        .mockResolvedValue(undefined);
      mocks.carry = false;

      const sent = await call(plugin);

      expect(restart).not.toHaveBeenCalled();
      expect(sent.bypassPluginCaches).toBe(true);
    });

    it('restarts a worker that answered an earlier call', async () => {
      const plugin = await loadPlugin();
      const restart = vi
        .spyOn(plugin as any, 'restartWorker')
        .mockResolvedValue(undefined);
      await call(plugin);
      mocks.carry = false;

      const sent = await call(plugin);

      expect(restart).toHaveBeenCalledTimes(1);
      expect(sent.traceId).toBeDefined();
      expect(sent.bypassPluginCaches).toBe(true);
    });

    it('counts what a stored call read instead of restarting the worker', async () => {
      const plugin = await loadPlugin();
      const restart = vi
        .spyOn(plugin as any, 'restartWorker')
        .mockResolvedValue(undefined);
      mocks.evaluationStore.mockResolvedValue(true);
      mocks.carry = false;
      const withEarlier = vi.spyOn(CallTrace.prototype, 'withEarlier');
      await call(plugin);
      expect(withEarlier).not.toHaveBeenCalled();

      const sent = await call(plugin);

      expect(restart).not.toHaveBeenCalled();
      expect(sent.bypassPluginCaches).toBe(true);
      const [, , , firstCall, startedNs] = mocks.evaluationStore.mock.calls[0];
      await vi.waitFor(() =>
        expect(withEarlier.mock.calls).toEqual([[firstCall.trace, startedNs]])
      );
    });

    it('is not traced when the worker it would restart is busy', async () => {
      const plugin = await loadPlugin();
      const restart = vi
        .spyOn(plugin as any, 'restartWorker')
        .mockResolvedValue(undefined);
      await call(plugin);
      mocks.carry = false;
      (plugin as any).pendingCount = 1;
      const stores = mocks.evaluationStore.mock.calls.length;

      const sent = await call(plugin);
      await (plugin as any).recording;

      expect(restart).not.toHaveBeenCalled();
      expect(sent.traceId).toBeUndefined();
      expect(mocks.evaluationStore).toHaveBeenCalledTimes(stores);
    });

    it('does not restart the worker for a hook a fresh worker could not cache', async () => {
      const plugin = await loadPlugin();
      const restart = vi
        .spyOn(plugin as any, 'restartWorker')
        .mockResolvedValue(undefined);
      mocks.carry = false;
      mocks.evaluationStore.mockResolvedValue(false);

      await call(plugin);
      const second = await call(plugin);

      expect(restart).not.toHaveBeenCalled();
      expect(second.traceId).toBeUndefined();
      expect(mocks.evaluationStore).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['whose trace is incomplete', false, [[true]]],
      ['that store already noted', true, []],
    ])('tells the cache of a call %s', async (_, callTraced, noted) => {
      const plugin = await loadPlugin();
      mocks.carry = false;
      mocks.callTraced = callTraced;
      mocks.evaluationStore.mockResolvedValue(false);

      await call(plugin);
      await (plugin as any).recording;

      expect(mocks.recordUnstored.mock.calls).toEqual(noted);
    });

    it('tells the cache of a call whose store throws', async () => {
      const plugin = await loadPlugin();
      mocks.carry = false;
      mocks.evaluationStore.mockRejectedValue(new Error('boom'));

      await call(plugin);
      await (plugin as any).recording;

      expect(mocks.recordUnstored.mock.calls).toEqual([[false]]);
    });

    it('restarts a worker that answered a call while the cache was off', async () => {
      const plugin = await loadPlugin();
      const restart = vi
        .spyOn(plugin as any, 'restartWorker')
        .mockResolvedValue(undefined);
      await call(plugin);
      mocks.tracing = false;
      await call(plugin);
      mocks.tracing = true;

      const sent = await call(plugin);

      expect(restart).toHaveBeenCalledTimes(1);
      expect(sent.bypassPluginCaches).toBe(true);
    });

    it('restarts a worker that ran a task hook', async () => {
      const plugin = await loadPlugin({ hasPreTasksExecution: true });
      const restart = vi
        .spyOn(plugin as any, 'restartWorker')
        .mockResolvedValue(undefined);
      await call(plugin);
      await plugin.preTasksExecution!({} as any);

      await call(plugin);

      expect(restart).toHaveBeenCalledTimes(1);
    });

    describe('while another call runs', () => {
      const ctx = { nxJsonConfiguration: {}, workspaceRoot: '/root' } as any;

      function answerWhenTold(plugin: IsolatedPlugin) {
        const answers: Array<() => void> = [];
        const send = vi
          .spyOn(plugin as any, 'sendRequest')
          .mockImplementation(
            () =>
              new Promise((resolve) =>
                answers.push(() =>
                  resolve({ success: true, result: [], envReads: noEnv })
                )
              )
          );
        const sent = async (count: number) => {
          await vi.waitFor(() => expect(answers).toHaveLength(count));
          return send.mock.calls.map(([, payload]) => payload as any);
        };
        return { answers, sent };
      }

      it.each([false, true])(
        'stores neither, with inputs to carry forward: %s',
        async (carry) => {
          const plugin = await loadPlugin();
          mocks.carry = carry;
          const { answers, sent } = answerWhenTold(plugin);

          const first = plugin.createNodes![1](['a/config.js'], ctx);
          await sent(1);
          const second = plugin.createNodes![1](['b/config.js'], ctx);
          const [one, two] = await sent(2);
          answers.forEach((answer) => answer());
          await Promise.all([first, second]);
          await (plugin as any).recording;

          expect(one.traceId).toBeDefined();
          expect(two.traceId).toBeUndefined();
          expect(mocks.evaluationStore).not.toHaveBeenCalled();
        }
      );

      it('is traced again, in a new worker, once the calls are over', async () => {
        const plugin = await loadPlugin();
        const restart = vi
          .spyOn(plugin as any, 'restartWorker')
          .mockResolvedValue(undefined);
        mocks.carry = false;
        const { answers, sent } = answerWhenTold(plugin);
        for (const overlap of [1, 2, 3]) {
          const first = plugin.createNodes![1](['a/config.js'], ctx);
          await sent(overlap * 2 - 1);
          const second = plugin.createNodes![1](['b/config.js'], ctx);
          await sent(overlap * 2);
          answers.forEach((answer) => answer());
          await Promise.all([first, second]);
        }
        restart.mockClear();

        const after = await call(plugin);

        expect(restart).toHaveBeenCalledTimes(1);
        expect(after.traceId).toBeDefined();
        expect(mocks.evaluationStore).toHaveBeenCalledTimes(1);
      });
    });

    it('keeps the worker for a call that carries inputs forward', async () => {
      const plugin = await loadPlugin();
      const restart = vi
        .spyOn(plugin as any, 'restartWorker')
        .mockResolvedValue(undefined);
      await call(plugin);

      const sent = await call(plugin);

      expect(restart).not.toHaveBeenCalled();
      expect(sent.bypassPluginCaches).toBe(false);
    });
  });

  describe('a createDependencies call', () => {
    const call = async (plugin: IsolatedPlugin) => {
      const sendRequest = vi.spyOn(plugin as any, 'sendRequest');
      sendRequest.mockResolvedValue({
        success: true,
        dependencies: [],
        envReads: noEnv,
      });
      await plugin.createDependencies!({
        nxJsonConfiguration: {},
        workspaceRoot: '/root',
      } as any);
      return sendRequest;
    };

    it('is cached for a plugin without createMetadata', async () => {
      const plugin = await loadPlugin({
        createNodesPattern: undefined,
        hasCreateDependencies: true,
      });
      mocks.depsLookup.mockResolvedValue(null);
      mocks.depsStore.mockResolvedValue(true);

      await call(plugin);

      expect(mocks.depsLookup).toHaveBeenCalled();
      expect(mocks.depsStore).toHaveBeenCalled();
    });

    it('is cached for a plugin whose createMetadata is standalone', async () => {
      const plugin = await loadPlugin({
        createNodesPattern: undefined,
        hasCreateDependencies: true,
        hasCreateMetadata: true,
        standaloneMetadata: true,
      });
      mocks.depsLookup.mockResolvedValue(null);
      mocks.depsStore.mockResolvedValue(true);

      await call(plugin);

      expect(mocks.depsStore).toHaveBeenCalled();
    });

    it('is not stored while the cache is off', async () => {
      mocks.tracing = false;
      const plugin = await loadPlugin({
        createNodesPattern: undefined,
        hasCreateDependencies: true,
      });
      mocks.depsLookup.mockResolvedValue(null);

      const sendRequest = await call(plugin);
      await (plugin as any).recording;

      expect(sendRequest).toHaveBeenCalled();
      expect(mocks.depsStore).not.toHaveBeenCalled();
    });

    it('runs the plugin when createMetadata can read the state it leaves', async () => {
      const plugin = await loadPlugin({
        createNodesPattern: undefined,
        hasCreateDependencies: true,
        hasCreateMetadata: true,
      });
      mocks.depsLookup.mockResolvedValue([]);

      const sendRequest = await call(plugin);
      await (plugin as any).recording;

      expect(mocks.depsLookup).not.toHaveBeenCalled();
      expect(mocks.depsStore).not.toHaveBeenCalled();
      expect(sendRequest).toHaveBeenCalledWith(
        'createDependencies',
        expect.anything()
      );
    });
  });

  describe('createDependencies after createNodes', () => {
    const ctx = { nxJsonConfiguration: {}, workspaceRoot: '/root' } as any;
    const respond = (createNodes: object) =>
      vi.fn(async (type: string) =>
        type === 'createNodes'
          ? createNodes
          : { success: true, dependencies: [], envReads: noEnv }
      );

    it('does not rerun a createNodes that failed in the worker', async () => {
      mocks.tracing = false;
      const plugin = await loadPlugin({ hasCreateDependencies: true });
      const sendRequest = respond({
        success: false,
        error: new Error('broken build.gradle'),
      });
      (plugin as any).sendRequest = sendRequest;

      await expect(
        plugin.createNodes![1](['a/config.js'], ctx)
      ).rejects.toThrow('broken build.gradle');
      await plugin.createDependencies!(ctx);

      expect(sendRequest.mock.calls.map(([type]) => type)).toEqual([
        'createNodes',
        'createDependencies',
      ]);
    });

    it('replays a cached createNodes inside the traced dependencies call', async () => {
      vi.spyOn(CreateNodesCache.prototype, 'lookup').mockImplementation(
        async function (this: CreateNodesCache) {
          this.stamp = 'nodes-entry';
          return [];
        }
      );
      const plugin = await loadPlugin({ hasCreateDependencies: true });
      const sendRequest = respond({
        success: true,
        result: [],
        envReads: noEnv,
      });
      (plugin as any).sendRequest = sendRequest;
      mocks.depsLookup.mockResolvedValue(null);
      mocks.depsStore.mockResolvedValue(true);

      await plugin.createNodes![1](['a/config.js'], ctx);
      await plugin.createDependencies!(ctx);

      const [replay, deps] = sendRequest.mock.calls;
      expect(replay[0]).toBe('createNodes');
      expect(deps[0]).toBe('createDependencies');
      expect(deps[1].traceId).toBeDefined();
      expect(replay[1]).toMatchObject({
        traceId: deps[1].traceId,
        bypassPluginCaches: deps[1].bypassPluginCaches,
      });
    });
  });

  describe('createDependencies while builds overlap', () => {
    const ctx = () =>
      ({ nxJsonConfiguration: {}, workspaceRoot: '/root' }) as any;

    function holdCreateNodes(plugin: IsolatedPlugin) {
      const held: Array<() => void> = [];
      const sent: Array<[string, string[] | undefined]> = [];
      (plugin as any).sendRequest = vi.fn((type: string, payload: any) => {
        sent.push([type, payload.configFiles]);
        const answer = {
          success: true,
          result: [],
          dependencies: [],
          envReads: noEnv,
        };
        return type === 'createNodes' && payload.configFiles[0] === 'held'
          ? new Promise((resolve) => held.push(() => resolve(answer)))
          : Promise.resolve(answer);
      });
      return { sent, release: () => held.forEach((answer) => answer()) };
    }

    it('does not rerun createNodes while the next one runs with the cache off', async () => {
      mocks.tracing = false;
      const plugin = await loadPlugin({ hasCreateDependencies: true });
      const { sent, release } = holdCreateNodes(plugin);

      await plugin.createNodes![1](['a/config.js'], ctx());
      const next = plugin.createNodes![1](['held'], ctx());
      await vi.waitFor(() => expect(sent).toHaveLength(2));
      await plugin.createDependencies!(ctx());
      release();
      await next;

      expect(sent.map(([type]) => type)).toEqual([
        'createNodes',
        'createNodes',
        'createDependencies',
      ]);
    });

    it('replays a createNodes answered from cache while an older one ran', async () => {
      vi.spyOn(CreateNodesCache.prototype, 'lookup')
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce([]);
      const plugin = await loadPlugin({ hasCreateDependencies: true });
      const { sent, release } = holdCreateNodes(plugin);

      const older = plugin.createNodes![1](['held'], ctx());
      await vi.waitFor(() => expect(sent).toHaveLength(1));
      await plugin.createNodes![1](['b/config.js'], ctx());
      release();
      await older;
      expect(mocks.evaluationStore).toHaveBeenCalledTimes(1);
      await plugin.createDependencies!(ctx());

      expect(sent).toEqual([
        ['createNodes', ['held']],
        ['createNodes', ['b/config.js']],
        ['createDependencies', undefined],
      ]);
    });

    const older = ['older/config.js'];

    async function waitForWorker(newerIsCached: boolean, newer: string[]) {
      vi.spyOn(CreateNodesCache.prototype, 'lookup').mockImplementation(
        async (files) => (newerIsCached && files === newer ? [] : null)
      );
      const plugin = await loadPlugin({ hasCreateDependencies: true });
      const { sent, release } = holdCreateNodes(plugin);
      await plugin.createNodes![1](['first/config.js'], ctx());
      sent.length = 0;
      let started: () => void;
      const restart = vi
        .spyOn(plugin as any, 'restartWorker')
        .mockReturnValue(new Promise<void>((r) => (started = r)));
      mocks.carry = false;
      const olderCall = plugin.createNodes![1](older, ctx());
      await vi.waitFor(() => expect(restart).toHaveBeenCalled());
      const finishOlder = async () => {
        started();
        await olderCall;
      };
      return { plugin, sent, release, finishOlder };
    }

    describe('and the older createNodes waits for a new worker', () => {
      it.each([true, false])(
        'gives createDependencies the newer state, with the newer one cached: %s',
        async (cached) => {
          const newer = ['newer/config.js'];
          const { plugin, sent, finishOlder } = await waitForWorker(
            cached,
            newer
          );

          await plugin.createNodes![1](newer, ctx());
          await finishOlder();
          await plugin.createDependencies!(ctx());

          expect(sent.slice(-3)).toEqual([
            ['createNodes', older],
            ['createNodes', newer],
            ['createDependencies', undefined],
          ]);
        }
      );

      it('replays the newer one again when the older one ran during its replay', async () => {
        const newer = ['held'];
        const { plugin, sent, release, finishOlder } = await waitForWorker(
          true,
          newer
        );

        await plugin.createNodes![1](newer, ctx());
        const dependencies = plugin.createDependencies!(ctx());
        await vi.waitFor(() => expect(sent).toHaveLength(1));
        await finishOlder();
        release();
        await vi.waitFor(() => expect(sent).toHaveLength(3));
        release();
        await dependencies;

        expect(sent).toEqual([
          ['createNodes', newer],
          ['createNodes', older],
          ['createNodes', newer],
          ['createDependencies', undefined],
        ]);
      });

      it('replays the newer one again when the older one ran twice, once as a replay', async () => {
        const newer = ['held'];
        const { plugin, sent, release, finishOlder } = await waitForWorker(
          true,
          newer
        );

        await plugin.createDependencies!(ctx());
        await plugin.createNodes![1](newer, ctx());
        const dependencies = plugin.createDependencies!(ctx());
        await vi.waitFor(() => expect(sent).toHaveLength(3));
        await finishOlder();
        release();
        await vi.waitFor(() => expect(sent).toHaveLength(5));
        release();
        await dependencies;

        expect(sent).toEqual([
          ['createNodes', older],
          ['createDependencies', undefined],
          ['createNodes', newer],
          ['createNodes', older],
          ['createNodes', newer],
          ['createDependencies', undefined],
        ]);
      });
    });

    describe('and the newer createNodes fails', () => {
      const broken = new Error('broken build.gradle');
      const failFor = (plugin: IsolatedPlugin, failing: string[]) => {
        const send = (plugin as any).sendRequest;
        (plugin as any).sendRequest = async (type: string, payload: any) => {
          const answer = await send(type, payload);
          return payload.configFiles === failing
            ? { success: false, error: broken }
            : answer;
        };
      };

      it('still runs createDependencies after an older one ran last', async () => {
        const newer = ['newer/config.js'];
        const { plugin, sent, finishOlder } = await waitForWorker(false, newer);
        failFor(plugin, newer);

        await expect(plugin.createNodes![1](newer, ctx())).rejects.toBe(broken);
        await finishOlder();
        await plugin.createDependencies!(ctx());

        expect(sent.slice(-3)).toEqual([
          ['createNodes', older],
          ['createNodes', newer],
          ['createDependencies', undefined],
        ]);
      });

      it('runs createDependencies in a new worker when the replay stops the worker', async () => {
        const newer = ['newer/config.js'];
        const { plugin, sent, finishOlder } = await waitForWorker(false, newer);
        (plugin as any)._alive = true;
        failFor(plugin, newer);
        await expect(plugin.createNodes![1](newer, ctx())).rejects.toBe(broken);
        await finishOlder();
        const startWorkerAgain = vi
          .spyOn(plugin as any, 'ensureAlive')
          .mockClear()
          .mockImplementation(async () => {
            if (!(plugin as any)._alive) {
              (plugin as any)._alive = true;
              (plugin as any).lastRun = { context: null };
            }
          });
        const send = (plugin as any).sendRequest;
        (plugin as any).sendRequest = async (type: string, payload: any) => {
          (plugin as any)._alive = payload.configFiles !== newer;
          return send(type, payload);
        };

        await plugin.createDependencies!(ctx());

        expect(startWorkerAgain).toHaveBeenCalledTimes(2);
        expect(sent.slice(-3)).toEqual([
          ['createNodes', older],
          ['createNodes', newer],
          ['createDependencies', undefined],
        ]);
      });

      it('does not take the failure of an older one for its own', async () => {
        const newer = ['newer/config.js'];
        const { plugin, finishOlder } = await waitForWorker(true, newer);
        failFor(plugin, older);
        await plugin.createNodes![1](newer, ctx());
        await expect(finishOlder()).rejects.toBe(broken);
        failFor(plugin, newer);

        await expect(plugin.createDependencies!(ctx())).rejects.toBe(broken);
      });

      it('fails createDependencies when only the replay of a cached one fails', async () => {
        const newer = ['newer/config.js'];
        const { plugin, sent, finishOlder } = await waitForWorker(true, newer);
        failFor(plugin, newer);

        await plugin.createNodes![1](newer, ctx());
        await finishOlder();

        await expect(plugin.createDependencies!(ctx())).rejects.toBe(broken);
        expect(sent.map(([type]) => type)).not.toContain('createDependencies');
      });
    });

    it('does not store dependencies when a newer createNodes is answered from cache meanwhile', async () => {
      vi.spyOn(CreateNodesCache.prototype, 'lookup').mockImplementation(
        async function (this: CreateNodesCache, files) {
          this.stamp = files[0];
          return [];
        }
      );
      mocks.depsLookup.mockResolvedValue(null);
      mocks.depsStore.mockResolvedValue(true);
      const plugin = await loadPlugin({ hasCreateDependencies: true });
      holdCreateNodes(plugin);
      await plugin.createNodes![1](['older/config.js'], ctx());
      await plugin.createDependencies!(ctx());
      expect(mocks.depsStore).toHaveBeenCalledTimes(1);

      (plugin as any).workerRanUntraced = true;
      const restart = vi
        .spyOn(plugin as any, 'restartWorker')
        .mockImplementation(async () => {
          await plugin.createNodes![1](['newer/config.js'], ctx());
        });
      await plugin.createDependencies!(ctx());

      expect(restart).toHaveBeenCalledTimes(1);
      expect(mocks.depsStore).toHaveBeenCalledTimes(1);
    });

    it('reruns createNodes in a worker that replaced the one that ran it', async () => {
      startWorker();
      vi.spyOn(
        IsolatedPlugin.prototype as any,
        'sendLoadMessage'
      ).mockResolvedValue({
        name: 'test-plugin',
        createNodesPattern: '**/config.js',
        hasCreateDependencies: true,
        envReads: noEnv,
      });
      const plugin = await IsolatedPlugin.load('test-plugin', '/root');
      vi.spyOn(plugin as any, 'ensureAlive').mockResolvedValue(undefined);
      const { sent } = holdCreateNodes(plugin);

      await plugin.createNodes![1](['a/config.js'], ctx());
      await (plugin as any).spawnAndConnect();
      await plugin.createDependencies!(ctx());

      expect(sent).toEqual([
        ['createNodes', ['a/config.js']],
        ['createNodes', ['a/config.js']],
        ['createDependencies', undefined],
      ]);
    });
  });

  describe('a plugin set up without a worker that is then refused', () => {
    const ctx = { nxJsonConfiguration: {}, workspaceRoot: '/root' } as any;
    const refusal = new Error('the sandbox refused the worker socket');
    let inProcess: {
      createNodes: [string, Mock];
      createDependencies: Mock;
    };

    async function loadRefused(fallBack?: WorkerFallback, declared = {}) {
      vi.spyOn(LoadResultCache.prototype, 'lookup').mockResolvedValue({
        name: 'test-plugin',
        createNodesPattern: '**/config.js',
        hasCreateDependencies: true,
        ...declared,
      } as any);
      vi.spyOn(
        IsolatedPlugin.prototype as any,
        'spawnAndConnect'
      ).mockRejectedValue(refusal);
      return IsolatedPlugin.load('test-plugin', '/root', 0, fallBack);
    }

    beforeEach(() => {
      mocks.depsLookup.mockResolvedValue(null);
      inProcess = {
        createNodes: ['**/config.js', vi.fn(async () => ['nodes'])],
        createDependencies: vi.fn(async () => ['dependency']),
      };
    });

    it('answers its hooks in this process', async () => {
      const fallBack = vi.fn(async () => inProcess as any);
      const plugin = await loadRefused(fallBack);

      expect(await plugin.createNodes![1](['a/config.js'], ctx)).toEqual([
        'nodes',
      ]);
      expect(await plugin.createDependencies!(ctx)).toEqual(['dependency']);

      expect(fallBack).toHaveBeenCalledTimes(1);
      expect(fallBack).toHaveBeenCalledWith(refusal);
      expect(inProcess.createNodes[1]).toHaveBeenCalledTimes(1);
    });

    it('loads the plugin once for hooks refused together', async () => {
      const fallBack = vi.fn(async () => inProcess as any);
      const plugin = await loadRefused(fallBack);

      await Promise.all([
        plugin.createNodes![1](['a/config.js'], ctx),
        plugin.createNodes![1](['b/config.js'], ctx),
      ]);

      expect(fallBack).toHaveBeenCalledTimes(1);
    });

    it('runs a cached createNodes here before a hook that reads its state', async () => {
      vi.spyOn(CreateNodesCache.prototype, 'lookup').mockResolvedValue([]);
      const plugin = await loadRefused(async () => inProcess as any);

      await plugin.createNodes![1](['a/config.js'], ctx);
      await plugin.createDependencies!(ctx);

      expect(inProcess.createNodes[1]).toHaveBeenCalledWith(
        ['a/config.js'],
        ctx
      );
    });

    it('runs createNodes here when the worker that ran it cannot be replaced', async () => {
      const plugin = await loadPlugin({ hasCreateDependencies: true });
      (plugin as any).fallBack = async () => inProcess;
      vi.spyOn(plugin as any, 'sendRequest').mockResolvedValue({
        success: true,
        result: [],
        envReads: noEnv,
      });
      await plugin.createNodes![1](['a/config.js'], ctx);
      vi.spyOn(plugin as any, 'ensureAlive').mockRejectedValue(refusal);

      expect(await plugin.createDependencies!(ctx)).toEqual(['dependency']);

      expect(inProcess.createNodes[1]).toHaveBeenCalledWith(
        ['a/config.js'],
        ctx
      );
    });

    it('still runs createDependencies here when the newer createNodes fails', async () => {
      const older = ['older/config.js'];
      const newer = ['newer/config.js'];
      const broken = new Error('broken config');
      let answerLookup: (hit: null) => void;
      vi.spyOn(CreateNodesCache.prototype, 'lookup').mockImplementation(
        (files) =>
          files === older
            ? new Promise((r) => (answerLookup = r))
            : Promise.resolve(null)
      );
      inProcess.createNodes[1].mockImplementation(async (files) => {
        if (files === newer) throw broken;
        return ['nodes'];
      });
      const plugin = await loadRefused(async () => inProcess as any);

      const olderCall = plugin.createNodes![1](older, { ...ctx });
      await expect(plugin.createNodes![1](newer, { ...ctx })).rejects.toBe(
        broken
      );
      answerLookup!(null);
      await olderCall;

      expect(await plugin.createDependencies!(ctx)).toEqual(['dependency']);
      expect(inProcess.createNodes[1].mock.calls.map(([f]) => f)).toEqual([
        newer,
        older,
        newer,
      ]);
    });

    it('gives createDependencies the newer state when an older createNodes runs here last', async () => {
      const newer = ['newer/config.js'];
      vi.spyOn(CreateNodesCache.prototype, 'lookup').mockImplementation(
        async (files) => (files === newer ? [] : null)
      );
      let loaded: (plugin: any) => void;
      const fallBack = vi.fn(() => new Promise<any>((r) => (loaded = r)));
      const plugin = await loadRefused(fallBack);

      const older = plugin.createNodes![1](['older/config.js'], { ...ctx });
      await vi.waitFor(() => expect(fallBack).toHaveBeenCalled());
      await plugin.createNodes![1](newer, { ...ctx });
      loaded!(inProcess);
      await older;
      await plugin.createDependencies!(ctx);

      expect(inProcess.createNodes[1].mock.calls.map(([f]) => f)).toEqual([
        ['older/config.js'],
        newer,
      ]);
    });

    it('runs createDependencies here after the createNodes that its worker failed', async () => {
      const plugin = await loadPlugin({ hasCreateDependencies: true });
      (plugin as any).fallBack = async () => inProcess;
      const broken = new Error('broken build.gradle');
      vi.spyOn(plugin as any, 'sendRequest').mockResolvedValue({
        success: false,
        error: broken,
      });
      inProcess.createNodes[1].mockRejectedValue(broken);
      await expect(plugin.createNodes![1](['a/config.js'], ctx)).rejects.toBe(
        broken
      );
      vi.spyOn(plugin as any, 'ensureAlive').mockRejectedValue(refusal);

      expect(await plugin.createDependencies!(ctx)).toEqual(['dependency']);
    });

    it('leaves a cached createNodes alone before a standalone hook', async () => {
      vi.spyOn(CreateNodesCache.prototype, 'lookup').mockResolvedValue([]);
      const plugin = await loadRefused(async () => inProcess as any, {
        standaloneDependencies: true,
      });

      await plugin.createNodes![1](['a/config.js'], ctx);
      await plugin.createDependencies!(ctx);

      expect(inProcess.createNodes[1]).not.toHaveBeenCalled();
    });

    it('fails the hook when the failure is not worth falling back for', async () => {
      const plugin = await loadRefused(async (reason) => {
        throw reason;
      });

      await expect(
        plugin.createNodes![1](['a/config.js'], ctx)
      ).rejects.toThrow(refusal);
    });
  });

  describe('a createMetadata call', () => {
    const call = async (plugin: IsolatedPlugin) => {
      vi.spyOn(plugin as any, 'sendRequest').mockResolvedValue({
        success: true,
        metadata: {},
        envReads: noEnv,
      });
      return plugin.createMetadata!(
        { nodes: {}, dependencies: {} } as any,
        {
          nxJsonConfiguration: {},
          workspaceRoot: '/root',
        } as any
      );
    };

    it('is cached for a plugin with no other graph hooks', async () => {
      const plugin = await loadPlugin({
        createNodesPattern: undefined,
        hasCreateMetadata: true,
      });
      mocks.metadataLookup.mockResolvedValue(null);
      mocks.metadataStore.mockResolvedValue(true);

      await call(plugin);

      expect(mocks.metadataLookup).toHaveBeenCalled();
      expect(mocks.metadataStore).toHaveBeenCalled();
    });

    it('is cached, without replaying createNodes, when it is declared standalone', async () => {
      vi.spyOn(CreateNodesCache.prototype, 'lookup').mockResolvedValue([]);
      const plugin = await loadPlugin({
        hasCreateMetadata: true,
        standaloneMetadata: true,
      });
      const ctx = { nxJsonConfiguration: {}, workspaceRoot: '/root' } as any;
      await plugin.createNodes![1](['a/config.js'], ctx);
      mocks.metadataLookup.mockResolvedValue(null);
      mocks.metadataStore.mockResolvedValue(true);

      await call(plugin);

      expect(mocks.metadataStore).toHaveBeenCalled();
      expect(
        (plugin as any).sendRequest.mock.calls.map(([type]) => type)
      ).toEqual(['createMetadata']);
    });

    it('is not cached for a plugin whose earlier graph hooks can leave it state', async () => {
      const plugin = await loadPlugin({
        hasCreateDependencies: true,
        hasCreateMetadata: true,
      });
      // A graph build enters the phase at its first hook.
      (plugin as any).lifecycle.enterHook('createNodes');

      await call(plugin);
      await (plugin as any).recording;

      expect(mocks.metadataLookup).not.toHaveBeenCalled();
      expect(mocks.metadataStore).not.toHaveBeenCalled();
    });

    it('replays a cached createNodes first', async () => {
      vi.spyOn(CreateNodesCache.prototype, 'lookup').mockResolvedValue([]);
      const plugin = await loadPlugin({ hasCreateMetadata: true });
      const ctx = { nxJsonConfiguration: {}, workspaceRoot: '/root' } as any;
      await plugin.createNodes![1](['a/config.js'], ctx);

      await call(plugin);

      expect(
        (plugin as any).sendRequest.mock.calls.map(([type]) => type)
      ).toEqual(['createNodes', 'createMetadata']);
    });
  });
  describe('an environment change', () => {
    const switchEnv = (value: string) =>
      applyDaemonEnvFromClient({ ...process.env, PLUGIN_CACHE_SPEC: value });
    const call = (plugin: IsolatedPlugin) =>
      plugin.createNodes![1](['a/config.js'], {
        nxJsonConfiguration: {},
        workspaceRoot: '/root',
      } as any);
    const answer = { success: true, result: [], envReads: noEnv };

    beforeEach(() => {
      mocks.evaluationStore.mockResolvedValue(true);
    });
    afterEach(() => {
      delete process.env.PLUGIN_CACHE_SPEC;
    });

    it('does not store a call the daemon env changed during', async () => {
      const plugin = await loadPlugin();
      vi.spyOn(plugin as any, 'sendRequest').mockImplementation(async () => {
        switchEnv('during');
        return answer;
      });

      await call(plugin);
      await (plugin as any).recording;

      expect(mocks.evaluationStore).not.toHaveBeenCalled();
    });

    it('does not store a call the daemon env changed during and back', async () => {
      switchEnv('before');
      const plugin = await loadPlugin();
      vi.spyOn(plugin as any, 'sendRequest').mockImplementation(async () => {
        switchEnv('during');
        switchEnv('before');
        return answer;
      });

      await call(plugin);
      await (plugin as any).recording;

      expect(mocks.evaluationStore).not.toHaveBeenCalled();
    });

    /** Loads the plugin with its real start, restart and shutdown, on a fake worker. */
    async function loadWithWorker(onLoad: Array<() => void> = []) {
      startWorker();
      vi.mocked(IsolatedPlugin.prototype.shutdown).mockRestore();
      const load = vi
        .spyOn(IsolatedPlugin.prototype as any, 'sendLoadMessage')
        .mockImplementation(async function (this: any) {
          onLoad[load.mock.calls.length - 1]?.();
          this._alive = true;
          return {
            name: 'test-plugin',
            createNodesPattern: '**/config.js',
            envReads: noEnv,
          };
        });
      const plugin = await IsolatedPlugin.load('test-plugin', '/root');
      const send = vi
        .spyOn(plugin as any, 'sendRequest')
        .mockResolvedValue(answer);
      return { plugin, load, send };
    }

    it.each([
      ['a first entry before any other call', false, 0],
      ['a first entry after a stored call', false, 1],
      ['a call that carries inputs forward', true, 1],
    ])(
      'stores %s from a new worker once the env changed',
      async (_, carry, callsBefore) => {
        const { plugin, load } = await loadWithWorker();
        mocks.carry = carry;
        for (let i = 0; i < callsBefore; i++) await call(plugin);
        expect(load).toHaveBeenCalledTimes(1);

        switchEnv('changed');
        await plugin.setWorkerEnv({ PLUGIN_CACHE_SPEC: 'changed' });
        mocks.evaluationStore.mockClear();
        await call(plugin);

        expect(load).toHaveBeenCalledTimes(2);
        expect(mocks.evaluationStore).toHaveBeenCalledTimes(1);

        await call(plugin);
        expect(load).toHaveBeenCalledTimes(2);
      }
    );

    it.each(['before', 'during'])(
      'does not store a call when the env changed as its new worker loaded and reached it %s the call',
      async (reached) => {
        let plugin: IsolatedPlugin;
        const forward = () =>
          void plugin.setWorkerEnv({ PLUGIN_CACHE_SPEC: 'second' });
        const loaded = await loadWithWorker([
          () => {},
          () => {
            switchEnv('second');
            if (reached === 'before') forward();
          },
        ]);
        plugin = loaded.plugin;
        const { load, send } = loaded;
        switchEnv('first');
        await plugin.setWorkerEnv({ PLUGIN_CACHE_SPEC: 'first' });
        send.mockImplementation(async (type) => {
          if (type === 'createNodes' && reached === 'during') forward();
          return answer;
        });

        await call(plugin);

        expect(load).toHaveBeenCalledTimes(2);
        expect(send).toHaveBeenCalledWith('setWorkerEnv', {
          PLUGIN_CACHE_SPEC: 'second',
        });
        await (plugin as any).recording;
        expect(mocks.evaluationStore).not.toHaveBeenCalled();

        send.mockResolvedValue(answer);
        await call(plugin);
        expect(load).toHaveBeenCalledTimes(3);
        expect(mocks.evaluationStore).toHaveBeenCalledTimes(1);
      }
    );

    it('does not trace a call when it cannot replace a worker with an old env', async () => {
      const plugin = await loadPlugin();
      const send = vi
        .spyOn(plugin as any, 'sendRequest')
        .mockResolvedValue(answer);
      switchEnv('changed');
      (plugin as any)._alive = true;
      await plugin.setWorkerEnv({ PLUGIN_CACHE_SPEC: 'changed' });
      (plugin as any).pendingCount = 1;

      await call(plugin);
      await (plugin as any).recording;

      expect(send).toHaveBeenLastCalledWith(
        'createNodes',
        expect.objectContaining({ traceId: undefined })
      );
      expect(mocks.evaluationStore).not.toHaveBeenCalled();
    });

    it('does not store a call when the env changes while its trace is read', async () => {
      mocks.carry = false;
      const plugin = await loadPlugin();
      vi.spyOn(plugin as any, 'sendRequest').mockResolvedValue(answer);
      let arrive!: () => void;
      mocks.traceArrives = new Promise((resolve) => (arrive = resolve));

      await call(plugin);
      switchEnv('after the answer');
      arrive();
      mocks.traceArrives = undefined;
      await (plugin as any).recording;

      expect(mocks.evaluationStore).not.toHaveBeenCalled();
      expect(mocks.recordUnstored).not.toHaveBeenCalled();
    });

    it('does not store a load the daemon env changed during', async () => {
      startWorker();
      vi.spyOn(
        IsolatedPlugin.prototype as any,
        'sendLoadMessage'
      ).mockImplementation(async () => {
        switchEnv('during load');
        return { name: 'test-plugin', envReads: noEnv };
      });

      const plugin = await IsolatedPlugin.load('test-plugin', '/root');
      (plugin as any).flushLoadStore();
      await new Promise(setImmediate);

      expect(mocks.loadStore).not.toHaveBeenCalled();
    });
  });
});
