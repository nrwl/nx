import { dirname, join } from 'node:path';
import { FileLock } from '../native-bindings';
import {
  homeDirIsDistinctFromSharedTmp,
  NX_HOME_TMP_DIR,
  NX_TMP_DIR,
  NX_USER_TMP_DIR,
} from './nx-tmp-dir';
import {
  describeRefusal,
  ensureOwnedPrivateDir,
  ensureSafeSharedRoot,
  isSafeAncestry,
} from './owned-private-dir';

/**
 * Opens `fileName` as a lock in this user's Nx temp folder, or in `~/.nx` when
 * that folder is refused or the file can't be opened there. Returns no lock,
 * and why, when neither works. Other accounts can hold the lock only if this
 * user opens its folder, or a folder above it, to them. WASM has no `FileLock`,
 * so check `IS_WASM` first.
 */
export function openUserLock(fileName: string): {
  lock: FileLock | null;
  problems: string[];
} {
  const problems: string[] = [];
  const shared = ensureSafeSharedRoot(NX_TMP_DIR);
  if (shared.status === 'ok') {
    const lock = openLockIn(NX_USER_TMP_DIR, fileName, problems);
    if (lock) {
      return { lock, problems };
    }
  } else {
    problems.push(describeRefusal(shared.refusal));
  }
  if (NX_HOME_TMP_DIR && homeDirIsDistinctFromSharedTmp()) {
    // A wait reopens the lock path, so an account that can write a level above
    // ~/.nx could swap in a lock it holds. ensureSafeSharedRoot judges /tmp/.nx.
    const ancestry = isSafeAncestry(dirname(NX_HOME_TMP_DIR));
    if (ancestry.status === 'refused') {
      problems.push(describeRefusal(ancestry.refusal));
    } else {
      const lock = openLockIn(NX_HOME_TMP_DIR, fileName, problems);
      if (lock) {
        return { lock, problems };
      }
    }
  }
  return { lock: null, problems };
}

// An existing private directory can pass the guard even when this process
// cannot create the lock file, so a failed open falls back as well.
function openLockIn(
  folder: string,
  fileName: string,
  problems: string[]
): FileLock | null {
  const owned = ensureOwnedPrivateDir(folder);
  if (owned.status === 'refused') {
    problems.push(describeRefusal(owned.refusal));
    return null;
  }
  const lockFile = join(folder, fileName);
  try {
    return new FileLock(lockFile);
  } catch (e) {
    problems.push(
      `could not open ${lockFile}: ${e instanceof Error ? e.message : String(e)}`
    );
    return null;
  }
}
