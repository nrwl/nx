import { execFileSync } from 'child_process';
import { lstatSync, readlinkSync } from 'fs';
import { isAbsolute, join, posix, relative, sep } from 'path';
import type { FileChange } from '../../generators/tree';
import { hashFile } from '../../native-bindings';
import { cacheDir, workspaceDataDirectory } from '../../utils/cache-directory';
import { getGitRootRelativePath } from '../../utils/git-utils';
import { migrateCommitExcludes } from './migrate-commits';

interface FileState {
  exists: boolean;
  content: string | null;
}

interface ListedFile extends FileState {
  inHead: boolean;
}

export interface WorkingTreeSnapshot {
  prefix: string;
  excludes: string[];
  files: Map<string, ListedFile>;
}

/**
 * Records the files `git status` lists in the workspace with a hash of their
 * content, so `workingTreeChangesSince` can tell what changed on disk
 * afterwards. Null outside a git repository or when git fails.
 */
export function snapshotWorkingTree(root: string): WorkingTreeSnapshot | null {
  const prefix = getGitRootRelativePath(root);
  if (prefix === null) {
    return null;
  }
  const excludes = [
    ...migrateCommitExcludes(root),
    ...nxDataDirectoriesIn(root),
  ];
  const files = readListedFiles(root, prefix, excludes);
  return files && { prefix, excludes, files };
}

/**
 * The files created, updated or deleted on disk since `before`, leaving out
 * the paths in `reported`. A file that already had uncommitted changes counts
 * only if its content changed after the snapshot.
 */
export function workingTreeChangesSince(
  root: string,
  before: WorkingTreeSnapshot | null,
  reported: FileChange[]
): FileChange[] {
  const after = before && readListedFiles(root, before.prefix, before.excludes);
  if (!before || !after) {
    return [];
  }
  const reportedPaths = new Set(reported.map((change) => change.path));
  const changes: FileChange[] = [];
  const check = (path: string, existedBefore: boolean, now: FileState) => {
    const was = before.files.get(path);
    if (
      reportedPaths.has(path) ||
      (was && was.exists === now.exists && was.content === now.content) ||
      (!existedBefore && !now.exists)
    ) {
      return;
    }
    const type = !existedBefore ? 'CREATE' : now.exists ? 'UPDATE' : 'DELETE';
    changes.push({
      path,
      type,
      content: type === 'DELETE' ? null : Buffer.alloc(0),
    });
  };
  for (const [path, now] of after) {
    check(path, before.files.get(path)?.exists ?? now.inHead, now);
  }
  // A file listed only before now matches HEAD again or became ignored.
  for (const [path, was] of before.files) {
    if (!after.has(path)) {
      check(path, was.exists, readFileState(root, path));
    }
  }
  return changes.sort((a, b) => a.path.localeCompare(b.path));
}

// Nx can write to these while a migration runs, e.g. the project graph an
// Angular migration builds.
function nxDataDirectoriesIn(root: string): string[] {
  return [cacheDir, workspaceDataDirectory]
    .map((directory) => relative(root, directory))
    .filter(
      (directory) =>
        directory && !directory.startsWith('..') && !isAbsolute(directory)
    )
    .map((directory) => directory.split(sep).join(posix.sep));
}

function readListedFiles(
  root: string,
  prefix: string,
  excludes: string[]
): Map<string, ListedFile> | null {
  let output: string;
  try {
    output = execFileSync(
      'git',
      [
        'status',
        '--porcelain',
        '-z',
        '--untracked-files=all',
        // `git add -A` can't stage edits inside a submodule, only a change to
        // the commit it points at.
        '--ignore-submodules=dirty',
        '--',
        '.',
        ...excludes.map((path) => `:(exclude)${path}`),
      ],
      {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        maxBuffer: 64 * 1024 * 1024,
        // Stops `git status` from writing back its refreshed index, which
        // takes the index lock.
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      }
    );
  } catch {
    return null;
  }
  const files = new Map<string, ListedFile>();
  const fields = output.split('\0');
  const add = (gitPath: string, inHead: boolean) => {
    // Paths are relative to the repository root, not the workspace.
    const path = prefix ? posix.relative(prefix, gitPath) : gitPath;
    files.set(path, { inHead, ...readFileState(root, path) });
  };
  for (let i = 0; i < fields.length; i++) {
    if (!fields[i]) {
      continue;
    }
    const status = fields[i].slice(0, 2);
    // Untracked, added, and renamed or copied destinations are not in HEAD.
    add(fields[i].slice(3), !/[?ARC]/.test(status));
    // The source of a rename or copy follows as its own field.
    if (/[RC]/.test(status)) {
      add(fields[++i], true);
    }
  }
  return files;
}

function readFileState(root: string, path: string): FileState {
  const fullPath = join(root, path);
  try {
    const stats = lstatSync(fullPath, { throwIfNoEntry: false });
    if (!stats) {
      return { exists: false, content: null };
    }
    if (stats.isSymbolicLink()) {
      return { exists: true, content: `link:${readlinkSync(fullPath)}` };
    }
    if (stats.isDirectory()) {
      // Git lists a directory itself only for a submodule or nested
      // repository. Any other directory replaced the listed file.
      return lstatSync(join(fullPath, '.git'), { throwIfNoEntry: false })
        ? { exists: true, content: `commit:${checkedOutCommit(fullPath)}` }
        : { exists: false, content: null };
    }
    const executable = (stats.mode & 0o111) !== 0;
    return {
      exists: true,
      content: `${hashFile(fullPath)}:${executable ? 'x' : '-'}`,
    };
  } catch (error) {
    // A file replaced a directory on the listed path.
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') {
      return { exists: false, content: null };
    }
    return { exists: true, content: 'unreadable' };
  }
}

// Moving a submodule to another commit is a change even when its checkout
// already differed from the commit the parent records.
function checkedOutCommit(directory: string): string | null {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: directory,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
  } catch {
    // A nested repository with no commits yet.
    return null;
  }
}
