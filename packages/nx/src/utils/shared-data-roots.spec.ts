const lockState = vi.hoisted(() => ({
  taken: 0,
  onLock: undefined as (() => void) | undefined,
}));

vi.mock('../native-bindings', async () => ({
  ...(await vi.importActual('../native-bindings')),
  // Stands in for another process: `onLock` runs where a real lock would wait.
  FileLock: class {
    lock() {
      lockState.taken++;
      lockState.onLock?.();
    }
    unlock() {}
  },
}));

import { execFileSync } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  pruneSharedDataRoots,
  recordSharedDataRoot,
  rootRecordName,
} from './shared-data-roots';

const WEEK_LATER = Date.now() + 8 * 24 * 60 * 60 * 1000;
const A = 'a1a1a1a1a1a1a1a1';
const B = 'b2b2b2b2b2b2b2b2';

describe('shared data roots', () => {
  let tmp: string;
  let home: string;

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'nx-shared-roots-')));
    home = join(tmp, '.nx');
    mkdirSync(home, { mode: 0o700 });
    lockState.taken = 0;
    lockState.onLock = undefined;
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function checkout(name: string): string {
    const root = join(tmp, name);
    mkdirSync(root, { recursive: true });
    return root;
  }

  function establish(name: string): () => boolean {
    return () => {
      mkdirSync(join(home, name, 'cache'), { recursive: true, mode: 0o700 });
      mkdirSync(join(home, name, 'databases'), { recursive: true });
      return true;
    };
  }

  function record(name: string, root: string) {
    recordSharedDataRoot(home, name, root, establish(name));
  }

  function sharedDir(name: string, roots: string[]): string {
    establish(name)();
    for (const root of roots) {
      record(name, root);
    }
    return join(home, name);
  }

  describe('rootRecordName', () => {
    it('slugs the path and suffixes a hash of it', () => {
      expect(rootRecordName('/Users/me/repos/app')).toMatch(
        /^Users-me-repos-app-[0-9a-f]{8}$/
      );
    });

    it('keeps paths that slug the same apart', () => {
      expect(rootRecordName('/a-b/c')).not.toEqual(rootRecordName('/a/b-c'));
    });

    it('bounds the length of a long path', () => {
      expect(rootRecordName('/x'.repeat(500)).length).toBeLessThanOrEqual(109);
    });
  });

  describe('recordSharedDataRoot', () => {
    it('writes the unslugged path into roots/<slug>', () => {
      const root = checkout('app');
      const dir = sharedDir(A, [root]);

      expect(
        readFileSync(join(dir, 'roots', rootRecordName(root)), 'utf-8')
      ).toEqual(root);
    });

    it('writes one record per checkout and repeats are no-ops', () => {
      const app = checkout('app');
      const worktree = checkout('worktrees/feature');
      const dir = sharedDir(A, [app, worktree, app]);

      expect(readdirSync(join(dir, 'roots')).sort()).toEqual(
        [rootRecordName(app), rootRecordName(worktree)].sort()
      );
      expect(lockState.taken).toBe(2);
    });

    it('repairs a record whose contents are wrong', () => {
      const root = checkout('app');
      const dir = sharedDir(A, [root]);
      const file = join(dir, 'roots', rootRecordName(root));
      writeFileSync(file, '');

      record(A, root);

      expect(readFileSync(file, 'utf-8')).toEqual(root);
    });

    it('re-establishes the layout after a sweep that ran while it waited', () => {
      const root = checkout('app');
      const dir = sharedDir(A, []);
      lockState.onLock = () => rmSync(dir, { recursive: true });

      record(A, root);

      expect(existsSync(join(dir, 'cache'))).toBe(true);
      expect(existsSync(join(dir, 'roots', rootRecordName(root)))).toBe(true);
    });

    it('replaces a FIFO planted at its record without blocking', () => {
      if (process.platform === 'win32') {
        return;
      }
      const root = checkout('app');
      const dir = sharedDir(A, []);
      mkdirSync(join(dir, 'roots'), { mode: 0o700 });
      const file = join(dir, 'roots', rootRecordName(root));
      execFileSync('mkfifo', [file]);

      record(A, root);

      expect(readFileSync(file, 'utf-8')).toEqual(root);
    });
  });

  describe('pruneSharedDataRoots', () => {
    it('drops records of deleted checkouts and keeps the directory', () => {
      const app = checkout('app');
      const gone = checkout('gone');
      const dir = sharedDir(A, [app, gone]);
      rmSync(gone, { recursive: true });

      expect(pruneSharedDataRoots(home, WEEK_LATER)).toEqual([]);
      expect(readdirSync(join(dir, 'roots'))).toEqual([rootRecordName(app)]);
      expect(existsSync(join(dir, 'cache'))).toBe(true);
    });

    it('removes the whole directory once no checkout is left', () => {
      const renamed = checkout('app');
      const dir = sharedDir(A, [renamed]);
      rmSync(renamed, { recursive: true });

      expect(pruneSharedDataRoots(home, WEEK_LATER)).toEqual([dir]);
      expect(existsSync(dir)).toBe(false);
    });

    it('keeps an orphaned directory that was used within the last week', () => {
      const renamed = checkout('app');
      const dir = sharedDir(A, [renamed]);
      rmSync(renamed, { recursive: true });

      expect(pruneSharedDataRoots(home)).toEqual([]);
      expect(existsSync(join(dir, 'cache'))).toBe(true);
      expect(readdirSync(join(dir, 'roots'))).toEqual([]);
    });

    it('counts a checkout that registered before it took the lock', () => {
      const gone = checkout('gone');
      const fresh = checkout('fresh');
      const dir = sharedDir(A, [gone]);
      rmSync(gone, { recursive: true });
      lockState.onLock = () => {
        lockState.onLock = undefined;
        record(A, fresh);
      };

      expect(pruneSharedDataRoots(home, WEEK_LATER)).toEqual([]);
      expect(readdirSync(join(dir, 'roots'))).toEqual([rootRecordName(fresh)]);
    });

    it('leaves directories that have no roots folder', () => {
      mkdirSync(join(home, A, 'cache'), { recursive: true });

      expect(pruneSharedDataRoots(home, WEEK_LATER)).toEqual([]);
      expect(existsSync(join(home, A))).toBe(true);
    });

    it('leaves entries that are not shared data directories', () => {
      const gone = checkout('gone');
      const dir = sharedDir('sockets', [gone]);
      rmSync(gone, { recursive: true });

      expect(pruneSharedDataRoots(home, WEEK_LATER)).toEqual([]);
      expect(existsSync(dir)).toBe(true);
    });

    it('does not follow a symlinked home directory', () => {
      const target = join(tmp, 'elsewhere');
      mkdirSync(join(target, A, 'roots'), { recursive: true, mode: 0o700 });
      rmSync(home, { recursive: true });
      symlinkSync(target, home);

      expect(pruneSharedDataRoots(home, WEEK_LATER)).toEqual([]);
      expect(existsSync(join(target, A))).toBe(true);
    });

    it('does not sweep without the lock', () => {
      const gone = checkout('gone');
      const dir = sharedDir(A, [gone]);
      rmSync(gone, { recursive: true });
      symlinkSync(join(tmp, 'planted'), join(home, 'shared-data.lock'));

      expect(pruneSharedDataRoots(home, WEEK_LATER)).toEqual([]);
      expect(existsSync(dir)).toBe(true);
      expect(existsSync(join(tmp, 'planted'))).toBe(false);
    });

    it('keeps a FIFO record without blocking', () => {
      if (process.platform === 'win32') {
        return;
      }
      const dir = sharedDir(A, []);
      mkdirSync(join(dir, 'roots'), { mode: 0o700 });
      execFileSync('mkfifo', [join(dir, 'roots', 'planted')]);

      expect(pruneSharedDataRoots(home, WEEK_LATER)).toEqual([]);
      expect(existsSync(dir)).toBe(true);
    });

    it('clears a leftover .tmp directory and sweeps on', () => {
      const gone = checkout('gone');
      const a = sharedDir(A, [gone]);
      const b = sharedDir(B, [gone]);
      rmSync(gone, { recursive: true });
      mkdirSync(join(a, 'roots', 'stuck.tmp', 'inner'), { recursive: true });

      expect(pruneSharedDataRoots(home, WEEK_LATER).sort()).toEqual(
        [a, b].sort()
      );
    });

    it('carries on past a directory it cannot read', () => {
      if (typeof process.getuid !== 'function' || process.getuid() === 0) {
        return;
      }
      const gone = checkout('gone');
      const a = sharedDir(A, [gone]);
      const b = sharedDir(B, [gone]);
      rmSync(gone, { recursive: true });
      chmodSync(join(a, 'roots'), 0o000);
      try {
        expect(pruneSharedDataRoots(home, WEEK_LATER)).toEqual([b]);
      } finally {
        chmodSync(join(a, 'roots'), 0o700);
      }
    });

    it('keeps a record whose checkout cannot be inspected', () => {
      if (typeof process.getuid !== 'function' || process.getuid() === 0) {
        return;
      }
      const parent = checkout('locked');
      const root = checkout('locked/app');
      const dir = sharedDir(A, [root]);
      chmodSync(parent, 0o000);
      try {
        expect(pruneSharedDataRoots(home, WEEK_LATER)).toEqual([]);
        expect(existsSync(join(dir, 'roots', rootRecordName(root)))).toBe(true);
      } finally {
        chmodSync(parent, 0o700);
      }
    });
  });
});
