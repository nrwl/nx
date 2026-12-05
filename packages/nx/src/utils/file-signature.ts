import { statSync } from 'node:fs';

/**
 * Identifies a file's current contents by its stat data alone, or `null` when
 * the file is missing. A rewrite changes at least one of the fields, so an
 * equal signature means the file can be skipped without reading it.
 */
export function fileSignature(path: string): string | null {
  const stats = statSync(path, { throwIfNoEntry: false });
  return stats
    ? `${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`
    : null;
}
