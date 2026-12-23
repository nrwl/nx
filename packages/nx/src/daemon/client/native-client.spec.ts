import { ProjectGraphError } from '../../project-graph/error-types';
import { WatcherFailedError } from './ts-client';
import {
  DaemonModeMismatchError,
  VersionMismatchError,
} from './daemon-socket-messenger';
import { NativeDaemonClient } from './native-client';

const binding = {
  glob: vi.fn(),
  processInBackground: vi.fn(),
  getWorkspaceContextFileData: vi.fn(),
  getProjectGraphAndSourceMaps: vi.fn(),
  hashTasks: vi.fn(),
  registerFileWatcher: vi.fn(),
  registerProjectGraphListener: vi.fn(),
  isServerAvailable: vi.fn(),
  startInBackground: vi.fn(),
  stop: vi.fn(),
  reset: vi.fn(),
};

let bindingArgs: unknown[] = [];

const recursion = vi.hoisted(() => ({ error: null as Error | null }));
vi.mock('../../project-graph/prevent-recursion', () => ({
  preventRecursionInGraphConstruction: () => {
    if (recursion.error) {
      throw recursion.error;
    }
  },
}));
const nxBinary = vi.hoisted(() => ({ path: undefined as string | undefined }));
vi.mock(
  '../../native-bindings/native-file-cache-location',
  async (original) => ({
    ...(await original<object>()),
    ensureSecureNativeFileCacheLocation: () => '/native-cache',
  })
);
vi.mock('../../native-bindings', async () => ({
  ...(await vi.importActual('../../native-bindings')),
  nativeExperimentEnabled: () => true,
  get nxBinaryPath() {
    return nxBinary.path;
  },
  NativeDaemonClient: class {
    constructor(...args: unknown[]) {
      bindingArgs = args;
      return binding;
    }
  },
}));

function nativeError({
  message = 'failed',
  ...fields
}: Record<string, unknown>): Error {
  return Object.assign(new Error(message as string), fields);
}

describe('NativeDaemonClient', () => {
  afterEach(() => {
    recursion.error = null;
    nxBinary.path = undefined;
  });

  beforeEach(() => {
    for (const fn of Object.values(binding)) {
      fn.mockReset();
    }
  });

  it.each(['/platform-package/nx', undefined])(
    'starts the Rust daemon only with an nx binary (%s)',
    async (path) => {
      nxBinary.path = path;
      await new NativeDaemonClient().isServerAvailable();
      const [options] = bindingArgs as [{ nativeDaemon?: { binary: string } }];
      expect(options.nativeDaemon?.binary).toBe(path);
    }
  );

  describe('the directory to copy the nx binary to', () => {
    const { platform } = process;

    afterEach(() => {
      Object.defineProperty(process, 'platform', { value: platform });
      vi.unstubAllEnvs();
    });

    it.each([
      ['win32', undefined, '/native-cache'],
      ['win32', 'true', undefined],
      ['linux', undefined, undefined],
    ])(
      'on %s with NX_SKIP_NATIVE_FILE_CACHE=%s',
      async (on, skip, expected) => {
        Object.defineProperty(process, 'platform', { value: on });
        vi.stubEnv('NX_SKIP_NATIVE_FILE_CACHE', skip);
        nxBinary.path = '/platform-package/nx';
        await new NativeDaemonClient().isServerAvailable();
        const [options] = bindingArgs as [
          { nativeDaemon: { copyBinaryTo?: string } },
        ];
        expect(options.nativeDaemon.copyBinaryTo).toBe(expected);
      }
    );
  });

  it('prints the logs the daemon pushes through the console', async () => {
    binding.glob.mockResolvedValue([]);
    await new NativeDaemonClient().glob(['*']);
    const onLog = bindingArgs[2] as (log: {
      level: 'log' | 'warn' | 'error';
      message: string;
    }) => void;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    onLog({ level: 'warn', message: 'careful' });

    expect(warn).toHaveBeenCalledWith('careful');
    warn.mockRestore();
  });

  describe('responses', () => {
    it('returns what the binding returns', async () => {
      binding.glob.mockResolvedValue(['a.ts']);

      await expect(
        new NativeDaemonClient().glob(['*'], ['b'])
      ).resolves.toEqual(['a.ts']);
      expect(binding.glob).toHaveBeenCalledWith(['*'], ['b']);
    });

    it('passes omitted background data on as undefined', async () => {
      binding.processInBackground.mockResolvedValue(null);

      await new NativeDaemonClient().processInBackground('./module', undefined);

      expect(binding.processInBackground).toHaveBeenCalledWith(
        './module',
        undefined
      );
    });

    it('returns a domain object the binding returns', async () => {
      binding.getWorkspaceContextFileData.mockResolvedValue([
        { file: 'a.ts', hash: '1' },
      ]);

      await expect(
        new NativeDaemonClient().getWorkspaceContextFileData()
      ).resolves.toEqual([{ file: 'a.ts', hash: '1' }]);
    });

    it('sends the task graph without the results written onto it', async () => {
      binding.hashTasks.mockResolvedValue([]);
      const task = { id: 'a:build', hash: 'stale' } as any;

      await new NativeDaemonClient().hashTasks(
        {},
        [task],
        { tasks: { 'a:build': task }, dependencies: {} } as any,
        { 'a:build': { A: '1' } },
        '/repo'
      );

      const request = binding.hashTasks.mock.calls[0][0];
      expect(request.tasks[0].hash).toBeUndefined();
      expect(request.taskGraph.tasks['a:build']).toBeDefined();
      expect(request.taskEnvs.envs).toEqual([{ A: '1' }]);
      expect(request.cwd).toBe('/repo');
    });

    it('rejects with the error object the daemon answered with', async () => {
      binding.glob.mockRejectedValue(
        nativeError({
          code: 'DAEMON_ERROR',
          message: 'boom',
          daemonError: { message: 'boom' },
        })
      );

      await expect(new NativeDaemonClient().glob(['*'])).rejects.toEqual({
        message: 'boom',
      });
    });

    it('reports a response it cannot read', async () => {
      binding.glob.mockRejectedValue(
        nativeError({
          code: 'DAEMON_DESERIALIZE',
          message: 'expected value',
          tail: '{nope',
        })
      );

      const error = await new NativeDaemonClient().glob(['*']).catch((e) => e);

      expect(error.message).toContain(
        'Could not deserialize response from Nx daemon.'
      );
      expect(error.message).toContain('{nope');
    });
  });

  describe('errors', () => {
    async function rejection(details: Record<string, unknown>) {
      binding.glob.mockRejectedValue(nativeError(details));
      return new NativeDaemonClient().glob(['*']).catch((e) => e);
    }

    it('rebuilds a version mismatch', async () => {
      expect(
        await rejection({ code: 'DAEMON_VERSION_MISMATCH' })
      ).toBeInstanceOf(VersionMismatchError);
    });

    it('rebuilds a mode mismatch naming the mode the daemon runs in', async () => {
      const error = await rejection({ code: 'DAEMON_MODE_MISMATCH' });

      expect(error).toBeInstanceOf(DaemonModeMismatchError);
      expect(error.message).toContain('NX_NATIVE_EXPERIMENT=false');
    });

    it.each([
      ['DAEMON_CONNECT_REFUSED', true],
      ['DAEMON_CONNECT_RESET', true],
      ['DAEMON_CONNECTION_CLOSED', true],
      ['DAEMON_IO', false],
      ['DAEMON_START_FAILED', false],
    ])('tags %s as transient: %s', async (code, transient) => {
      const error = await rejection({ code, message: 'lost' });

      expect(error.internalDaemonError).toBe(true);
      expect(error.transientDaemonError === true).toBe(transient);
    });

    it('rebuilds a refused connection without tagging it internal', async () => {
      const error = await rejection({
        code: 'DAEMON_CONNECT_PERMISSION_DENIED',
        socketPath: '/s/d.sock',
        detail: 'EACCES',
      });

      expect(error.daemonPermissionError).toBe(true);
      expect(error.internalDaemonError).toBeUndefined();
      expect(error.message).toContain('/s/d.sock');
    });

    it.each([
      ['DAEMON_CONNECT_NOT_FOUND', 'The Daemon Server is not running'],
      [
        'DAEMON_CONNECT_REFUSED',
        'A server instance had not been fully shut down',
      ],
      ['DAEMON_CONNECT_RESET', 'Unable to connect to the daemon process.'],
      ['DAEMON_IO', 'broken pipe'],
      [
        'DAEMON_START_FAILED',
        'Failed to start or connect to the Nx Daemon process.',
      ],
    ])('tags %s as an internal daemon error', async (code, text) => {
      const error = await rejection({
        code,
        message:
          code === 'DAEMON_IO'
            ? 'broken pipe'
            : 'Failed to start or connect to the Nx Daemon process.',
      });

      expect(error.internalDaemonError).toBe(true);
      expect(error.message).toContain(text);
    });

    it('adds the sandbox guidance when the daemon was refused its bind', async () => {
      const refused = await rejection({
        code: 'DAEMON_START_REFUSED_BIND',
        message: 'Failed to start or connect to the Nx Daemon process.',
      });
      const failed = await rejection({
        code: 'DAEMON_START_FAILED',
        message: 'Failed to start or connect to the Nx Daemon process.',
      });

      expect(refused.message).toContain('Nx was denied permission');
      expect(failed.message).not.toContain('Nx was denied permission');
    });

    it('passes through an error that is not from the binding', async () => {
      const original = Object.assign(new Error('not from the binding'), {
        code: 'GenericFailure',
      });
      binding.glob.mockRejectedValue(original);

      await expect(new NativeDaemonClient().glob(['*'])).rejects.toBe(original);
    });
  });

  describe('subscriptions', () => {
    it('forwards each event kind in the shape the TS client uses', async () => {
      let emit: (event: object) => void = () => {};
      const subscription = { unsubscribe: vi.fn() };
      binding.registerProjectGraphListener.mockImplementation(async (cb) => {
        emit = cb;
        return subscription;
      });
      const callback = vi.fn();

      const unregister =
        await new NativeDaemonClient().registerProjectGraphRecomputationListener(
          callback
        );
      emit({ kind: 'data', data: { projectGraph: {} } });
      emit({ kind: 'reconnecting' });
      emit({ kind: 'error', code: 'DAEMON_ERROR', message: 'lost' });
      emit({ kind: 'error', code: 'DAEMON_VERSION_MISMATCH', message: 'x' });
      emit({ kind: 'error', code: 'DAEMON_MODE_MISMATCH', message: 'x' });
      unregister();

      expect(callback.mock.calls[0]).toEqual([null, { projectGraph: {} }]);
      expect(callback.mock.calls[1]).toEqual(['reconnecting', null]);
      expect(callback.mock.calls[2][0]).toEqual(new Error('lost'));
      expect(callback.mock.calls[3][0]).toBeInstanceOf(VersionMismatchError);
      expect(callback.mock.calls[4][0]).toBeInstanceOf(DaemonModeMismatchError);
      expect(subscription.unsubscribe).toHaveBeenCalled();
    });

    it('parses a graph once for every listener and unsubscribes after the last', async () => {
      let emit: (event: object) => void = () => {};
      const subscription = { unsubscribe: vi.fn() };
      binding.registerProjectGraphListener.mockImplementation(async (cb) => {
        emit = cb;
        return subscription;
      });
      const client = new NativeDaemonClient();
      const first = vi.fn();
      const second = vi.fn();

      const unregisterFirst =
        await client.registerProjectGraphRecomputationListener(first);
      const unregisterSecond =
        await client.registerProjectGraphRecomputationListener(second);
      emit({ kind: 'data', data: { projectGraph: {} } });

      expect(binding.registerProjectGraphListener).toHaveBeenCalledTimes(1);
      expect(first.mock.calls[0][1]).toBe(second.mock.calls[0][1]);
      unregisterFirst();
      expect(subscription.unsubscribe).not.toHaveBeenCalled();
      unregisterSecond();
      expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
    });

    it.each(['closed', 'error'])(
      'subscribes again for a listener registered after a %s event',
      async (kind) => {
        const emits: ((event: object) => void)[] = [];
        const subscriptions: { unsubscribe: ReturnType<typeof vi.fn> }[] = [];
        binding.registerProjectGraphListener.mockImplementation(async (cb) => {
          emits.push(cb);
          const subscription = { unsubscribe: vi.fn() };
          subscriptions.push(subscription);
          return subscription;
        });
        const client = new NativeDaemonClient();
        const first = vi.fn();
        const second = vi.fn();

        await client.registerProjectGraphRecomputationListener(first);
        emits[0]({ kind, code: 'DAEMON_ERROR', message: 'gone' });
        const unregisterSecond =
          await client.registerProjectGraphRecomputationListener(second);
        emits[1]({ kind: 'data', data: { projectGraph: {} } });

        expect(binding.registerProjectGraphListener).toHaveBeenCalledTimes(2);
        expect(second).toHaveBeenCalledWith(null, { projectGraph: {} });
        expect(first).toHaveBeenCalledTimes(1);
        unregisterSecond();
        expect(subscriptions[1].unsubscribe).toHaveBeenCalledTimes(1);
        expect(subscriptions[0].unsubscribe).not.toHaveBeenCalled();
      }
    );

    it('keeps the subscription for a callback registered twice until both unregister', async () => {
      const subscription = { unsubscribe: vi.fn() };
      binding.registerProjectGraphListener.mockResolvedValue(subscription);
      const client = new NativeDaemonClient();
      const callback = vi.fn();

      const unregisterFirst =
        await client.registerProjectGraphRecomputationListener(callback);
      const unregisterSecond =
        await client.registerProjectGraphRecomputationListener(callback);
      unregisterFirst();
      expect(subscription.unsubscribe).not.toHaveBeenCalled();
      unregisterSecond();
      expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('registers again after a failed registration', async () => {
      const subscription = { unsubscribe: vi.fn() };
      binding.registerProjectGraphListener
        .mockRejectedValueOnce(new Error('refused'))
        .mockResolvedValueOnce(subscription);
      const client = new NativeDaemonClient();

      await expect(
        client.registerProjectGraphRecomputationListener(vi.fn())
      ).rejects.toThrow('refused');
      (await client.registerProjectGraphRecomputationListener(vi.fn()))();

      expect(subscription.unsubscribe).toHaveBeenCalledTimes(1);
    });

    it('leaves the graph check to Rust and reports a dead watcher', async () => {
      let emit: (event: object) => void = () => {};
      binding.registerFileWatcher.mockImplementation(async (_config, cb) => {
        emit = cb;
        return { unsubscribe: vi.fn() };
      });
      const callback = vi.fn();

      await new NativeDaemonClient().registerFileWatcher(
        { watchProjects: 'all' },
        callback
      );
      emit({ kind: 'watcherFailed', message: 'watcher died' });

      expect(binding.getProjectGraphAndSourceMaps).not.toHaveBeenCalled();
      expect(callback.mock.calls[0][0]).toBeInstanceOf(WatcherFailedError);
    });

    it('refuses a watcher registered while the graph is being built', async () => {
      recursion.error = new Error('graph construction loop');

      await expect(
        new NativeDaemonClient().registerFileWatcher(
          { watchProjects: 'all' },
          vi.fn()
        )
      ).rejects.toThrow('graph construction loop');

      expect(binding.registerFileWatcher).not.toHaveBeenCalled();
    });

    it('rejects a watcher with a ProjectGraphError when the daemon cannot build the graph', async () => {
      binding.registerFileWatcher.mockRejectedValue(
        nativeError({
          code: 'DAEMON_ERROR',
          message: 'graph failed',
          daemonError: {
            name: 'DaemonProjectGraphError',
            message: 'graph failed',
            errors: [],
            projectGraph: null,
            sourceMaps: {},
          },
        })
      );

      await expect(
        new NativeDaemonClient().registerFileWatcher(
          { watchProjects: 'all' },
          vi.fn()
        )
      ).rejects.toBeInstanceOf(ProjectGraphError);
    });
  });
});
