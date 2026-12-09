import { relative } from 'path';
import {
  configuredCacheDirectory,
  configuredWorkspaceDataDirectory,
  isWithin,
} from '../utils/cache-directory';
import { canonicalDir } from '../utils/owned-private-dir';

/**
 * Workspace-relative directories a disk-backed fileset walk never enters: the
 * configured Nx cache and workspace-data locations inside the workspace. One
 * outside the workspace is left out, since no walk reaches it.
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
    for (const [path, from] of [
      [dir, workspaceRoot],
      [canonicalDir(dir), root],
    ]) {
      const rel = relative(from, path);
      if (rel && isWithin(path, from)) inside.add(rel.replace(/\\/g, '/'));
    }
  }
  return [...inside];
}
