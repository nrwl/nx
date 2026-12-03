import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  pruneSharedDataRoots,
  recordSharedDataRoot,
  rootRecordName,
} from './shared-data-roots';

describe('shared data roots', () => {
  let tmp: string;
  let home: string;

  beforeEach(() => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'nx-shared-roots-')));
    home = join(tmp, '.nx');
    mkdirSync(home, { mode: 0o700 });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  function checkout(name: string): string {
    const root = join(tmp, name);
    mkdirSync(root, { recursive: true });
    return root;
  }

  function sharedDir(name: string, roots: string[]): string {
    const dir = join(home, name);
    mkdirSync(join(dir, 'cache'), { recursive: true, mode: 0o700 });
    for (const root of roots) {
      recordSharedDataRoot(dir, root);
    }
    return dir;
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
      const dir = sharedDir('a1', [root]);

      expect(
        readFileSync(join(dir, 'roots', rootRecordName(root)), 'utf-8')
      ).toEqual(root);
    });

    it('writes one record per checkout and repeats are no-ops', () => {
      const app = checkout('app');
      const worktree = checkout('worktrees/feature');
      const dir = sharedDir('a1', [app, worktree, app]);

      expect(readdirSync(join(dir, 'roots')).sort()).toEqual(
        [rootRecordName(app), rootRecordName(worktree)].sort()
      );
    });

    it('repairs a record whose contents are wrong', () => {
      const root = checkout('app');
      const dir = sharedDir('a1', [root]);
      const record = join(dir, 'roots', rootRecordName(root));
      writeFileSync(record, '');

      recordSharedDataRoot(dir, root);

      expect(readFileSync(record, 'utf-8')).toEqual(root);
    });
  });

  describe('pruneSharedDataRoots', () => {
    it('drops records of deleted checkouts and keeps the directory', () => {
      const app = checkout('app');
      const gone = checkout('gone');
      const dir = sharedDir('a1', [app, gone]);
      rmSync(gone, { recursive: true });

      expect(pruneSharedDataRoots(home)).toEqual([]);
      expect(readdirSync(join(dir, 'roots'))).toEqual([rootRecordName(app)]);
      expect(existsSync(join(dir, 'cache'))).toBe(true);
    });

    it('removes the whole directory once no checkout is left', () => {
      const renamed = checkout('app');
      const dir = sharedDir('a1', [renamed]);
      rmSync(renamed, { recursive: true });

      expect(pruneSharedDataRoots(home)).toEqual([dir]);
      expect(existsSync(dir)).toBe(false);
    });

    it('leaves directories that have no roots folder', () => {
      const legacy = join(home, 'legacy');
      mkdirSync(join(legacy, 'cache'), { recursive: true });

      expect(pruneSharedDataRoots(home)).toEqual([]);
      expect(existsSync(legacy)).toBe(true);
    });

    it('keeps a record whose checkout cannot be inspected', () => {
      if (typeof process.getuid !== 'function' || process.getuid() === 0) {
        return;
      }
      const parent = checkout('locked');
      const root = checkout('locked/app');
      const dir = sharedDir('a1', [root]);
      chmodSync(parent, 0o000);
      try {
        expect(pruneSharedDataRoots(home)).toEqual([]);
        expect(existsSync(join(dir, 'roots', rootRecordName(root)))).toBe(true);
      } finally {
        chmodSync(parent, 0o700);
      }
    });
  });
});
