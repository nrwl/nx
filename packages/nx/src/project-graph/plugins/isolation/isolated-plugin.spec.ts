import { EventEmitter } from 'events';
import { PassThrough } from 'stream';
import { SOCKET_REFUSED_EXIT_CODE } from '../../../utils/socket-refused-exit-code';
import { waitForSocketConnection } from '../../../utils/wait-for-socket-connection';
import {
  connectToWorker,
  describeWorkerExit,
  getPluginWorkerSocketId,
  getRefusedSocketOperation,
  isPluginWorkerSocketRefusal,
  IsolatedPlugin,
  LoadResultPayload,
} from './isolated-plugin';

// We need to mock the dependencies before importing the class
vi.mock('../../../daemon/socket-utils', () => ({
  getPluginOsSocketPath: vi.fn(() => '/mock/socket/path'),
}));

vi.mock('../../../utils/installation-directory', () => ({
  getNxRequirePaths: vi.fn(() => ['/mock/require/path']),
}));

vi.mock('../../../utils/wait-for-socket-connection', () => ({
  waitForSocketConnection: vi.fn(),
}));

vi.mock('../resolve-plugin', () => ({
  resolveNxPlugin: vi.fn().mockResolvedValue({
    name: 'test-plugin',
    pluginPath: '/mock/plugin/path',
    shouldRegisterTSTranspiler: false,
  }),
}));

describe('IsolatedPlugin', () => {
  describe('plugin worker socket ids', () => {
    const initialWorkerCount = global.nxPluginWorkerCount;

    beforeEach(() => {
      global.nxPluginWorkerCount = 0;
    });

    afterAll(() => {
      global.nxPluginWorkerCount = initialWorkerCount;
    });

    it('combines the pid, a monotonic counter, and eight random hex characters', () => {
      expect(getPluginWorkerSocketId()).toMatch(
        new RegExp(`^${process.pid}-0-[0-9a-f]{8}$`)
      );
      expect(getPluginWorkerSocketId()).toMatch(
        new RegExp(`^${process.pid}-1-[0-9a-f]{8}$`)
      );
    });

    it('draws the tail fresh each time rather than deriving it', () => {
      // The shape above is satisfied by any constant and by a hash of the
      // workspace root — which is exactly the determinism this replaced, so
      // without this the fix can be reverted with the suite green. On Windows
      // the name is the only barrier there is.
      const tails = new Set(
        Array.from({ length: 16 }, () => {
          const parts = getPluginWorkerSocketId().split('-');
          return parts[parts.length - 1];
        })
      );

      expect(tails.size).toBeGreaterThan(1);
    });
  });

  // Helper to create a mock load result
  function createLoadResult(
    hooks: Partial<{
      createNodesPattern: string;
      hasCreateDependencies: boolean;
      hasCreateMetadata: boolean;
      hasPreTasksExecution: boolean;
      hasPostTasksExecution: boolean;
    }>
  ): LoadResultPayload {
    return {
      name: 'test-plugin',
      createNodesPattern: hooks.createNodesPattern ?? '',
      hasCreateDependencies: hooks.hasCreateDependencies ?? false,
      hasProcessProjectGraph: false,
      hasCreateMetadata: hooks.hasCreateMetadata ?? false,
      hasPreTasksExecution: hooks.hasPreTasksExecution ?? false,
      hasPostTasksExecution: hooks.hasPostTasksExecution ?? false,
      success: true,
    };
  }

  /**
   * Creates an IsolatedPlugin instance with mocked internal methods.
   * This allows testing lifecycle behavior without spawning real workers.
   */
  function createTestPlugin(loadResult: LoadResultPayload) {
    // Create a minimal plugin instance using Object.create to bypass constructor
    // Use 'any' to work around TypeScript private property restrictions
    const plugin: any = Object.create(IsolatedPlugin.prototype);

    // Initialize required state
    plugin._alive = true;
    plugin.pendingCount = 0;
    plugin.spawnAndConnectCount = 0;

    // Mock spawnAndConnect
    const spawnAndConnect = vi.fn().mockImplementation(async () => {
      plugin._alive = true;
      plugin.spawnAndConnectCount++;
      return loadResult;
    });
    plugin.spawnAndConnect = spawnAndConnect;

    // Mock shutdown
    const shutdown = vi.fn().mockImplementation(async () => {
      plugin._alive = false;
    });
    plugin.shutdown = shutdown;
    plugin.shutdownAfterOutput = shutdown;

    // Mock sendRequest to return success by default
    const sendRequest = vi.fn().mockImplementation((type: string) => {
      switch (type) {
        case 'createNodes':
          return { success: true, result: [] };
        case 'createDependencies':
          return { success: true, dependencies: [] };
        case 'createMetadata':
          return { success: true, metadata: {} };
        case 'preTasksExecution':
          return { success: true, mutations: {} };
        case 'postTasksExecution':
          return { success: true };
        default:
          return { success: false, error: new Error(`Unknown type: ${type}`) };
      }
    });
    plugin.sendRequest = sendRequest;

    // Set up the plugin by calling setupHooks
    plugin.name = loadResult.name;
    plugin.setupHooks(loadResult);

    return {
      plugin,
      spawnAndConnect,
      shutdown,
      sendRequest,
    };
  }

  describe('worker exit descriptions', () => {
    it('reports a non-zero exit code', () => {
      expect(describeWorkerExit(1, null)).toBe('(exit code 1)');
    });

    it('reports a zero exit code rather than dropping it as falsy', () => {
      expect(describeWorkerExit(0, null)).toBe('(exit code 0)');
    });

    it('reports the signal when the worker was killed', () => {
      expect(describeWorkerExit(null, 'SIGTERM')).toBe('(killed by SIGTERM)');
    });

    it('calls out SIGKILL as a likely out-of-memory kill', () => {
      expect(describeWorkerExit(null, 'SIGKILL')).toBe(
        '(killed by SIGKILL, commonly an out-of-memory kill)'
      );
    });

    it('prefers the signal when both are present', () => {
      expect(describeWorkerExit(0, 'SIGKILL')).toContain('SIGKILL');
    });

    it('says so when neither is reported', () => {
      expect(describeWorkerExit(null, null)).toBe(
        '(no exit code or signal reported)'
      );
    });
  });

  describe('settling pending requests when a worker is lost', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    function testPlugin(pendingRequests = 2) {
      const plugin: any = Object.create(IsolatedPlugin.prototype);
      plugin.name = 'test-plugin';
      plugin._alive = true;
      plugin.responseHandlers = new Map();
      const errors: Error[] = [];
      for (let tx = 0; tx < pendingRequests; tx++) {
        plugin.responseHandlers.set(String(tx), {
          onMessage: vi.fn(),
          onError: (e: Error) => errors.push(e),
        });
      }
      return { plugin, errors };
    }

    it('hands the caller-supplied error to every pending request', () => {
      const { plugin, errors } = testPlugin();

      plugin.failPendingRequests(new Error('worker sent something unreadable'));

      expect(errors.map((e) => e.message)).toEqual([
        'worker sent something unreadable',
        'worker sent something unreadable',
      ]);
      expect(plugin.responseHandlers.size).toBe(0);
    });

    it('takes the worker out of service without settling anything', () => {
      const { plugin, errors } = testPlugin();
      plugin._connectPromise = Promise.resolve();

      plugin.markUnusable();

      expect(plugin._alive).toBe(false);
      expect(plugin._connectPromise).toBeNull();
      expect(errors).toEqual([]);
      expect(plugin.responseHandlers.size).toBe(2);
    });

    it('unpipes the worker streams so the host stops mirroring a dead worker', () => {
      const { plugin } = testPlugin();
      const stdout = { unpipe: vi.fn() };
      const stderr = { unpipe: vi.fn() };
      plugin.worker = { stdout, stderr };

      plugin.markUnusable();

      expect(stdout.unpipe).toHaveBeenCalledWith(process.stdout);
      expect(stderr.unpipe).toHaveBeenCalledWith(process.stderr);
    });

    it('survives a worker that is already gone', () => {
      const { plugin } = testPlugin();
      plugin.worker = null;

      expect(() => plugin.markUnusable()).not.toThrow();
      expect(plugin._alive).toBe(false);
    });

    it('logs a framing failure when there are no pending requests', () => {
      const { plugin } = testPlugin(0);
      const socket = { destroy: vi.fn() };
      const consoleError = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      plugin.handleFramingFailure(socket, new Error('stream is out of sync'));

      expect(socket.destroy).toHaveBeenCalled();
      expect(consoleError).toHaveBeenCalledWith(
        'Plugin worker "test-plugin" sent a message the host could not read, ' +
          'so its connection was dropped. stream is out of sync'
      );
    });

    it('routes a framing failure to pending requests without logging it twice', () => {
      const { plugin, errors } = testPlugin();
      const socket = { destroy: vi.fn() };
      const consoleError = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      plugin.handleFramingFailure(socket, new Error('stream is out of sync'));

      expect(errors.map((error) => error.message)).toEqual([
        'Plugin worker "test-plugin" sent a message the host could not read, so its connection was dropped. stream is out of sync',
        'Plugin worker "test-plugin" sent a message the host could not read, so its connection was dropped. stream is out of sync',
      ]);
      expect(consoleError).not.toHaveBeenCalled();
    });
  });

  describe('reporting a worker that dies before connecting', () => {
    afterEach(() => {
      vi.mocked(waitForSocketConnection).mockReset();
    });

    // The worker exits while connectToWorker is still polling, which is the
    // only window in which this message is produced.
    function workerExitingDuringConnect(
      code: number | null,
      signal: NodeJS.Signals | null
    ) {
      const worker = new EventEmitter() as any;
      worker.pid = 4242;
      vi.mocked(waitForSocketConnection).mockImplementation(async () => {
        worker.emit('exit', code, signal);
        return null;
      });
      return worker;
    }

    it('names the signal rather than reporting a null exit code', async () => {
      const worker = workerExitingDuringConnect(null, 'SIGKILL');

      await expect(
        connectToWorker(worker, '/mock/socket/path', 'test-plugin')
      ).rejects.toThrow(
        'Plugin worker for "test-plugin" exited (killed by SIGKILL, commonly an out-of-memory kill) before the connection was established.'
      );
    });

    it('reports an exit code when there is no signal', async () => {
      const worker = workerExitingDuringConnect(1, null);

      await expect(
        connectToWorker(worker, '/mock/socket/path', 'test-plugin')
      ).rejects.toThrow(
        'Plugin worker for "test-plugin" exited (exit code 1) before the connection was established.'
      );
    });

    // The refusal branch keys off the code alone, so widening the handler to
    // take a signal must not stop a refusal being recognized as one.
    it('still recognizes a socket refusal once the signal is threaded through', async () => {
      const worker = workerExitingDuringConnect(SOCKET_REFUSED_EXIT_CODE, null);

      await expect(
        connectToWorker(worker, '/mock/socket/path', 'test-plugin')
      ).rejects.toSatisfy(isPluginWorkerSocketRefusal);
    });

    it('does not treat a signal kill as a socket refusal', async () => {
      const worker = workerExitingDuringConnect(null, 'SIGKILL');

      await expect(
        connectToWorker(worker, '/mock/socket/path', 'test-plugin')
      ).rejects.toSatisfy((error) => !isPluginWorkerSocketRefusal(error));
    });
  });

  describe('a connect the operating system refuses', () => {
    afterEach(() => {
      vi.mocked(waitForSocketConnection).mockReset();
    });

    // A sandbox that allows the worker's bind and refuses the host's connect:
    // ENOENT until the worker listens, then EPERM.
    it('stops polling, stops the worker and reports a refusal', async () => {
      const worker = new EventEmitter() as any;
      worker.kill = vi.fn();
      vi.mocked(waitForSocketConnection).mockImplementation(
        async (socketPath: string, options) => {
          for (const code of ['ENOENT', 'EPERM']) {
            const error = Object.assign(
              new Error(`connect ${code} ${socketPath}`),
              { code }
            );
            if (options?.onConnectError?.(error, socketPath)) {
              return null;
            }
          }
          throw new Error('polled past a refused connect');
        }
      );

      const error = await connectToWorker(
        worker,
        '/mock/socket/path',
        'test-plugin'
      ).catch((e) => e);

      expect(getRefusedSocketOperation(error)).toBe('connect');
      expect(error.message).toContain('connect EPERM /mock/socket/path');
      expect(error.message).toContain('connect to its unix socket');
      expect(error.message).not.toContain('NX_SOCKET_DIR');
      expect(worker.kill).toHaveBeenCalled();
    });
  });

  describe('a load that fails', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('puts the worker down instead of leaving it loading', async () => {
      const shutdown = vi.spyOn(IsolatedPlugin.prototype as any, 'shutdown');
      vi.spyOn(
        IsolatedPlugin.prototype as any,
        'spawnAndConnect'
      ).mockRejectedValue(new Error('Loading "test-plugin" timed out'));

      await expect(IsolatedPlugin.load('test-plugin', '/root')).rejects.toThrow(
        'timed out'
      );

      expect(shutdown).toHaveBeenCalled();
    });

    it('ends the socket of a worker that never answered a load', () => {
      const plugin: any = Object.create(IsolatedPlugin.prototype);
      const socket = { end: vi.fn() };
      // What a load timeout leaves behind: connected, never alive.
      plugin._alive = false;
      plugin.worker = null;
      plugin.socket = socket;

      plugin.shutdown();

      expect(socket.end).toHaveBeenCalled();
    });
  });

  describe('worker output when a worker shuts down', () => {
    // The real shutdown, on a worker whose exit the test reports by hand.
    function createTestPluginWithWorker(loadResult: LoadResultPayload) {
      const { plugin, sendRequest, spawnAndConnect } =
        createTestPlugin(loadResult);
      delete plugin.shutdown;
      delete plugin.shutdownAfterOutput;
      const worker = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      });
      const socket = { destroy: vi.fn(), end: vi.fn() };
      plugin.worker = worker;
      plugin.socket = socket;
      return { plugin, sendRequest, spawnAndConnect, worker, socket };
    }

    const nextTurn = () => new Promise((resolve) => setImmediate(resolve));

    async function withPlatform(
      platform: NodeJS.Platform,
      fn: () => Promise<void>
    ) {
      const original = process.platform;
      Object.defineProperty(process, 'platform', { value: platform });
      try {
        await fn();
      } finally {
        Object.defineProperty(process, 'platform', { value: original });
      }
    }

    it('holds the last hook open until the worker stdio has closed', async () => {
      const { plugin, worker } = createTestPluginWithWorker(
        createLoadResult({ createNodesPattern: '**/*.json' })
      );
      const returned = vi.fn();

      const call = plugin.createNodes![1]([], {} as any).then(returned);
      await nextTurn();

      expect(plugin._alive).toBe(false);
      expect(returned).not.toHaveBeenCalled();
      expect(worker.stdout.destroyed).toBe(false);

      worker.emit('exit', 0, null);
      await nextTurn();
      expect(returned).not.toHaveBeenCalled();

      worker.emit('close', 0, null);
      await call;
      expect(worker.stdout.destroyed).toBe(true);
      expect(worker.stderr.destroyed).toBe(true);
    });

    it('destroys the socket on Windows, where ending it delays the worker', async () => {
      await withPlatform('win32', async () => {
        const { plugin, worker, socket } = createTestPluginWithWorker(
          createLoadResult({ createNodesPattern: '**/*.json' })
        );

        const call = plugin.createNodes![1]([], {} as any);
        await nextTurn();
        worker.emit('close', 0, null);
        await call;

        expect(socket.destroy).toHaveBeenCalled();
        expect(socket.end).not.toHaveBeenCalled();
      });
    });

    it('ends the socket on other platforms', async () => {
      await withPlatform('linux', async () => {
        const { plugin, worker, socket } = createTestPluginWithWorker(
          createLoadResult({ createNodesPattern: '**/*.json' })
        );

        const call = plugin.createNodes![1]([], {} as any);
        await nextTurn();
        worker.emit('close', 0, null);
        await call;

        expect(socket.end).toHaveBeenCalled();
        expect(socket.destroy).not.toHaveBeenCalled();
      });
    });

    describe('with a worker that does not exit', () => {
      beforeEach(() => {
        vi.useFakeTimers();
      });

      afterEach(() => {
        vi.useRealTimers();
      });

      it('returns from the last hook after 5 seconds', async () => {
        const { plugin, worker } = createTestPluginWithWorker(
          createLoadResult({ createNodesPattern: '**/*.json' })
        );
        const returned = vi.fn();

        plugin.createNodes![1]([], {} as any).then(returned);
        await vi.advanceTimersByTimeAsync(4999);
        expect(returned).not.toHaveBeenCalled();
        expect(worker.stdout.destroyed).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        expect(returned).toHaveBeenCalled();
        expect(worker.stdout.destroyed).toBe(true);
        expect(worker.stderr.destroyed).toBe(true);
      });

      it('leaves no timer behind once the worker stdio has closed', async () => {
        const { plugin, worker } = createTestPluginWithWorker(
          createLoadResult({ createNodesPattern: '**/*.json' })
        );

        const call = plugin.createNodes![1]([], {} as any);
        await vi.advanceTimersByTimeAsync(0);
        expect(vi.getTimerCount()).toBe(1);

        worker.emit('close', 0, null);
        await call;
        expect(vi.getTimerCount()).toBe(0);
      });
    });

    it('leaves a worker alone that a hook call started during the wait', async () => {
      const loadResult = createLoadResult({ createNodesPattern: '**/*.json' });
      const { plugin, sendRequest, spawnAndConnect, worker } =
        createTestPluginWithWorker(loadResult);
      const nextWorker = { stdout: new PassThrough() };
      spawnAndConnect.mockImplementation(async () => {
        plugin._alive = true;
        plugin.worker = nextWorker;
        plugin.socket = { destroy: vi.fn(), end: vi.fn() };
        return loadResult;
      });

      const call = plugin.createNodes![1]([], {} as any);
      await nextTurn();
      // A second call, still waiting for its result when the first one returns.
      sendRequest.mockReturnValue(new Promise(() => {}));
      plugin.createNodes![1]([], {} as any);
      await nextTurn();

      worker.emit('close', 0, null);
      await call;

      expect(plugin.worker).toBe(nextWorker);
      expect(plugin._alive).toBe(true);
      expect(nextWorker.stdout.destroyed).toBe(false);
    });

    it('does not wait for a worker that was lost during the hook', async () => {
      const { plugin, sendRequest, worker, socket } =
        createTestPluginWithWorker(
          createLoadResult({ createNodesPattern: '**/*.json' })
        );
      // What the worker's exit handler leaves behind.
      sendRequest.mockImplementation(() => {
        plugin._alive = false;
        return { success: true, result: [] };
      });

      const returned = vi.fn();
      plugin.createNodes![1]([], {} as any).then(returned);
      await nextTurn();

      expect(returned).toHaveBeenCalled();
      expect(socket.end).toHaveBeenCalled();
      expect(worker.stdout.destroyed).toBe(true);
    });

    it('destroys the worker streams at once on a plain shutdown', () => {
      const { plugin, worker, socket } = createTestPluginWithWorker(
        createLoadResult({ createNodesPattern: '**/*.json' })
      );
      const exitHandler = vi.fn();
      worker.on('exit', exitHandler);
      plugin.exitHandler = exitHandler;
      const unpipeStdout = vi.spyOn(worker.stdout, 'unpipe');
      const unpipeStderr = vi.spyOn(worker.stderr, 'unpipe');

      plugin.shutdown();

      expect(worker.listenerCount('exit')).toBe(0);
      expect(unpipeStdout).toHaveBeenCalledWith(process.stdout);
      expect(unpipeStderr).toHaveBeenCalledWith(process.stderr);
      expect(worker.stdout.destroyed).toBe(true);
      expect(worker.stderr.destroyed).toBe(true);
      expect(socket.end).toHaveBeenCalled();
      expect(socket.destroy).not.toHaveBeenCalled();
    });
  });

  describe('lifecycle integration', () => {
    it('should shutdown after single-hook plugin completes', async () => {
      const { plugin, shutdown } = createTestPlugin(
        createLoadResult({ createNodesPattern: '**/*.json' })
      );

      await plugin.createNodes![1]([], {} as any);

      expect(shutdown).toHaveBeenCalled();
    });

    it('should not shutdown after first hook if more hooks in phase', async () => {
      const { plugin, shutdown } = createTestPlugin(
        createLoadResult({
          createNodesPattern: '**/*.json',
          hasCreateDependencies: true,
        })
      );

      await plugin.createNodes![1]([], {} as any);

      expect(shutdown).not.toHaveBeenCalled();
    });

    it('should shutdown after last hook in phase when no later phases', async () => {
      const { plugin, shutdown } = createTestPlugin(
        createLoadResult({
          createNodesPattern: '**/*.json',
          hasCreateDependencies: true,
        })
      );

      await plugin.createNodes![1]([], {} as any);
      await plugin.createDependencies!({} as any);

      expect(shutdown).toHaveBeenCalledTimes(1);
    });

    it('should not shutdown after graph phase if task hooks exist', async () => {
      const { plugin, shutdown } = createTestPlugin(
        createLoadResult({
          createNodesPattern: '**/*.json',
          hasPostTasksExecution: true,
        })
      );

      await plugin.createNodes![1]([], {} as any);

      expect(shutdown).not.toHaveBeenCalled();
    });

    it('should shutdown immediately if no graph phase hooks', () => {
      const { shutdown } = createTestPlugin(
        createLoadResult({ hasPostTasksExecution: true })
      );

      // setupHooks should have called shutdown immediately
      expect(shutdown).toHaveBeenCalled();
    });
  });

  describe('environment updates during worker restart', () => {
    it('forwards an update to a worker whose restart is still connecting', async () => {
      const loadResult = createLoadResult({
        createNodesPattern: '**/*.json',
        hasCreateDependencies: true,
      });
      const { plugin, spawnAndConnect, sendRequest } =
        createTestPlugin(loadResult);
      await plugin.shutdown();

      let finishConnecting: () => void;
      spawnAndConnect.mockImplementation(
        () =>
          new Promise((resolve) => {
            finishConnecting = () => {
              plugin._alive = true;
              resolve(loadResult);
            };
          })
      );
      sendRequest.mockImplementation((type: string) =>
        type === 'setWorkerEnv'
          ? { success: true }
          : { success: true, result: [] }
      );

      const hook = plugin.createNodes[1]([], {});
      const env = { BASE_URL: 'http://localhost:4301' };
      const update = plugin.setWorkerEnv(env);
      expect(sendRequest).not.toHaveBeenCalled();

      finishConnecting();
      await Promise.all([hook, update]);

      expect(spawnAndConnect).toHaveBeenCalledTimes(1);
      expect(sendRequest).toHaveBeenCalledWith('setWorkerEnv', env);
    });

    it('does not start a stopped worker just to update its environment', async () => {
      const { plugin, spawnAndConnect, sendRequest } = createTestPlugin(
        createLoadResult({ createNodesPattern: '**/*.json' })
      );
      await plugin.shutdown();

      await plugin.setWorkerEnv({ BASE_URL: 'http://localhost:4301' });

      expect(spawnAndConnect).not.toHaveBeenCalled();
      expect(sendRequest).not.toHaveBeenCalled();
    });
  });

  describe('restart on hook call after shutdown', () => {
    it('should restart worker when calling hook after shutdown', async () => {
      const { plugin, spawnAndConnect, shutdown } = createTestPlugin(
        createLoadResult({ hasPostTasksExecution: true })
      );

      // Plugin was shutdown immediately (post-task only)
      expect(shutdown).toHaveBeenCalledTimes(1);
      expect(plugin._alive).toBe(false);

      // Now call postTasksExecution - should restart first
      await plugin.postTasksExecution!({} as any);

      // Should have restarted
      expect(spawnAndConnect).toHaveBeenCalled();
      expect(plugin.spawnAndConnectCount).toBe(1);
    });

    it('should not restart if already alive', async () => {
      const { plugin } = createTestPlugin(
        createLoadResult({ createNodesPattern: '**/*.json' })
      );

      // Plugin is already alive
      expect(plugin._alive).toBe(true);
      const spawnCountBefore = plugin.spawnAndConnectCount;

      await plugin.createNodes![1]([], {} as any);

      // Should not have restarted
      expect(plugin.spawnAndConnectCount).toBe(spawnCountBefore);
    });

    it('should restart before each hook if plugin was shutdown between calls', async () => {
      const { plugin, shutdown } = createTestPlugin(
        createLoadResult({
          hasPreTasksExecution: true,
          hasPostTasksExecution: true,
        })
      );

      // Immediately shutdown (no graph hooks)
      expect(shutdown).toHaveBeenCalledTimes(1);

      // Call preTasksExecution - should restart
      await plugin.preTasksExecution!({} as any);
      expect(plugin.spawnAndConnectCount).toBe(1);

      // Should not shutdown yet (post-task hooks exist)
      expect(shutdown).toHaveBeenCalledTimes(1);

      // Now call postTasksExecution
      await plugin.postTasksExecution!({} as any);

      // Now should shutdown
      expect(shutdown).toHaveBeenCalledTimes(2);
    });

    it('answers empty for hooks a restarted worker no longer offers', async () => {
      const { plugin, spawnAndConnect, sendRequest } = createTestPlugin(
        createLoadResult({
          createNodesPattern: '**/build.gradle',
          hasCreateDependencies: true,
          hasCreateMetadata: true,
          hasPreTasksExecution: true,
          hasPostTasksExecution: true,
        })
      );
      await plugin.shutdown();

      // e.g. NX_GRADLE_DISABLE=true reached the daemon before the respawn
      spawnAndConnect.mockImplementation(async () => {
        plugin._alive = true;
        return createLoadResult({});
      });

      expect(await plugin.createNodes![1](['build.gradle'], {} as any)).toEqual(
        []
      );
      expect(await plugin.createDependencies!({} as any)).toEqual([]);
      expect(await plugin.createMetadata!({} as any, {} as any)).toEqual({});
      expect(await plugin.preTasksExecution!({} as any)).toEqual({});
      expect(await plugin.postTasksExecution!({} as any)).toBeUndefined();
      expect(sendRequest).not.toHaveBeenCalled();
    });
  });

  describe('a released plugin', () => {
    // Later hooks in the phase, so only the release can shut the worker down.
    const graphHooks = {
      createNodesPattern: '**/*.json',
      hasCreateDependencies: true,
      hasCreateMetadata: true,
    };

    it('answers a straggling call and then puts the worker back down', async () => {
      const { plugin, spawnAndConnect, shutdown } = createTestPlugin(
        createLoadResult(graphHooks)
      );

      plugin.dispose();
      expect(shutdown).toHaveBeenCalledTimes(1);

      // A caller that took this plugin while it was still the current one.
      await plugin.createNodes![1]([], {} as any);

      expect(spawnAndConnect).toHaveBeenCalledTimes(1);
      expect(shutdown).toHaveBeenCalledTimes(2);
      expect(plugin._alive).toBe(false);
    });

    it('keeps the worker up for the rest of the phase while it is still held', async () => {
      const { plugin, shutdown } = createTestPlugin(
        createLoadResult(graphHooks)
      );

      await plugin.createNodes![1]([], {} as any);

      expect(shutdown).not.toHaveBeenCalled();
      expect(plugin._alive).toBe(true);
    });
  });

  describe('concurrent calls', () => {
    it('should handle concurrent calls with ref counting', async () => {
      const { plugin, shutdown, sendRequest } = createTestPlugin(
        createLoadResult({ createNodesPattern: '**/*.json' })
      );

      // Control when sendRequest resolves
      let resolveA: (v: { success: true; result: any[] }) => void;
      let resolveB: (v: { success: true; result: any[] }) => void;
      const promiseA = new Promise<{ success: true; result: any[] }>(
        (r) => (resolveA = r)
      );
      const promiseB = new Promise<{ success: true; result: any[] }>(
        (r) => (resolveB = r)
      );

      let callCount = 0;
      sendRequest.mockImplementation(async () => {
        callCount++;
        return callCount === 1 ? promiseA : promiseB;
      });

      // Start two concurrent calls
      const callA = plugin.createNodes![1]([], {} as any);
      const callB = plugin.createNodes![1]([], {} as any);

      // Complete A first
      resolveA!({ success: true, result: [] });
      await callA;

      // Should NOT shutdown - B is still in progress
      expect(shutdown).not.toHaveBeenCalled();

      // Complete B
      resolveB!({ success: true, result: [] });
      await callB;

      // Now should shutdown
      expect(shutdown).toHaveBeenCalledTimes(1);
    });
  });

  describe('error handling', () => {
    it('should propagate errors from sendRequest', async () => {
      const { plugin, sendRequest } = createTestPlugin(
        createLoadResult({ createNodesPattern: '**/*.json' })
      );

      sendRequest.mockResolvedValue({
        success: false,
        error: new Error('connection lost'),
      });

      await expect(plugin.createNodes![1]([], {} as any)).rejects.toThrow(
        'connection lost'
      );
    });

    it('should still allow shutdown after error', async () => {
      const { plugin, shutdown, sendRequest } = createTestPlugin(
        createLoadResult({ createNodesPattern: '**/*.json' })
      );

      sendRequest.mockResolvedValue({
        success: false,
        error: new Error('test error'),
      });

      await expect(plugin.createNodes![1]([], {} as any)).rejects.toThrow();

      // Shutdown should still be called (lifecycle cleanup happens in finally)
      expect(shutdown).toHaveBeenCalled();
    });
  });

  describe('metadata', () => {
    it('should expose name from load result', () => {
      const { plugin } = createTestPlugin(
        createLoadResult({ createNodesPattern: '**/*.json' })
      );

      expect(plugin.name).toBe('test-plugin');
    });
  });

  describe('all hook types', () => {
    it('should set up createMetadata correctly', async () => {
      const { plugin, sendRequest } = createTestPlugin(
        createLoadResult({ hasCreateMetadata: true })
      );

      const expectedMetadata = { projects: { app: { tags: ['frontend'] } } };
      sendRequest.mockResolvedValue({
        success: true,
        metadata: expectedMetadata,
      });

      expect(plugin.createMetadata).toBeDefined();

      const graph = { nodes: {}, dependencies: {} };
      const context = { workspaceRoot: '/root', nxJsonConfiguration: {} };
      const result = await plugin.createMetadata!(graph as any, context as any);

      expect(result).toBe(expectedMetadata);
      expect(sendRequest).toHaveBeenCalledWith('createMetadata', {
        graph,
        context,
      });
    });

    it('should set up preTasksExecution correctly', async () => {
      const { plugin, sendRequest } = createTestPlugin(
        createLoadResult({ hasPreTasksExecution: true })
      );

      const expectedEnv = { NODE_ENV: 'test' };
      sendRequest.mockResolvedValue({
        success: true,
        mutations: expectedEnv,
      });

      expect(plugin.preTasksExecution).toBeDefined();

      const context = { id: '1', workspaceRoot: '/root' };
      const result = await plugin.preTasksExecution!(context as any);

      expect(result).toBe(expectedEnv);
      expect(sendRequest).toHaveBeenCalledWith('preTasksExecution', {
        context,
      });
    });

    it('should set up postTasksExecution correctly', async () => {
      const loadResult = createLoadResult({
        createNodesPattern: '**/*.json', // Need graph hook to avoid immediate shutdown
        hasPostTasksExecution: true,
      });
      const { plugin, sendRequest } = createTestPlugin(loadResult);

      expect(plugin.postTasksExecution).toBeDefined();

      // First complete the graph phase
      await plugin.createNodes![1]([], {} as any);

      const context = { id: '1', workspaceRoot: '/root', taskResults: {} };
      await plugin.postTasksExecution!(context as any);

      expect(sendRequest).toHaveBeenCalledWith('postTasksExecution', {
        context,
      });
    });
  });

  describe('full lifecycle flow', () => {
    it('should handle post-task-only plugin correctly', async () => {
      const { plugin, shutdown, spawnAndConnect } = createTestPlugin(
        createLoadResult({ hasPostTasksExecution: true })
      );

      // 1. Plugin is shutdown immediately (no graph hooks)
      expect(shutdown).toHaveBeenCalledTimes(1);
      expect(plugin._alive).toBe(false);

      // 2. Later, when postTasksExecution is called, it should restart
      await plugin.postTasksExecution!({} as any);

      expect(spawnAndConnect).toHaveBeenCalled();
      expect(plugin.spawnAndConnectCount).toBe(1);

      // 3. After postTasksExecution completes, shutdown again
      expect(shutdown).toHaveBeenCalledTimes(2);
    });

    it('should handle plugin with all hooks', async () => {
      const { plugin, shutdown } = createTestPlugin(
        createLoadResult({
          createNodesPattern: '**/*.json',
          hasCreateDependencies: true,
          hasCreateMetadata: true,
          hasPreTasksExecution: true,
          hasPostTasksExecution: true,
        })
      );

      // Graph phase
      await plugin.createNodes![1]([], {} as any);
      expect(shutdown).not.toHaveBeenCalled(); // more hooks in phase

      await plugin.createDependencies!({} as any);
      expect(shutdown).not.toHaveBeenCalled(); // more hooks in phase

      await plugin.createMetadata!({} as any, {} as any);
      expect(shutdown).not.toHaveBeenCalled(); // later phases exist

      // Pre-task phase
      await plugin.preTasksExecution!({} as any);
      expect(shutdown).not.toHaveBeenCalled(); // post-task exists

      // Post-task phase
      await plugin.postTasksExecution!({} as any);
      expect(shutdown).toHaveBeenCalledTimes(1); // finally done
    });
  });
});
