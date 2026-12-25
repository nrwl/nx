import { createHash, randomBytes } from 'crypto';
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { FileLock, IS_WASM } from '../native';
import {
  ensureOwnedPrivateDir,
  isOwnedRealDirectory,
} from './owned-private-dir';

/** The data a repository's checkouts share, each in its own directory. */
export type SharedDataKind = 'cache' | 'workspace-data';

/**
 * The directory each kind gets under the shared root. `workspace-data` is the
 * checkout-local name and stays that way in a checkout; what moves to the shared
 * root is only the DB, so it is named for what it holds.
 */
export const SHARED_SEGMENT: Record<SharedDataKind, string> = {
  cache: 'cache',
  'workspace-data': 'databases',
};

const ROOTS_DIR = 'roots';

/** Serializes registering a checkout against reclaiming its directory. */
const LOCK_FILE = 'shared-data.lock';

/** `sharedDirName` output. Nothing else under `~/.nx` or `NX_HOME` is ever reclaimed. */
const SHARED_DIR_NAME = /^[0-9a-f]{16}$/;

/**
 * Nx 23.2.0 and later write a probe into every shared leaf on each run, but
 * only this version records its checkout. A directory with no live record is
 * reclaimed only once no older Nx has touched it for this long either.
 */
const IDLE_BEFORE_RECLAIM_MS = 7 * 24 * 60 * 60 * 1000;

const MAX_RECORD_BYTES = 64 * 1024;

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
 * Records `root` as a checkout using `<homeDir>/<dirName>`, so `nx reset` can
 * tell when no checkout is left. Best effort: sharing works without the record.
 *
 * A new record is written under the lock `nx reset` holds while it reclaims,
 * after `establish` recreates the shared layout, so a sweep that deleted the
 * directory while this waited leaves nothing behind that this checkout uses.
 */
export function recordSharedDataRoot(
  homeDir: string,
  dirName: string,
  root: string,
  establish: () => boolean
): void {
  const rootsDir = join(homeDir, dirName, ROOTS_DIR);
  const record = join(rootsDir, rootRecordName(root));
  // Every record is written under the lock, and a sweep keeps the directory
  // of any checkout that still exists, so an existing record is safe as is.
  if (readRecord(record) === root) {
    return;
  }
  const unlock = lockSharedData(homeDir);
  try {
    if (establish()) {
      writeRecord(rootsDir, record, root);
    }
  } catch {
  } finally {
    unlock?.();
  }
}

function writeRecord(rootsDir: string, record: string, root: string): void {
  if (ensureOwnedPrivateDir(rootsDir).status === 'refused') {
    return;
  }
  // Renamed into place, so a crash never leaves a truncated record and a
  // symlink planted at the target is replaced rather than written through.
  const tmp = `${record}.${randomBytes(8).toString('hex')}.tmp`;
  writeFileSync(tmp, root, { flag: 'wx' });
  try {
    renameSync(tmp, record);
  } catch {
    unlinkSync(tmp);
  }
}

/**
 * Drops each shared directory's records for checkouts that no longer exist,
 * and removes the directory once none remain and it has been idle for a week.
 * Directories without a `roots` folder predate the records and are left alone.
 * Returns the removed paths.
 */
export function pruneSharedDataRoots(
  homeDir: string,
  now = Date.now()
): string[] {
  const removed: string[] = [];
  // A symlinked `~/.nx` would aim the recursive delete at its target.
  if (!isOwnedRealDirectory(homeDir)) {
    return removed;
  }
  let entries: string[];
  try {
    entries = readdirSync(homeDir).filter((e) => SHARED_DIR_NAME.test(e));
  } catch {
    return removed;
  }
  if (entries.length === 0) {
    return removed;
  }
  // Without the lock a checkout could register between the count and the
  // delete, so there is no sweep at all.
  const unlock = lockSharedData(homeDir);
  if (!unlock) {
    return removed;
  }
  try {
    for (const entry of entries) {
      const sharedDir = join(homeDir, entry);
      try {
        if (reclaimIfOrphaned(sharedDir, now)) {
          removed.push(sharedDir);
        }
      } catch {
        // EBUSY on Windows, or an entry changing underneath. One directory
        // does not stop the rest.
      }
    }
  } finally {
    unlock();
  }
  return removed;
}

function reclaimIfOrphaned(sharedDir: string, now: number): boolean {
  const rootsDir = join(sharedDir, ROOTS_DIR);
  if (!isOwnedRealDirectory(sharedDir) || !isOwnedRealDirectory(rootsDir)) {
    return false;
  }
  let remaining = 0;
  for (const name of readdirSync(rootsDir)) {
    const record = join(rootsDir, name);
    // Records are written under the lock this holds, so a `.tmp` is a write
    // that died rather than one in flight.
    if (name.endsWith('.tmp') || rootIsGone(record)) {
      rmSync(record, { recursive: true, force: true });
    } else {
      remaining++;
    }
  }
  if (remaining > 0 || usedSince(sharedDir, now - IDLE_BEFORE_RECLAIM_MS)) {
    return false;
  }
  rmSync(sharedDir, { recursive: true, force: true });
  return true;
}

function usedSince(sharedDir: string, cutoff: number): boolean {
  return Object.values(SHARED_SEGMENT).some((segment) => {
    try {
      return lstatSync(join(sharedDir, segment)).mtimeMs >= cutoff;
    } catch {
      return false;
    }
  });
}

/**
 * Only `ENOENT` counts as gone. A sandbox that can reach `~/.nx` but not the
 * checkout gets `EPERM`, and that checkout may still be using the directory.
 */
function rootIsGone(record: string): boolean {
  const root = readRecord(record);
  if (root === null) {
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

/**
 * The record's contents, or null for anything but a regular file.
 * `O_NONBLOCK` stops a planted FIFO blocking the open.
 */
function readRecord(record: string): string | null {
  let fd: number;
  try {
    fd = openSync(
      record,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
  } catch {
    return null;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size > MAX_RECORD_BYTES) {
      return null;
    }
    return readFileSync(fd, 'utf-8');
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

/**
 * Takes the lock and returns its release, or null when it cannot be taken
 * safely: WASM has no `FileLock`, and a lock path that is not a regular file
 * was planted.
 */
function lockSharedData(homeDir: string): (() => void) | null {
  if (IS_WASM) {
    return null;
  }
  const path = join(homeDir, LOCK_FILE);
  try {
    if (!lstatSync(path).isFile()) {
      return null;
    }
  } catch (e: any) {
    if (e?.code !== 'ENOENT') {
      return null;
    }
  }
  try {
    const lock = new FileLock(path);
    lock.lock();
    return () => lock.unlock();
  } catch {
    return null;
  }
}
