import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

const dirs = vi.hoisted(() => ({ configured: [] as string[] }));
vi.mock('../utils/cache-directory', () => ({
  configuredCacheDirectory: () => dirs.configured[0],
  configuredWorkspaceDataDirectory: () => dirs.configured[1],
}));

import { diskWalkSkippedDirectories } from './disk-walk-skipped-directories';

describe('diskWalkSkippedDirectories', () => {
  const root = join('/', 'w');

  it('is empty at the default spots, which the walker skips anyway', () => {
    dirs.configured = [
      join(root, '.nx', 'cache'),
      join(root, '.nx', 'workspace-data'),
    ];
    expect(diskWalkSkippedDirectories(root)).toEqual([]);
  });

  it('names a relocated directory, workspace-relative with forward slashes', () => {
    dirs.configured = [
      join(root, 'tmp', 'nx-cache'),
      join(root, 'tmp', 'nx-data'),
    ];
    expect(diskWalkSkippedDirectories(root)).toEqual([
      'tmp/nx-cache',
      'tmp/nx-data',
    ]);
  });

  // No walk reaches outside the workspace, so naming it would only widen the
  // list a walk has to check per directory.
  it('leaves out a directory outside the workspace', () => {
    dirs.configured = [
      join('/', 'var', 'tmp', 'nx-cache'),
      join(root, 'tmp', 'nx-data'),
    ];
    expect(diskWalkSkippedDirectories(root)).toEqual(['tmp/nx-data']);
  });

  it('names a directory under a symlinked subdirectory that leads outside', () => {
    const temp = mkdtempSync(join(tmpdir(), 'skipped-dirs-'));
    try {
      const workspace = join(temp, 'workspace');
      mkdirSync(workspace);
      mkdirSync(join(temp, 'scratch'));
      symlinkSync(join(temp, 'scratch'), join(workspace, 'tmp'));
      dirs.configured = [join(workspace, 'tmp', 'nx-cache')];
      expect(diskWalkSkippedDirectories(workspace)).toEqual(['tmp/nx-cache']);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });

  it('names a directory spelled through a symlink to the workspace', () => {
    const temp = mkdtempSync(join(tmpdir(), 'skipped-dirs-'));
    try {
      const workspace = join(temp, 'workspace');
      mkdirSync(workspace);
      symlinkSync(workspace, join(temp, 'link'));
      dirs.configured = [join(temp, 'link', 'tmp', 'nx-cache')];
      expect(diskWalkSkippedDirectories(workspace)).toEqual(['tmp/nx-cache']);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
