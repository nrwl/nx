import { createHash, randomBytes } from 'crypto';
import {
  lstatSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import {
  ensureOwnedPrivateDir,
  isOwnedRealDirectory,
} from './owned-private-dir';

const ROOTS_DIR = 'roots';

/**
 * The record's file name. The hash suffix keeps it unique, since `/a-b/c` and
 * `/a/b-c` slug the same, and bounds its length.
 */
export function rootRecordName(root: string): string {
  const slug = root
    .replace(/[^A-Za-z0-9._]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 100);
  const hash = createHash('sha256').update(root).digest('hex').slice(0, 8);
  return slug ? `${slug}-${hash}` : hash;
}

/**
 * Records `root` as a checkout using `sharedDir`, so `nx reset` can tell when
 * no checkout is left. Best effort: sharing works without the record.
 */
export function recordSharedDataRoot(sharedDir: string, root: string): void {
  try {
    const rootsDir = join(sharedDir, ROOTS_DIR);
    if (ensureOwnedPrivateDir(rootsDir).status === 'refused') {
      return;
    }
    const record = join(rootsDir, rootRecordName(root));
    try {
      if (readFileSync(record, 'utf-8') === root) {
        return;
      }
    } catch {}
    // Renamed into place, so a crash never leaves a truncated record and a
    // symlink planted at the target is replaced rather than written through.
    const tmp = `${record}.${randomBytes(8).toString('hex')}.tmp`;
    writeFileSync(tmp, root, { flag: 'wx' });
    try {
      renameSync(tmp, record);
    } catch {
      unlinkSync(tmp);
    }
  } catch {}
}

/**
 * Drops each shared directory's records for checkouts that no longer exist,
 * and removes the directory once none remain. Directories without a `roots`
 * folder predate the records and are left alone. Returns the removed paths.
 */
export function pruneSharedDataRoots(homeDir: string): string[] {
  const removed: string[] = [];
  let entries: string[];
  try {
    entries = readdirSync(homeDir);
  } catch {
    return removed;
  }
  for (const entry of entries) {
    const sharedDir = join(homeDir, entry);
    const rootsDir = join(sharedDir, ROOTS_DIR);
    if (!isOwnedRealDirectory(sharedDir) || !isOwnedRealDirectory(rootsDir)) {
      continue;
    }
    let remaining = 0;
    for (const name of readdirSync(rootsDir)) {
      const record = join(rootsDir, name);
      if (name.endsWith('.tmp') || rootIsGone(record)) {
        rmSync(record, { force: true });
      } else {
        remaining++;
      }
    }
    if (remaining === 0) {
      rmSync(sharedDir, { recursive: true, force: true });
      removed.push(sharedDir);
    }
  }
  return removed;
}

/**
 * Only `ENOENT` counts as gone. A sandbox that can reach `~/.nx` but not the
 * checkout gets `EPERM`, and that checkout may still be using the directory.
 */
function rootIsGone(record: string): boolean {
  let root: string;
  try {
    root = readFileSync(record, 'utf-8');
  } catch {
    return false;
  }
  if (!root) {
    return true;
  }
  try {
    lstatSync(root);
    return false;
  } catch (e: any) {
    return e?.code === 'ENOENT';
  }
}
