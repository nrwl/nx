import { WatcherFailedError } from './ts-client';
import {
  DaemonModeMismatchError,
  VersionMismatchError,
} from './daemon-socket-messenger';
import { NativeDaemonClient } from './native-client';

const binding = {
  glob: vi.fn(),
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

vi.mock('../../native', async () => ({
  ...(await vi.importActual('../../native')),
  nativeExperimentEnabled: () => true,
  NativeDaemonClient: class {
    constructor() {
      return binding;
    }
  },
}));

function nativeError(details: Record<string, unknown>): Error {
  return new Error(JSON.stringify(details));
}

describe('NativeDaemonClient', () => {
  beforeEach(() => {
    for (const fn of Object.values(binding)) {
      fn.mockReset();
    }
  });

  describe('responses', () => {
    it('returns what the binding returns', async () => {
      binding.glob.mockResolvedValue(['a.ts']);

      await expect(
        new NativeDaemonClient().glob(['*'], ['b'])
      ).resolves.toEqual(['a.ts']);
      expect(binding.glob).toHaveBeenCalledWith(['*'], ['b']);
    });

    it('parses a result the binding returns as JSON', async () => {
      binding.getWorkspaceContextFileData.mockResolvedValue(
        '[{"file":"a.ts","hash":"1"}]'
      );

      await expect(
        new NativeDaemonClient().getWorkspaceContextFileData()
      ).resolves.toEqual([{ file: 'a.ts', hash: '1' }]);
    });

    it('sends the task graph as JSON without the results written onto it', async () => {
      binding.hashTasks.mockResolvedValue('[]');
      const task = { id: 'a:build', hash: 'stale' } as any;

      await new NativeDaemonClient().hashTasks(
        {},
        [task],
        { tasks: { 'a:build': task }, dependencies: {} } as any,
        { 'a:build': { A: '1' } },
        '/repo'
      );

      const request = binding.hashTasks.mock.calls[0][0];
      expect(JSON.parse(request.tasks)[0].hash).toBeUndefined();
      expect(JSON.parse(request.taskGraph).tasks['a:build']).toBeDefined();
      expect(request.taskEnvs.envs).toEqual([{ A: '1' }]);
      expect(request.cwd).toBe('/repo');
    });

    it('rejects with the error object the daemon answered with', async () => {
      binding.glob.mockRejectedValue(
        nativeError({
          code: 'DAEMON_ERROR',
          message: 'boom',
          detail: '{"message":"boom"}',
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
      const original = new Error('not json');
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
      emit({ kind: 'data', data: '{"projectGraph":{}}' });
      emit({ kind: 'data', data: '{nope' });
      emit({ kind: 'reconnecting' });
      emit({ kind: 'error', code: 'DAEMON_ERROR', message: 'lost' });
      emit({ kind: 'error', code: 'DAEMON_VERSION_MISMATCH', message: 'x' });
      emit({ kind: 'error', code: 'DAEMON_MODE_MISMATCH', message: 'x' });
      unregister();

      expect(callback.mock.calls[0]).toEqual([null, { projectGraph: {} }]);
      expect(callback.mock.calls[1][0]).toBeInstanceOf(SyntaxError);
      expect(callback.mock.calls[2]).toEqual(['reconnecting', null]);
      expect(callback.mock.calls[3][0]).toEqual(new Error('lost'));
      expect(callback.mock.calls[4][0]).toBeInstanceOf(VersionMismatchError);
      expect(callback.mock.calls[5][0]).toBeInstanceOf(DaemonModeMismatchError);
      expect(subscription.unsubscribe).toHaveBeenCalled();
    });

    it('checks the graph before watching and reports a dead watcher', async () => {
      binding.getProjectGraphAndSourceMaps.mockResolvedValue(
        '{"projectGraph":{"nodes":{}},"sourceMaps":{}}'
      );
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

      expect(
        binding.getProjectGraphAndSourceMaps.mock.invocationCallOrder[0]
      ).toBeLessThan(binding.registerFileWatcher.mock.invocationCallOrder[0]);
      expect(callback.mock.calls[0][0]).toBeInstanceOf(WatcherFailedError);
    });
  });
});
