import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Mock } from 'vitest';
import { resolvePluginSocketPath } from '../native';
import {
  getForkedProcessSocketPath,
  getPluginSocketPath,
  resetSocketDirWarningsForTesting,
} from './tmp-dir';

const { homeDir } = vi.hoisted(() => ({ homeDir: { current: '' } }));

vi.mock('../native', async () => ({
  ...(await vi.importActual('../native')),
  IS_WASM: true,
  resolvePluginSocketPath: vi.fn(),
}));

vi.mock('../utils/nx-tmp-dir', async () => ({
  ...(await vi.importActual('../utils/nx-tmp-dir')),
  get NX_HOME_TMP_DIR() {
    return homeDir.current;
  },
}));

const onPlatform = (platform: NodeJS.Platform) =>
  vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);

describe('worker sockets on the WASM binding', () => {
  let root: string;

  const stage = (dir: string) => {
    mkdirSync(dir, { recursive: true });
    (resolvePluginSocketPath as Mock).mockReturnValue({
      path: join(dir, 'p1.sock'),
      dir,
      tooLong: false,
      usedWorkspaceFallback: false,
      remedies: [],
    });
  };

  beforeEach(() => {
    vi.stubEnv('NX_SOCKET_DIR', undefined);
    vi.stubEnv('NX_DAEMON_SOCKET_DIR', undefined);
    root = mkdtempSync(join(realpathSync(tmpdir()), 'nx-s-'));
    homeDir.current = join(root, 'home');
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

  it.skipIf(process.platform === 'win32')(
    'should lock the resolved directory down to its owner',
    () => {
      const dir = join(root, 'sockets');
      stage(dir);
      chmodSync(dir, 0o755);

      expect(getPluginSocketPath('1')).toBe(join(dir, 'p1.sock'));
      expect(statSync(dir).mode & 0o777).toBe(0o700);
    }
  );

  it.skipIf(process.platform === 'win32')(
    'should move to the home directory when other users can replace the resolved one',
    () => {
      const shared = join(root, 'shared');
      stage(join(shared, 'sockets'));
      chmodSync(shared, 0o777);

      expect(getPluginSocketPath('1')).toBe(
        join(homeDir.current, 'sockets', 'p1.sock')
      );
      expect(statSync(join(homeDir.current, 'sockets')).mode & 0o777).toBe(
        0o700
      );
    }
  );

  it.skipIf(process.platform === 'win32')(
    'should warn when it moves out of a configured directory',
    () => {
      const shared = join(root, 'shared');
      const configured = join(shared, 'sockets');
      stage(configured);
      chmodSync(shared, 0o777);
      vi.stubEnv('NX_SOCKET_DIR', configured);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      getPluginSocketPath('1');

      expect(warn).toHaveBeenCalledWith(expect.stringContaining(configured));
    }
  );

  it.skipIf(process.platform === 'win32')(
    'should refuse to run a worker when no directory is safe',
    () => {
      const shared = join(root, 'shared');
      stage(join(shared, 'sockets'));
      chmodSync(shared, 0o777);
      homeDir.current = join(shared, 'home');

      expect(() => getPluginSocketPath('1')).toThrow(/NX_SOCKET_DIR/);
    }
  );
});
