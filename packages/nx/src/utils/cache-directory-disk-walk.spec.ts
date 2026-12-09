import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { diskWalkSkippedDirectories } from './cache-directory';

const configure = ([cache, data]: (string | undefined)[]) => {
  if (cache) process.env.NX_CACHE_DIRECTORY = cache;
  else delete process.env.NX_CACHE_DIRECTORY;
  if (data) process.env.NX_WORKSPACE_DATA_DIRECTORY = data;
  else delete process.env.NX_WORKSPACE_DATA_DIRECTORY;
};

describe('diskWalkSkippedDirectories', () => {
  const root = join('/', 'w');

  beforeEach(() => delete process.env.NX_PROJECT_GRAPH_CACHE_DIRECTORY);
  afterEach(() => configure([]));

  it('is empty when nothing is configured', () => {
    configure([]);
    expect(diskWalkSkippedDirectories(root)).toEqual([]);
  });

  it('names a relocated directory, workspace-relative with forward slashes', () => {
    configure([join(root, 'tmp', 'nx-cache'), join(root, 'tmp', 'nx-data')]);
    expect(diskWalkSkippedDirectories(root)).toEqual([
      'tmp/nx-cache',
      'tmp/nx-data',
    ]);
  });

  // No walk reaches outside the workspace, so naming it would only widen the
  // list a walk has to check per directory.
  it('leaves out a directory outside the workspace', () => {
    configure([
      join('/', 'var', 'tmp', 'nx-cache'),
      join(root, 'tmp', 'nx-data'),
    ]);
    expect(diskWalkSkippedDirectories(root)).toEqual(['tmp/nx-data']);
  });

  it('names a directory under a symlinked subdirectory that leads outside', () => {
    const temp = mkdtempSync(join(tmpdir(), 'skipped-dirs-'));
    try {
      const workspace = join(temp, 'workspace');
      mkdirSync(workspace);
      mkdirSync(join(temp, 'scratch'));
      symlinkSync(join(temp, 'scratch'), join(workspace, 'tmp'));
      configure([join(workspace, 'tmp', 'nx-cache')]);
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
      configure([join(temp, 'link', 'tmp', 'nx-cache')]);
      expect(diskWalkSkippedDirectories(workspace)).toEqual(['tmp/nx-cache']);
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
});
