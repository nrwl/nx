import { rmSync } from 'node:fs';
import type { FileMap } from '../../../../config/project-graph';
import {
  readUnresolvedImportFiles,
  unresolvedImportsCache,
  writeUnresolvedImportFiles,
} from './unresolved-imports-cache';

const { root, workspaceDataDirectory } = vi.hoisted(() => {
  const { mkdtempSync, realpathSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nx-unresolved-')));
  return { root, workspaceDataDirectory: join(root, 'workspace-data') };
});

vi.mock('../../../../utils/cache-directory', async (importOriginal) => ({
  ...(await importOriginal<
    typeof import('../../../../utils/cache-directory')
  >()),
  workspaceDataDirectory,
}));

function fileMap(files: Record<string, string>): FileMap {
  return {
    nonProjectFiles: [],
    projectFileMap: {
      proj: Object.entries(files).map(([file, hash]) => ({ file, hash })),
    },
  };
}

describe('unresolved imports cache', () => {
  afterEach(() => rmSync(unresolvedImportsCache, { force: true }));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('should record the unresolved files of a full pass', () => {
    const all = fileMap({ 'a.ts': 'a1', 'b.ts': 'b1' });

    writeUnresolvedImportFiles(all, all, new Set(['a.ts']));

    expect(readUnresolvedImportFiles()).toEqual({ 'a.ts': 'a1' });
  });

  it('should not write a partial pass without a previous record', () => {
    writeUnresolvedImportFiles(
      fileMap({ 'a.ts': 'a1', 'b.ts': 'b1' }),
      fileMap({ 'a.ts': 'a1' }),
      new Set(['a.ts'])
    );

    expect(readUnresolvedImportFiles()).toBeNull();
  });

  it('should keep unchanged files and replace processed ones on a partial pass', () => {
    const first = fileMap({
      'a.ts': 'a1',
      'b.ts': 'b1',
      'c.ts': 'c1',
      'd.ts': 'd1',
    });
    writeUnresolvedImportFiles(first, first, new Set(['a.ts', 'b.ts']));

    writeUnresolvedImportFiles(
      fileMap({ 'a.ts': 'a1', 'b.ts': 'b2', 'c.ts': 'c2', 'd.ts': 'd1' }),
      fileMap({ 'b.ts': 'b2', 'c.ts': 'c2' }),
      new Set(['c.ts'])
    );

    expect(readUnresolvedImportFiles()).toEqual({
      'a.ts': 'a1',
      'c.ts': 'c2',
    });
  });

  it('should drop files that no longer exist', () => {
    const first = fileMap({ 'a.ts': 'a1', 'b.ts': 'b1' });
    writeUnresolvedImportFiles(first, first, new Set(['a.ts', 'b.ts']));

    writeUnresolvedImportFiles(
      fileMap({ 'b.ts': 'b1' }),
      fileMap({}),
      new Set()
    );

    expect(readUnresolvedImportFiles()).toEqual({ 'b.ts': 'b1' });
  });
});
