import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { FileMap } from '../../../../config/project-graph';
import { workspaceDataDirectory } from '../../../../utils/cache-directory';
import { readJsonFile } from '../../../../utils/fileutils';
import { safeWriteFileCache } from '../../../../utils/plugin-cache-utils';

/**
 * Maps each file with an import, other than a Node built-in, that resolved to
 * no project or external node to the hash the file had then.
 */
export type UnresolvedImportFiles = Record<string, string>;

export const unresolvedImportsCache = join(
  workspaceDataDirectory,
  'js-unresolved-imports.json'
);

export function readUnresolvedImportFiles(): UnresolvedImportFiles | null {
  if (!existsSync(unresolvedImportsCache)) {
    return null;
  }
  try {
    return readJsonFile<UnresolvedImportFiles>(unresolvedImportsCache);
  } catch {
    return null;
  }
}

/**
 * Records `unresolvedFiles` for the files in `filesToProcess` and keeps the
 * previous entries of unchanged files.
 */
export function writeUnresolvedImportFiles(
  fileMap: FileMap,
  filesToProcess: FileMap,
  unresolvedFiles: Set<string>
): void {
  const processed = new Set<string>();
  for (const files of Object.values(filesToProcess.projectFileMap)) {
    for (const { file } of files) {
      processed.add(file);
    }
  }

  const allFiles = Object.values(fileMap.projectFileMap).flat();
  const previous = readUnresolvedImportFiles();
  // Without a previous record, an unprocessed file's imports are unknown, and
  // a partial record would read as "no unresolved imports" for it.
  if (!previous && allFiles.some(({ file }) => !processed.has(file))) {
    return;
  }

  const next: UnresolvedImportFiles = {};
  for (const { file, hash } of allFiles) {
    if (processed.has(file)) {
      if (unresolvedFiles.has(file)) {
        next[file] = hash;
      }
    } else if (previous?.[file] === hash) {
      next[file] = hash;
    }
  }
  safeWriteFileCache(unresolvedImportsCache, JSON.stringify(next));
}
