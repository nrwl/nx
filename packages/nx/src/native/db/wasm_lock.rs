//! Removes SQLite's WASI lock when the process that took it is gone. The lock
//! holds an empty file named by its owner's pid: see `lock_owner`.

use super::lock_owner::lock_dir;
use crate::native::utils::process_id;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};
use tracing::debug;

/// The owner names itself just after taking the lock.
const UNNAMED_LOCK_STALE_AFTER: Duration = Duration::from_secs(10);
/// A running owner's pid may belong to an unrelated process that reused it.
const LOCK_STALE_WHILE_OWNER_RUNS: Duration = Duration::from_secs(10 * 60);

/// Removes SQLite's lock on `db_path` when the process that took it is gone.
/// A lock named by this process's pid is its own only if `holds_a_lock`; else an
/// earlier process with the same pid left it. `is_alive` is `None` when it can't
/// tell, which counts as running.
pub(super) fn remove_stale_sqlite_lock(
    db_path: &Path,
    holds_a_lock: bool,
    is_alive: impl Fn(u32) -> Option<bool>,
) {
    let lock_dir = lock_dir(db_path);
    let Ok(entries) = fs::read_dir(&lock_dir) else {
        return;
    };
    let names: Vec<PathBuf> = entries.flatten().map(|entry| entry.path()).collect();
    let pids: Vec<u32> = names
        .iter()
        .filter_map(|name| name.file_name()?.to_str()?.parse().ok())
        .collect();
    let stale_after = if pids.is_empty() {
        Some(UNNAMED_LOCK_STALE_AFTER)
    } else if pids.iter().any(|&pid| {
        if pid == process_id() {
            holds_a_lock
        } else {
            is_alive(pid) != Some(false)
        }
    }) {
        Some(LOCK_STALE_WHILE_OWNER_RUNS)
    } else {
        None
    };
    let stale = stale_after.is_none_or(|age| taken_before(&lock_dir, SystemTime::now() - age));
    if !stale {
        return;
    }
    // Only the names read above: a new owner's name keeps its lock from removal.
    for name in &names {
        fs::remove_file(name).ok();
    }
    match remove_lock_dir(&lock_dir) {
        Ok(true) => debug!("Removed a stale database lock at {:?}", lock_dir),
        Ok(false) => {}
        Err(e) => debug!(
            "Unable to remove the database lock at {:?}: {}",
            lock_dir, e
        ),
    }
}

/// Recovers under the setup lock, so two processes never clear the same lock at
/// once: one could remove the lock the other just took, before it is named.
#[cfg(target_arch = "wasm32")]
pub(super) fn remove_stale_sqlite_lock_when_busy(db_path: &Path) {
    use super::initialize::{create_lock_file, holds_setup_lock, unlock_file};
    let setup_lock = if holds_setup_lock() {
        None
    } else {
        match create_lock_file(db_path) {
            Ok(setup_lock) => Some(setup_lock),
            Err(e) => {
                debug!(
                    "Unable to take the setup lock to recover the database lock: {}",
                    e
                );
                return;
            }
        }
    };
    remove_stale_sqlite_lock(
        db_path,
        super::lock_owner::holds_a_lock(),
        crate::native::utils::process_is_alive,
    );
    if let Some(setup_lock) = setup_lock {
        unlock_file(&setup_lock);
    }
}

/// Removes `lock_dir` if it was taken before `cutoff`.
#[cfg(any(target_arch = "wasm32", test))]
pub(super) fn remove_stale_lock_dir(lock_dir: &Path, cutoff: SystemTime) -> io::Result<bool> {
    if taken_before(lock_dir, cutoff) {
        remove_lock_dir(lock_dir)
    } else {
        Ok(false)
    }
}

fn taken_before(lock_dir: &Path, cutoff: SystemTime) -> bool {
    fs::metadata(lock_dir)
        .and_then(|m| m.modified())
        .is_ok_and(|taken| taken < cutoff)
}

fn remove_lock_dir(lock_dir: &Path) -> io::Result<bool> {
    match fs::remove_dir(lock_dir) {
        Ok(()) => Ok(true),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    struct Lock {
        _dir: TempDir,
        db: PathBuf,
    }

    fn lock_named(names: &[String]) -> Lock {
        let dir = TempDir::new().unwrap();
        let db = dir.path().join("test.db");
        fs::create_dir(lock_dir(&db)).unwrap();
        for name in names {
            fs::write(lock_dir(&db).join(name), []).unwrap();
        }
        Lock { _dir: dir, db }
    }

    fn age(lock: &Lock, by: Duration) {
        fs::File::open(lock_dir(&lock.db))
            .unwrap()
            .set_modified(SystemTime::now() - by)
            .unwrap();
    }

    fn removed(lock: &Lock, is_alive: impl Fn(u32) -> Option<bool>) -> bool {
        removed_holding(lock, false, is_alive)
    }

    fn removed_holding(
        lock: &Lock,
        holds_a_lock: bool,
        is_alive: impl Fn(u32) -> Option<bool>,
    ) -> bool {
        remove_stale_sqlite_lock(&lock.db, holds_a_lock, is_alive);
        !lock_dir(&lock.db).exists()
    }

    const EXITED: fn(u32) -> Option<bool> = |_| Some(false);
    const RUNNING: fn(u32) -> Option<bool> = |_| Some(true);
    const UNKNOWN: fn(u32) -> Option<bool> = |_| None;

    #[test]
    fn removes_a_lock_whose_owner_exited() {
        assert!(removed(&lock_named(&["123".into()]), EXITED));
    }

    #[test]
    fn keeps_a_lock_whose_owner_runs_until_it_is_very_old() {
        let lock = lock_named(&["123".into()]);
        assert!(!removed(&lock, RUNNING));
        age(&lock, Duration::from_secs(9 * 60));
        assert!(!removed(&lock, RUNNING));
        age(&lock, Duration::from_secs(11 * 60));
        assert!(removed(&lock, RUNNING));
    }

    #[test]
    fn counts_an_owner_it_cannot_check_as_running() {
        assert!(!removed(&lock_named(&["123".into()]), UNKNOWN));
    }

    #[test]
    fn counts_this_process_as_running_while_it_holds_a_lock() {
        let lock = lock_named(&[process_id().to_string()]);
        assert!(!removed_holding(&lock, true, EXITED));
    }

    #[test]
    fn removes_a_lock_named_by_this_pid_that_this_process_does_not_hold() {
        let lock = lock_named(&[process_id().to_string()]);
        assert!(removed_holding(&lock, false, RUNNING));
    }

    #[test]
    fn keeps_an_unnamed_lock_while_its_owner_may_be_naming_it() {
        let lock = lock_named(&[]);
        assert!(!removed(&lock, EXITED));
        age(&lock, Duration::from_secs(60));
        assert!(removed(&lock, EXITED));
    }

    #[test]
    fn removes_names_that_are_not_pids_with_a_stale_lock() {
        let lock = lock_named(&["123".into(), ".DS_Store".into()]);
        assert!(removed(&lock, EXITED));
    }

    #[test]
    fn ignores_a_missing_lock() {
        let dir = TempDir::new().unwrap();
        remove_stale_sqlite_lock(&dir.path().join("test.db"), false, EXITED);
    }
}
