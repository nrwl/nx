import { chmodSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  resolveForkedProcessSocketPath,
  resolvePluginSocketPath,
  type SocketDirDetails,
} from '../native';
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
      homeIsDistinct: true,
      shared: `${root}/t`,
      home: undefined as string | undefined,
      workspaceData: `${root}/w/d`,
    },
  };
});

vi.mock('../native', async () => ({
  ...(await vi.importActual('../native')),
  IS_WASM: true,
  resolveForkedProcessSocketPath: vi.fn(),
  resolvePluginSocketPath: vi.fn(),
}));

vi.mock('../utils/nx-tmp-dir', async () => ({
  ...(await vi.importActual('../utils/nx-tmp-dir')),
  NX_TMP_DIR: dirs.shared,
  get NX_HOME_TMP_DIR() {
    return dirs.home;
  },
  homeDirIsDistinctFromSharedTmp: () => dirs.homeIsDistinct,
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
    const resolved = {
      path: join(dir, 'p1.sock'),
      dir,
      tooLong: false,
      usedWorkspaceFallback: false,
      remedies: [],
      ...details,
    };
    vi.mocked(resolvePluginSocketPath).mockReturnValue(resolved);
    vi.mocked(resolveForkedProcessSocketPath).mockReturnValue(resolved);
  };

  const modeOf = (dir: string) => statSync(dir).mode & 0o777;

  beforeEach(() => {
    vi.stubEnv('NX_SOCKET_DIR', undefined);
    vi.stubEnv('NX_DAEMON_SOCKET_DIR', undefined);
    mkdirSync(root, { recursive: true });
    dirs.home = join(root, 'h');
    dirs.homeIsDistinct = true;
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

    it('should resolve with variables set after the binding loaded', () => {
      const configured = join(root, 'mine');
      stage(configured);
      vi.stubEnv('NX_SOCKET_DIR', configured);

      getPluginSocketPath('1');
      getForkedProcessSocketPath('1');

      const env = expect.objectContaining({ NX_SOCKET_DIR: configured });
      const workspace = join(root, 'w');
      expect(resolvePluginSocketPath).toHaveBeenCalledWith(workspace, '1', env);
      expect(resolveForkedProcessSocketPath).toHaveBeenCalledWith(
        workspace,
        '1',
        env
      );
    });

    it('should lock down a home directory that the binding moved to', () => {
      const sockets = join(dirs.home, 'sockets');
      const dir = join(sockets, 'hash');
      stage(dir, { demotedFrom: join(dirs.shared, 'me', 'sockets') });
      [root, dirs.home, sockets, dir].forEach((level) =>
        chmodSync(level, 0o755)
      );

      expect(getPluginSocketPath('1')).toBe(join(dir, 'p1.sock'));
      expect([root, dirs.home, sockets, dir].map(modeOf)).toEqual([
        0o755, 0o700, 0o700, 0o700,
      ]);
    });

    it.each(['shared', 'home'] as const)(
      'should skip a home directory inside the shared one when the binding chose the %s one',
      (chosen) => {
        stage(join(dirs[chosen], 'sockets', 'hash'));
        mkdirSync(dirs.shared, { recursive: true });
        chmodSync(dirs.shared, 0o777);
        dirs.homeIsDistinct = false;

        expect(getPluginSocketPath('1')).toBe(
          join(dirs.workspaceData, 'd', 'p1.sock')
        );
      }
    );

    it.each([
      { home: 'inside the shared one', distinct: false, reasons: [] },
      {
        home: 'other users can write to',
        distinct: true,
        reasons: ['writable by other users'],
      },
    ])(
      'should keep why the binding skipped the shared directory when it refuses a home $home',
      ({ distinct, reasons }) => {
        const skipped = join(dirs.shared, 'me', 'sockets');
        stage(join(dirs.home, 'sockets', 'hash'), {
          demotedFrom: skipped,
          refusalDetails: 'the original reason',
        });
        chmodSync(root, 0o777);
        dirs.homeIsDistinct = distinct;
        vi.stubEnv('NX_VERBOSE_LOGGING', 'true');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

        getPluginSocketPath('1');

        const output = warn.mock.calls.flat().map(String).join('\n');
        for (const text of [
          `default socket directory ${skipped}.`,
          'the original reason',
          ...reasons,
        ]) {
          expect(output).toContain(text);
        }
      }
    );

    it('should give every reason when no directory is safe', () => {
      stage(join(dirs.home, 'sockets', 'hash'), {
        demotedFrom: join(dirs.shared, 'me', 'sockets'),
        refusalDetails: 'the original reason',
      });
      dirs.homeIsDistinct = false;
      writeFileSync(join(root, 'w'), '');

      expect(() => getPluginSocketPath('1')).toThrow('the original reason');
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

    it('should give the same advice when the workspace cannot be written to', () => {
      stage(join(dirs.shared, 'me', 'sockets', 'hash'));
      chmodSync(dirs.shared, 0o777);
      dirs.home = undefined;
      writeFileSync(join(root, 'w'), '');

      expect(() => getPluginSocketPath('1')).toThrow(/NX_SOCKET_DIR/);
    });
  });
});
