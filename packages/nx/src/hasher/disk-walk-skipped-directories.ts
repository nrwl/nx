import { isAbsolute, relative, sep } from 'path';
import { configuredDataDirectoryPaths } from '../utils/cache-directory';
import { canonicalDir } from '../utils/owned-private-dir';

// The walker vetoes these wherever it walks, so naming them again buys
// nothing.
const WALKER_DEFAULTS = new Set(['.nx/cache', '.nx/workspace-data']);

/**
 * Workspace-relative directories a disk-backed fileset walk never enters: the
 * Nx cache and workspace-data locations when they sit inside the workspace
 * somewhere other than their default spots under `.nx`. One outside the
 * workspace is left out, since no walk reaches it.
 */
export function diskWalkSkippedDirectories(workspaceRoot: string): string[] {
  // Canonical on both sides, so a path spelled through a symlink still
  // compares as inside.
  const root = canonicalDir(workspaceRoot);
  const inside: string[] = [];
  for (const dir of configuredDataDirectoryPaths(workspaceRoot)) {
    const rel = relative(root, canonicalDir(dir));
    if (
      rel &&
      rel !== '..' &&
      !rel.startsWith('..' + sep) &&
      !isAbsolute(rel)
    ) {
      const posix = rel.replace(/\\/g, '/');
      if (!WALKER_DEFAULTS.has(posix)) inside.push(posix);
    }
  }
  return inside;
}
