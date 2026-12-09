import { serialize as v8Serialize } from 'v8';
import { decodeMessagePack, encodeMessagePack } from '../../utils/message-pack';
import { WatcherFailedError } from './client';
import {
  DaemonModeMismatchError,
  VersionMismatchError,
} from './daemon-socket-messenger';
import { NativeDaemonClient } from './native-client';

const binding = {
  send: vi.fn(),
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

  describe('MessagePack', () => {
    beforeEach(() => {
      process.env.NX_NATIVE_EXPERIMENT = 'true';
    });

    afterEach(() => {
      delete process.env.NX_NATIVE_EXPERIMENT;
      vi.restoreAllMocks();
    });

    it('sends a request JSON cannot hold as MessagePack', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      binding.send.mockResolvedValue(Buffer.from('[]'));

      await (new NativeDaemonClient() as any).sendToDaemonViaQueue({
        type: 'GLOB',
        globs: ['*'],
        size: 1n,
      } as any);

      const sent: Buffer = binding.send.mock.calls[0][1];
      expect(sent[0]).toBe(0xc1);
      expect(decodeMessagePack(sent)).toEqual({
        type: 'GLOB',
        globs: ['*'],
        size: 1n,
      });
    });

    it('parses a MessagePack response', async () => {
      binding.send.mockResolvedValue(encodeMessagePack({ files: ['a.ts'] }));

      await expect(
        (new NativeDaemonClient() as any).sendToDaemonViaQueue({
          type: 'GLOB',
          globs: ['*'],
        } as any)
      ).resolves.toEqual({ files: ['a.ts'] });
    });
  });

  describe('responses', () => {
    it('parses a JSON response', async () => {
      binding.send.mockResolvedValue(Buffer.from('["a.ts"]'));

      await expect(new NativeDaemonClient().glob(['*'])).resolves.toEqual([
        'a.ts',
      ]);
    });

    it('parses a response the daemon fell back to v8 for', async () => {
      binding.send.mockResolvedValue(v8Serialize([1n]));

      await expect(new NativeDaemonClient().glob(['*'])).resolves.toEqual([1n]);
    });

    it('rejects with the error the daemon answered with', async () => {
      binding.send.mockResolvedValue(
        Buffer.from('{ "error": {"message":"boom"}, "projectGraph": null }')
      );

      await expect(new NativeDaemonClient().glob(['*'])).rejects.toEqual({
        message: 'boom',
      });
    });

    it('reports a response it cannot parse', async () => {
      binding.send.mockResolvedValue(Buffer.from('{nope'));

      await expect(new NativeDaemonClient().glob(['*'])).rejects.toThrow(
        'Could not deserialize response from Nx daemon.'
      );
    });
  });

  describe('errors', () => {
    async function rejection(details: Record<string, unknown>) {
      binding.send.mockRejectedValue(nativeError(details));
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
      binding.send.mockRejectedValue(original);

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
      emit({ kind: 'data', data: Buffer.from('{"projectGraph":{}}') });
      emit({ kind: 'reconnecting' });
      emit({ kind: 'error', code: 'DAEMON_ERROR', message: 'lost' });
      emit({ kind: 'data', data: Buffer.from('{nope') });
      emit({ kind: 'error', code: 'DAEMON_VERSION_MISMATCH', message: 'x' });
      emit({ kind: 'data', data: v8Serialize({ projectGraph: 1n }) });
      emit({ kind: 'error', code: 'DAEMON_MODE_MISMATCH', message: 'x' });
      unregister();

      expect(callback.mock.calls[0]).toEqual([null, { projectGraph: {} }]);
      expect(callback.mock.calls[1]).toEqual(['reconnecting', null]);
      expect(callback.mock.calls[2][0]).toEqual(new Error('lost'));
      expect(callback.mock.calls[3][0]).toBeInstanceOf(Error);
      expect(callback.mock.calls[4][0]).toBeInstanceOf(VersionMismatchError);
      expect(callback.mock.calls[5]).toEqual([null, { projectGraph: 1n }]);
      expect(callback.mock.calls[6][0]).toBeInstanceOf(DaemonModeMismatchError);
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
      emit({ kind: 'data', data: Buffer.from('{"projectGraph":{}}') });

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
        emits[1]({ kind: 'data', data: Buffer.from('{"projectGraph":{}}') });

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

    it('checks the graph before watching and reports a dead watcher', async () => {
      binding.send.mockResolvedValue(
        Buffer.from('{"projectGraph":{"nodes":{}},"sourceMaps":{}}')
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

      expect(binding.send).toHaveBeenCalledWith(
        'REQUEST_PROJECT_GRAPH',
        expect.any(Buffer),
        expect.any(Function)
      );
      expect(binding.send.mock.invocationCallOrder[0]).toBeLessThan(
        binding.registerFileWatcher.mock.invocationCallOrder[0]
      );
      expect(callback.mock.calls[0][0]).toBeInstanceOf(WatcherFailedError);
    });
  });
});
