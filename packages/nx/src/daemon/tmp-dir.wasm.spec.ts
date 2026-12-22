import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolvePluginSocketPath, type SocketDirDetails } from '../native';
import {
  getForkedProcessSocketPath,
  getPluginSocketPath,
  resetSocketDirWarningsForTesting,
} from './tmp-dir';

const { root, dirs } = vi.hoisted(() => {
  const fs = require('node:fs') as typeof import('node:fs');
  const os = require('node:os') as typeof import('node:os');
  const root = fs.mkdtempSync(`${fs.realpathSync(os.tmpdir())}/nx-s-`);
  return {
    root,
    dirs: {
      shared: `${root}/t`,
      home: undefined as string | undefined,
      workspaceData: `${root}/w/d`,
    },
  };
});

vi.mock('../native', async () => ({
  ...(await vi.importActual('../native')),
  IS_WASM: true,
  resolvePluginSocketPath: vi.fn(),
}));

vi.mock('../utils/nx-tmp-dir', async () => ({
  ...(await vi.importActual('../utils/nx-tmp-dir')),
  NX_TMP_DIR: dirs.shared,
  get NX_HOME_TMP_DIR() {
    return dirs.home;
  },
  homeDirIsDistinctFromSharedTmp: () => !!dirs.home,
}));

vi.mock('../utils/cache-directory', async () => ({
  ...(await vi.importActual('../utils/cache-directory')),
  workspaceDataDirectory: dirs.workspaceData,
}));

vi.mock('../utils/workspace-root', async () => ({
  ...(await vi.importActual('../utils/workspace-root')),
  workspaceRoot: `${root}/w`,
}));

const onPlatform = (platform: NodeJS.Platform) =>
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);

describe('worker sockets on the WASM binding', () => {
  const stage = (dir: string, details: Partial<SocketDirDetails> = {}) => {
    mkdirSync(dir, { recursive: true });
    vi.mocked(resolvePluginSocketPath).mockReturnValue({
      path: join(dir, 'p1.sock'),
      dir,
      tooLong: false,
      usedWorkspaceFallback: false,
      remedies: [],
      ...details,
    });
  };

  const modeOf = (dir: string) => statSync(dir).mode & 0o777;

  beforeEach(() => {
    vi.stubEnv('NX_SOCKET_DIR', undefined);
    vi.stubEnv('NX_DAEMON_SOCKET_DIR', undefined);
    mkdirSync(root, { recursive: true });
    dirs.home = join(root, 'h');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetSocketDirWarningsForTesting();
    rmSync(root, { recursive: true, force: true });
  });

  it('should use a named pipe on Windows', () => {
    onPlatform('win32');

    expect(getPluginSocketPath('1')).toBe('\\\\.\\pipe\\nx\\p1.sock');
    expect(getForkedProcessSocketPath('1')).toBe('\\\\.\\pipe\\nx\\fp1.sock');
    expect(resolvePluginSocketPath).not.toHaveBeenCalled();
  });

  describe.skipIf(process.platform === 'win32')('outside Windows', () => {
    it('should lock every level below the shared directory down to its owner', () => {
      const user = join(dirs.shared, 'me');
      const sockets = join(user, 'sockets');
      const dir = join(sockets, 'hash');
      stage(dir);
      [user, sockets, dir].forEach((level) => chmodSync(level, 0o775));

      expect(getPluginSocketPath('1')).toBe(join(dir, 'p1.sock'));
      expect([user, sockets, dir].map(modeOf)).toEqual([0o700, 0o700, 0o700]);
    });

    it('should move to the home directory when other users can write to the shared one', () => {
      stage(join(dirs.shared, 'me', 'sockets', 'hash'));
      chmodSync(dirs.shared, 0o777);
      mkdirSync(dirs.home);
      chmodSync(dirs.home, 0o775);

      const sockets = join(dirs.home, 'sockets');
      expect(getPluginSocketPath('1')).toBe(join(sockets, 'hash', 'p1.sock'));
      expect([dirs.home, sockets, join(sockets, 'hash')].map(modeOf)).toEqual([
        0o700, 0o700, 0o700,
      ]);
    });

    it('should move to the workspace when there is no home directory', () => {
      stage(join(dirs.shared, 'me', 'sockets', 'hash'));
      chmodSync(dirs.shared, 0o777);
      dirs.home = undefined;

      expect(getPluginSocketPath('1')).toBe(
        join(dirs.workspaceData, 'd', 'p1.sock')
      );
    });

    it('should warn and move to the workspace when it refuses a configured directory', () => {
      const open = join(root, 'open');
      const configured = join(open, 'sockets');
      stage(configured);
      chmodSync(open, 0o777);
      vi.stubEnv('NX_SOCKET_DIR', configured);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      expect(getPluginSocketPath('1')).toBe(
        join(dirs.workspaceData, 'd', 'p1.sock')
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(configured));
    });

    it('should keep the workspace fallback of a checkout other users can write to', () => {
      const dir = join(dirs.workspaceData, 'd');
      stage(dir, {
        usedWorkspaceFallback: true,
        refusedConfiguredDir: '/dev/null/x',
        refusalError: 'the original reason',
      });
      chmodSync(join(root, 'w'), 0o777);
      dirs.home = undefined;
      vi.stubEnv('NX_SOCKET_DIR', '/dev/null/x');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      expect(getPluginSocketPath('1')).toBe(join(dir, 'p1.sock'));
      expect(modeOf(dir)).toBe(0o700);
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('/dev/null/x: the original reason')
      );
    });

    it('should refuse to run a worker when no directory is safe', () => {
      stage(join(dirs.shared, 'me', 'sockets', 'hash'));
      chmodSync(dirs.shared, 0o777);
      dirs.home = undefined;
      mkdirSync(dirs.workspaceData, { recursive: true });
      writeFileSync(join(dirs.workspaceData, 'd'), '');

      expect(() => getPluginSocketPath('1')).toThrow(/NX_SOCKET_DIR/);
    });
  });
});
