import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FileLock } from '../native-bindings';
import { openUserLock } from './user-lock';

// Stand-ins for /tmp/.nx, its folder for this user, and ~/.nx.
const nxFolders = vi.hoisted(() => ({ shared: '', user: '', home: '' }));

vi.mock('./nx-tmp-dir', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./nx-tmp-dir')>()),
  get NX_TMP_DIR() {
    return nxFolders.shared;
  },
  get NX_USER_TMP_DIR() {
    return nxFolders.user;
  },
  get NX_HOME_TMP_DIR() {
    return nxFolders.home;
  },
  homeDirIsDistinctFromSharedTmp: () => true,
}));

const LOCK_FILE = 'install.lock';

describe('openUserLock', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'nx-user-lock-'));
    nxFolders.shared = join(root, 'tmp', '.nx');
    nxFolders.user = join(nxFolders.shared, 'user');
    nxFolders.home = join(root, 'home', '.nx');
    mkdirSync(join(root, 'tmp'));
    mkdirSync(join(root, 'home'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it.each([
    ['its own folder in the shared temp folder', () => nxFolders.user],
    [
      'the home folder when its shared one is refused',
      () => {
        refuseFolder(nxFolders.user);
        return nxFolders.home;
      },
    ],
    [
      'the home folder when its shared lock file cannot be opened',
      () => {
        blockLockFileIn(nxFolders.user);
        return nxFolders.home;
      },
    ],
  ])('opens the lock in %s', (_, lockFolder) => {
    const other = new FileLock(lockFileIn(lockFolder()));
    other.lock();

    const { lock } = openUserLock(LOCK_FILE);

    expect(lock?.tryLock()).toBe(false);
    other.unlock();
    expect(lock?.tryLock()).toBe(true);
    lock?.unlock();
  });

  it.each([
    [
      'no lock file can be opened',
      () => {
        blockLockFileIn(nxFolders.user);
        blockLockFileIn(nxFolders.home);
      },
    ],
    [
      'no lock folder is usable',
      () => {
        refuseFolder(nxFolders.user);
        refuseFolder(nxFolders.home);
      },
    ],
  ])('returns no lock and why when %s', (_, setUp) => {
    setUp();

    const { lock, problems } = openUserLock(LOCK_FILE);

    expect(lock).toBeNull();
    expect(problems).toEqual([
      expect.stringContaining(nxFolders.user),
      expect.stringContaining(nxFolders.home),
    ]);
  });

  // The ancestry walk judges modes only where process.getuid exists.
  it.skipIf(process.platform === 'win32')(
    'skips the home folder when other accounts can write a folder above it',
    () => {
      refuseFolder(nxFolders.user);
      // The reason names the folder with links resolved.
      const homeParent = realpathSync(dirname(nxFolders.home));
      chmodSync(homeParent, 0o777);

      const { lock, problems } = openUserLock(LOCK_FILE);

      expect(lock).toBeNull();
      expect(problems).toEqual([
        expect.stringContaining(nxFolders.user),
        expect.stringContaining(`${homeParent} is writable by other users`),
      ]);
      expect(existsSync(nxFolders.home)).toBe(false);
    }
  );
});

function lockFileIn(folder: string): string {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  return join(folder, LOCK_FILE);
}

// A folder where the lock file belongs, which the lock can't open.
function blockLockFileIn(folder: string): void {
  mkdirSync(lockFileIn(folder));
}

// A file where a lock folder belongs, which the folder guards refuse.
function refuseFolder(folder: string): void {
  mkdirSync(dirname(folder), { recursive: true });
  writeFileSync(folder, '');
}
