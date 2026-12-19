import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { Socket } from 'node:net';
import { delimiter, join } from 'node:path';
import type { Mock } from 'vitest';
import {
  daemonHostsPluginsInProcess,
  getPluginsIfLoadedOrLoading,
} from '../../project-graph/plugins/get-plugins';
import { setNativeProjectGraphWorkerEnv } from '../../project-graph/native-project-graph-engine';
import {
  applyDaemonEnvFromClient,
  getAppliedDaemonClientEnv,
  getLiveClientBerryEnv,
} from '../client/daemon-environment';
import { serverLogger } from '../logger';
import {
  handleClientEnv,
  onForwardEnvToDaemon,
  _setEnvForwardTimeoutMs,
} from './handle-client-env';
import {
  invalidateGraphCache,
  noteCacheDirectoryMayHaveMoved,
} from './project-graph-incremental-recomputation';

vi.mock('../client/daemon-environment', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../client/daemon-environment')>();
  return {
    adoptBerryBinFoldersOnPath: actual.adoptBerryBinFoldersOnPath,
    applyDaemonEnvFromClient: vi.fn(),
    getAppliedDaemonClientEnv: vi.fn(),
    getChangedEnvKeys: actual.getChangedEnvKeys,
    hasBerryBinFolders: actual.hasBerryBinFolders,
    normalizeDaemonEnvironmentForGraph:
      actual.normalizeDaemonEnvironmentForGraph,
    getLiveClientBerryEnv: actual.getLiveClientBerryEnv,
    setLiveClientBerryEnv: actual.setLiveClientBerryEnv,
    withLiveBerryBinFolders: actual.withLiveBerryBinFolders,
    withoutBerryBinFolders: actual.withoutBerryBinFolders,
    withoutBerryBinFoldersOnPath: actual.withoutBerryBinFoldersOnPath,
    withTrustedBerryBinFolders: actual.withTrustedBerryBinFolders,
  };
});
vi.mock('../../project-graph/plugins/get-plugins', () => ({
  daemonHostsPluginsInProcess: vi.fn(),
  getPluginsIfLoadedOrLoading: vi.fn(),
}));
vi.mock('../../project-graph/native-project-graph-engine', () => ({
  setNativeProjectGraphWorkerEnv: vi.fn(),
}));
vi.mock('./project-graph-incremental-recomputation', () => ({
  invalidateGraphCache: vi.fn(),
  noteCacheDirectoryMayHaveMoved: vi.fn(),
}));
vi.mock('../logger', () => ({
  serverLogger: { log: vi.fn() },
}));

describe('handleClientEnv', () => {
  const env = { FOO: 'bar' };
  const flushMicrotasks = () => new Promise(setImmediate);

  beforeEach(() => {
    vi.clearAllMocks();
    (applyDaemonEnvFromClient as Mock).mockReturnValue(['FOO']);
    (getAppliedDaemonClientEnv as Mock).mockReturnValue({
      sequence: 0,
      env: {},
    });
    (getPluginsIfLoadedOrLoading as Mock).mockReturnValue(undefined);
    (daemonHostsPluginsInProcess as Mock).mockReturnValue(false);
    (setNativeProjectGraphWorkerEnv as Mock).mockResolvedValue([]);
  });

  it("invalidates the graph only once the graph engine's workers have the env", async () => {
    let forwarded: (failures: unknown[]) => void;
    (setNativeProjectGraphWorkerEnv as Mock).mockReturnValue(
      new Promise((resolve) => (forwarded = resolve))
    );

    const handled = handleClientEnv(env);
    await flushMicrotasks();
    expect(setNativeProjectGraphWorkerEnv).toHaveBeenCalledWith(env);
    expect(invalidateGraphCache).not.toHaveBeenCalled();

    forwarded!([{ plugin: 'a', message: 'it threw' }]);
    await handled;
    expect(invalidateGraphCache).toHaveBeenCalledTimes(1);
    expect(serverLogger.log).toHaveBeenCalledWith(
      'Failed to forward env to plugin worker "a": it threw'
    );
  });

  it('marks the cache folder for a check only when NX_CACHE_DIRECTORY changed', async () => {
    await handleClientEnv(env);
    expect(noteCacheDirectoryMayHaveMoved).not.toHaveBeenCalled();

    (applyDaemonEnvFromClient as Mock).mockReturnValue(['NX_CACHE_DIRECTORY']);
    await handleClientEnv({ NX_CACHE_DIRECTORY: 'tmp/nx-cache' });
    expect(noteCacheDirectoryMayHaveMoved).toHaveBeenCalledTimes(1);
  });

  it('keeps the cached graph when only the Yarn Berry runtime folder rotated', async () => {
    const firstBerry = '/tmp/xfs-aaa';
    const secondBerry = '/tmp/xfs-bbb';
    (getAppliedDaemonClientEnv as Mock).mockReturnValue({
      sequence: 1,
      env: {
        BERRY_BIN_FOLDER: firstBerry,
        PATH: [firstBerry, '/usr/bin'].join(delimiter),
      },
    });
    (applyDaemonEnvFromClient as Mock).mockReturnValue([
      'BERRY_BIN_FOLDER',
      'PATH',
    ]);
    const setWorkerEnv = vi.fn().mockResolvedValue(undefined);
    (getPluginsIfLoadedOrLoading as Mock).mockReturnValue(
      Promise.resolve([{ name: 'a', setWorkerEnv }])
    );

    await handleClientEnv({
      BERRY_BIN_FOLDER: secondBerry,
      PATH: [secondBerry, '/usr/bin'].join(delimiter),
    });

    // Workers still need the fresh wrapper folder; the graph does not.
    expect(setWorkerEnv).toHaveBeenCalled();
    expect(invalidateGraphCache).not.toHaveBeenCalled();
    expect(serverLogger.log).toHaveBeenCalledWith(
      expect.stringContaining('graph identity is unchanged')
    );
  });

  it('hands the env to the daemon when it runs the plugin workers', async () => {
    const firstBerry = '/tmp/xfs-aaa';
    const secondBerry = '/tmp/xfs-bbb';
    (getAppliedDaemonClientEnv as Mock).mockReturnValue({
      sequence: 1,
      env: {
        BERRY_BIN_FOLDER: firstBerry,
        PATH: [firstBerry, '/usr/bin'].join(delimiter),
      },
    });
    (applyDaemonEnvFromClient as Mock).mockReturnValue([
      'BERRY_BIN_FOLDER',
      'PATH',
    ]);
    const setWorkerEnv = vi.fn().mockResolvedValue(undefined);
    (getPluginsIfLoadedOrLoading as Mock).mockReturnValue(
      Promise.resolve([{ name: 'a', setWorkerEnv }])
    );

    const forward = vi.fn();
    onForwardEnvToDaemon(forward);

    await handleClientEnv({
      BERRY_BIN_FOLDER: secondBerry,
      PATH: [secondBerry, '/usr/bin'].join(delimiter),
    });

    onForwardEnvToDaemon(undefined);
    expect(forward).toHaveBeenCalledWith({
      PATH: [secondBerry, '/usr/bin'].join(delimiter),
    });
    expect(setWorkerEnv).not.toHaveBeenCalled();
  });

  it('keeps the cached graph when a package manager launched the next client', async () => {
    const editorEnv = { PATH: '/usr/bin' };
    (getAppliedDaemonClientEnv as Mock).mockReturnValue({
      sequence: 1,
      env: editorEnv,
    });
    (applyDaemonEnvFromClient as Mock).mockReturnValue(['PATH', 'NODE']);
    const setWorkerEnv = vi.fn().mockResolvedValue(undefined);
    (getPluginsIfLoadedOrLoading as Mock).mockReturnValue(
      Promise.resolve([{ name: 'a', setWorkerEnv }])
    );
    const pnpmEnv = {
      PATH: ['/ws/node_modules/.bin', '/usr/bin'].join(delimiter),
      NODE: '/usr/local/bin/node',
    };

    await handleClientEnv(pnpmEnv);

    expect(setWorkerEnv).toHaveBeenCalledWith(pnpmEnv);
    expect(invalidateGraphCache).not.toHaveBeenCalled();
  });

  it('discards the cached graph for a client change a config write already matches', async () => {
    // With plugins running in the daemon, a config can write the value the
    // next client sends before that client's env arrives; process.env then
    // has nothing to move on, but the graph in flight was computed under the
    // previous client and must not be served to this one.
    const actual = await vi.importActual<
      typeof import('../client/daemon-environment')
    >('../client/daemon-environment');
    (applyDaemonEnvFromClient as Mock).mockImplementation(
      actual.applyDaemonEnvFromClient
    );
    const originalEnv = process.env;
    process.env = { ...originalEnv };
    try {
      const previous = { ...process.env };
      await handleClientEnv(previous);
      vi.clearAllMocks();
      process.env.MASKED_PROBE = 'from-config';

      await handleClientEnv({ ...previous, MASKED_PROBE: 'from-config' });

      expect(invalidateGraphCache).toHaveBeenCalled();
    } finally {
      process.env = originalEnv;
    }
  });

  it('does nothing beyond applying the env when no keys changed', async () => {
    (applyDaemonEnvFromClient as Mock).mockReturnValue([]);

    await handleClientEnv(env);

    expect(applyDaemonEnvFromClient).toHaveBeenCalledWith(env);
    expect(getPluginsIfLoadedOrLoading).not.toHaveBeenCalled();
    expect(invalidateGraphCache).not.toHaveBeenCalled();
  });

  it('awaits worker forwarding before discarding the cached graph', async () => {
    let resolveForward: () => void = () => {};
    const setWorkerEnv = vi.fn().mockReturnValue(
      new Promise<void>((resolve) => {
        resolveForward = resolve;
      })
    );
    (getPluginsIfLoadedOrLoading as Mock).mockReturnValue(
      Promise.resolve([{ name: 'a', setWorkerEnv }])
    );

    const done = handleClientEnv(env);
    await flushMicrotasks();
    expect(setWorkerEnv).toHaveBeenCalledWith(env);
    expect(invalidateGraphCache).not.toHaveBeenCalled();

    resolveForward();
    await done;
    expect(invalidateGraphCache).toHaveBeenCalled();
  });

  it('holds a no-change client until the in-flight apply completes', async () => {
    let resolveForward: () => void = () => {};
    const setWorkerEnv = vi.fn().mockReturnValue(
      new Promise<void>((resolve) => {
        resolveForward = resolve;
      })
    );
    (getPluginsIfLoadedOrLoading as Mock).mockReturnValue(
      Promise.resolve([{ name: 'a', setWorkerEnv }])
    );

    const first = handleClientEnv(env);
    // The second client carries the same env the first already wrote to
    // process.env, so its own apply reports no changed keys.
    (applyDaemonEnvFromClient as Mock).mockReturnValue([]);
    let secondSettled = false;
    const second = handleClientEnv(env).then(() => {
      secondSettled = true;
    });

    await flushMicrotasks();
    expect(secondSettled).toBe(false);
    expect(invalidateGraphCache).not.toHaveBeenCalled();

    resolveForward();
    await first;
    await second;
    expect(secondSettled).toBe(true);
    expect(invalidateGraphCache).toHaveBeenCalled();
  });

  it('proceeds after the forward timeout when a worker never acknowledges', async () => {
    _setEnvForwardTimeoutMs(50);
    try {
      const setWorkerEnv = vi.fn().mockReturnValue(new Promise(() => {}));
      (getPluginsIfLoadedOrLoading as Mock).mockReturnValue(
        Promise.resolve([{ name: 'wedged', setWorkerEnv }])
      );

      await handleClientEnv(env);

      expect(invalidateGraphCache).toHaveBeenCalled();
      expect(serverLogger.log).toHaveBeenCalledWith(
        expect.stringContaining(
          'Timed out forwarding the new env to plugin workers'
        )
      );
    } finally {
      _setEnvForwardTimeoutMs(10_000);
    }
  });

  it('settles when a worker fails to receive the env', async () => {
    (getPluginsIfLoadedOrLoading as Mock).mockReturnValue(
      Promise.resolve([
        {
          name: 'dead',
          setWorkerEnv: vi.fn().mockRejectedValue(new Error('worker exited')),
        },
        { name: 'alive', setWorkerEnv: vi.fn().mockResolvedValue(undefined) },
      ])
    );

    await handleClientEnv(env);

    expect(serverLogger.log).toHaveBeenCalledWith(
      expect.stringContaining(
        'Failed to forward env to plugin worker "dead": worker exited'
      )
    );
    expect(invalidateGraphCache).toHaveBeenCalled();
  });

  it('discards the cached graph even when no plugins are loaded', async () => {
    await handleClientEnv(env);

    expect(invalidateGraphCache).toHaveBeenCalled();
  });

  it('settles when an in-flight plugin load fails', async () => {
    (getPluginsIfLoadedOrLoading as Mock).mockReturnValue(
      Promise.reject(new Error('load failed'))
    );

    await expect(handleClientEnv(env)).resolves.toBeUndefined();
    expect(invalidateGraphCache).toHaveBeenCalled();
  });

  it('skips plugins without a worker to forward to', async () => {
    (getPluginsIfLoadedOrLoading as Mock).mockReturnValue(
      Promise.resolve([{ name: 'in-process' }])
    );

    await expect(handleClientEnv(env)).resolves.toBeUndefined();
    expect(invalidateGraphCache).toHaveBeenCalled();
  });

  describe.skipIf(process.platform === 'win32')(
    "a Yarn Berry client's bin folders",
    () => {
      const originalEnv = process.env;
      let root: string;
      let folder: string;
      let yarnEnv: Record<string, string>;
      let setWorkerEnv: Mock;

      beforeEach(async () => {
        const actual = await vi.importActual<
          typeof import('../client/daemon-environment')
        >('../client/daemon-environment');
        (applyDaemonEnvFromClient as Mock).mockImplementation(
          actual.applyDaemonEnvFromClient
        );
        (getAppliedDaemonClientEnv as Mock).mockImplementation(
          actual.getAppliedDaemonClientEnv
        );
        setWorkerEnv = vi.fn().mockResolvedValue(undefined);
        (getPluginsIfLoadedOrLoading as Mock).mockReturnValue(
          Promise.resolve([{ name: 'a', setWorkerEnv }])
        );
        process.env = { PATH: '/usr/bin' };
        root = mkdtempSync(join(tmpdir(), 'nx-berry-'));
        folder = join(root, 'xfs-1a2b3c4d');
        mkdirSync(folder, { mode: 0o755 });
        yarnEnv = {
          BERRY_BIN_FOLDER: folder,
          PATH: [folder, '/usr/bin'].join(delimiter),
        };
      });

      afterEach(() => {
        process.env = originalEnv;
        rmSync(root, { recursive: true, force: true });
      });

      it('keeps them off the daemon PATH and hands them to workers', async () => {
        const client = new EventEmitter();

        await handleClientEnv(yarnEnv, client);

        expect(process.env.PATH).toEqual('/usr/bin');
        expect(process.env.BERRY_BIN_FOLDER).toEqual(folder);
        expect(setWorkerEnv).toHaveBeenCalledWith(yarnEnv);
        expect(getLiveClientBerryEnv()).toEqual(yarnEnv);
      });

      it('withholds them from workers once they no longer exist', async () => {
        rmSync(folder, { recursive: true });

        await handleClientEnv(yarnEnv, new EventEmitter());

        expect(setWorkerEnv).toHaveBeenCalledWith({ PATH: '/usr/bin' });
      });

      it('takes them back from workers once the client disconnects', async () => {
        const client = new EventEmitter();
        await handleClientEnv(yarnEnv, client);
        setWorkerEnv.mockClear();

        client.emit('close');
        await flushMicrotasks();

        expect(setWorkerEnv).toHaveBeenCalledWith({ PATH: '/usr/bin' });
        expect(getLiveClientBerryEnv()).toEqual({});
      });

      it('gives them back to a later client from the same Yarn command', async () => {
        const first = new EventEmitter();
        await handleClientEnv(yarnEnv, first);
        first.emit('close');
        await flushMicrotasks();
        setWorkerEnv.mockClear();

        await handleClientEnv(yarnEnv, new EventEmitter());

        expect(setWorkerEnv).toHaveBeenCalledWith(yarnEnv);
        expect(getLiveClientBerryEnv()).toEqual(yarnEnv);
      });

      it('keeps them while another client from the same Yarn command is connected', async () => {
        const outer = new EventEmitter();
        const inner = new EventEmitter();
        await handleClientEnv(yarnEnv, outer);
        await handleClientEnv(yarnEnv, inner);
        setWorkerEnv.mockClear();

        inner.emit('close');
        await flushMicrotasks();

        expect(setWorkerEnv).not.toHaveBeenCalled();
        expect(getLiveClientBerryEnv()).toEqual(yarnEnv);

        outer.emit('close');
        await flushMicrotasks();

        expect(setWorkerEnv).toHaveBeenCalledWith({ PATH: '/usr/bin' });
        expect(getLiveClientBerryEnv()).toEqual({});
      });

      it("keeps a nested Yarn command's parent folder while the parent's client is connected", async () => {
        const outer = new EventEmitter();
        await handleClientEnv(yarnEnv, outer);
        const innerFolder = join(root, 'xfs-0000000c');
        mkdirSync(innerFolder, { mode: 0o755 });
        const inner = new EventEmitter();
        await handleClientEnv(
          {
            BERRY_BIN_FOLDER: innerFolder,
            PATH: [innerFolder, folder, '/usr/bin'].join(delimiter),
          },
          inner
        );
        setWorkerEnv.mockClear();

        inner.emit('close');
        await flushMicrotasks();

        const outerPath = { PATH: [folder, '/usr/bin'].join(delimiter) };
        expect(setWorkerEnv).toHaveBeenCalledWith(outerPath);
        expect(getLiveClientBerryEnv()).toEqual(outerPath);

        outer.emit('close');
        await flushMicrotasks();

        expect(setWorkerEnv).toHaveBeenLastCalledWith({ PATH: '/usr/bin' });
        expect(getLiveClientBerryEnv()).toEqual({});
      });

      it('withholds them from workers when the client closed before its env was applied', async () => {
        const client = new Socket();
        client.destroy();
        await flushMicrotasks();

        await handleClientEnv(yarnEnv, client);

        expect(setWorkerEnv).toHaveBeenCalledWith({ PATH: '/usr/bin' });
        expect(getLiveClientBerryEnv()).toEqual({});
      });

      it('withholds them from workers when the client closes while queued behind another apply', async () => {
        let releaseFirstForward: () => void;
        setWorkerEnv.mockImplementationOnce(
          () => new Promise<void>((r) => (releaseFirstForward = r))
        );
        const firstApply = handleClientEnv(env, new EventEmitter());
        await flushMicrotasks();
        const queued = new Socket();
        const queuedApply = handleClientEnv(yarnEnv, queued);
        queued.destroy();
        await flushMicrotasks();
        releaseFirstForward();
        await Promise.all([firstApply, queuedApply]);
        await flushMicrotasks();

        expect(setWorkerEnv).toHaveBeenLastCalledWith({ PATH: '/usr/bin' });
        expect(getLiveClientBerryEnv()).toEqual({});
      });

      it("leaves a newer client's folders alone when an older client disconnects", async () => {
        const older = new EventEmitter();
        await handleClientEnv(yarnEnv, older);
        const newerFolder = join(root, 'xfs-0000000b');
        mkdirSync(newerFolder, { mode: 0o755 });
        const newerEnv = {
          BERRY_BIN_FOLDER: newerFolder,
          PATH: [newerFolder, '/usr/bin'].join(delimiter),
        };
        await handleClientEnv(newerEnv, new EventEmitter());
        setWorkerEnv.mockClear();

        older.emit('close');
        await flushMicrotasks();

        expect(setWorkerEnv).not.toHaveBeenCalled();
        expect(getLiveClientBerryEnv()).toEqual(newerEnv);
      });

      it("leaves a newer client's folders alone when it applies while an older client's disconnect waits", async () => {
        let releaseFirstForward: () => void;
        setWorkerEnv.mockImplementationOnce(
          () => new Promise<void>((r) => (releaseFirstForward = r))
        );
        const older = new EventEmitter();
        const olderApply = handleClientEnv(yarnEnv, older);
        await flushMicrotasks();
        const newerFolder = join(root, 'xfs-0000000b');
        mkdirSync(newerFolder, { mode: 0o755 });
        const newerEnv = {
          BERRY_BIN_FOLDER: newerFolder,
          PATH: [newerFolder, '/usr/bin'].join(delimiter),
        };
        const newerApply = handleClientEnv(newerEnv, new EventEmitter());
        older.emit('close');
        releaseFirstForward();
        await Promise.all([olderApply, newerApply]);
        await flushMicrotasks();

        expect(setWorkerEnv).toHaveBeenLastCalledWith(newerEnv);
        expect(getLiveClientBerryEnv()).toEqual(newerEnv);
      });

      describe('when plugins run in the daemon', () => {
        beforeEach(() => {
          (daemonHostsPluginsInProcess as Mock).mockReturnValue(true);
        });

        it('puts them on the daemon PATH until the client disconnects', async () => {
          const client = new EventEmitter();

          await handleClientEnv(yarnEnv, client);

          expect(process.env.PATH).toEqual(yarnEnv.PATH);

          client.emit('close');
          await flushMicrotasks();

          expect(process.env.PATH).toEqual('/usr/bin');
        });

        it('keeps a nested Yarn command off the graph identity', async () => {
          const outer = new EventEmitter();
          await handleClientEnv(yarnEnv, outer);
          const innerFolder = join(root, 'xfs-0000000c');
          mkdirSync(innerFolder, { mode: 0o755 });
          const innerEnv = {
            BERRY_BIN_FOLDER: innerFolder,
            PATH: [innerFolder, folder, '/usr/bin'].join(delimiter),
          };
          await handleClientEnv(innerEnv, new EventEmitter());
          expect(process.env.PATH).toEqual(innerEnv.PATH);
          (invalidateGraphCache as Mock).mockClear();

          await handleClientEnv(innerEnv, new EventEmitter());
          await handleClientEnv(yarnEnv, outer);

          expect(
            (applyDaemonEnvFromClient as Mock).mock.results.at(-2).value
          ).toEqual([]);
          expect(invalidateGraphCache).not.toHaveBeenCalled();
        });
      });
    }
  );
});
