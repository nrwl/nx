import { isAbsolute, relative, sep } from 'path';
import {
  configuredCacheDirectory,
  configuredWorkspaceDataDirectory,
} from '../utils/cache-directory';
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
  const root = canonicalDir(workspaceRoot);
  const inside = new Set<string>();
  // The configured paths, not the trust-checked ones: the check can create
  // and refuse directories, and this only compares paths.
  for (const dir of [
    configuredCacheDirectory(workspaceRoot),
    configuredWorkspaceDataDirectory(workspaceRoot),
  ]) {
    if (dir === undefined) continue;
    // As written for a dir under a symlinked subdirectory the walk enters,
    // canonical for one spelled through a symlink to the workspace.
    for (const rel of [
      relative(workspaceRoot, dir),
      relative(root, canonicalDir(dir)),
    ]) {
      if (
        rel &&
        rel !== '..' &&
        !rel.startsWith('..' + sep) &&
        !isAbsolute(rel)
      ) {
        const posix = rel.replace(/\\/g, '/');
        if (!WALKER_DEFAULTS.has(posix)) inside.add(posix);
      }
    }
  }
  return [...inside];
}
