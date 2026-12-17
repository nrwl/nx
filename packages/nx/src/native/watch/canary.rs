//! Canary files that tell a settled flush when the watch has caught up.
//!
//! A flush writes a file with a name it never used before and waits for the
//! watch to report it. The backend delivers events in the order the kernel
//! saw them, so every write made before the flush has arrived by then.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub(crate) const CANARY_DIR_NAME: &str = "watch-canaries";

static SESSIONS: AtomicU64 = AtomicU64::new(0);

/// Unique to this session, so a file left by an earlier process that had the
/// same pid, or by another session in this one, never parses as its canary.
fn session_prefix() -> String {
    let started = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_nanos());
    let session = SESSIONS.fetch_add(1, Ordering::Relaxed);
    format!("{}-{started}-{session}-", std::process::id())
}

pub(crate) struct Canaries {
    dir: PathBuf,
    prefix: String,
    next: u64,
    seen: Option<u64>,
    planted: Vec<PathBuf>,
}

impl Canaries {
    /// The canaries live in `<parent>/watch-canaries`. `None` when that
    /// directory cannot be created, or is not under the watched `origin`
    /// (canonical), since the watch would never report them.
    pub(crate) fn new(parent: &Path, origin: &Path) -> Option<Self> {
        let dir = parent.join(CANARY_DIR_NAME);
        fs::create_dir_all(&dir).ok()?;
        let dir = dunce::canonicalize(&dir).ok()?;
        if !dir.starts_with(origin) {
            return None;
        }
        // Left by a process that exited mid-flush.
        if let Ok(entries) = fs::read_dir(&dir) {
            for entry in entries.flatten() {
                let _ = fs::remove_file(entry.path());
            }
        }
        Some(Self {
            dir,
            prefix: session_prefix(),
            next: 0,
            seen: None,
            planted: Vec::new(),
        })
    }

    #[cfg_attr(any(target_os = "macos", target_os = "windows"), allow(dead_code))]
    pub(crate) fn dir(&self) -> &Path {
        &self.dir
    }

    /// Writes the next canary and returns its id, or `None` if the write failed.
    pub(crate) fn plant(&mut self) -> Option<u64> {
        let id = self.next;
        self.next += 1;
        let path = self.dir.join(format!("{}{id}", self.prefix));
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .ok()?;
        self.planted.push(path);
        Some(id)
    }

    /// Records a canary among an event's paths.
    pub(crate) fn observe(&mut self, path: &Path) {
        if path.parent() != Some(self.dir.as_path()) {
            return;
        }
        let id = path
            .file_name()
            .and_then(|name| name.to_str())
            .and_then(|name| name.strip_prefix(&self.prefix))
            .and_then(|id| id.parse::<u64>().ok());
        if let Some(id) = id {
            self.seen = Some(self.seen.map_or(id, |seen| seen.max(id)));
        }
    }

    pub(crate) fn has_seen(&self, id: u64) -> bool {
        self.seen.is_some_and(|seen| seen >= id)
    }

    /// Deletes the canaries planted so far.
    pub(crate) fn clear(&mut self) {
        for path in self.planted.drain(..) {
            let _ = fs::remove_file(path);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn canaries(root: &Path) -> Canaries {
        let root = dunce::canonicalize(root).unwrap();
        Canaries::new(&root.join(".nx/workspace-data"), &root).unwrap()
    }

    #[test]
    fn each_canary_has_a_new_name() {
        let root = tempfile::tempdir().unwrap();
        let mut canaries = canaries(root.path());
        let first = canaries.plant().unwrap();
        let second = canaries.plant().unwrap();
        assert_ne!(first, second);
        assert_eq!(fs::read_dir(canaries.dir()).unwrap().count(), 2);

        canaries.clear();
        assert_eq!(fs::read_dir(canaries.dir()).unwrap().count(), 0);
    }

    #[test]
    fn seeing_a_canary_covers_the_ones_before_it() {
        let root = tempfile::tempdir().unwrap();
        let mut canaries = canaries(root.path());
        let first = canaries.plant().unwrap();
        let second = canaries.plant().unwrap();
        assert!(!canaries.has_seen(first));

        let path = canaries.planted[1].clone();
        canaries.observe(&path);
        assert!(canaries.has_seen(first));
        assert!(canaries.has_seen(second));
        assert!(!canaries.has_seen(second + 1));
    }

    #[test]
    fn ignores_other_files_and_other_processes_canaries() {
        let root = tempfile::tempdir().unwrap();
        let mut canaries = canaries(root.path());
        let id = canaries.plant().unwrap();
        let dir = canaries.dir().to_path_buf();
        canaries.observe(&dir.join(format!("{}-{id}", std::process::id() + 1)));
        canaries.observe(
            &dir.parent()
                .unwrap()
                .join(format!("{}{id}", canaries.prefix)),
        );
        assert!(!canaries.has_seen(id));
    }

    #[test]
    fn ignores_canaries_from_an_earlier_session_with_the_same_pid() {
        let root = tempfile::tempdir().unwrap();
        let mut earlier = canaries(root.path());
        for _ in 0..50 {
            earlier.plant().unwrap();
        }
        let leftover = earlier.planted.last().unwrap().clone();

        let mut canaries = canaries(root.path());
        let id = canaries.plant().unwrap();
        canaries.observe(&leftover);
        assert!(!canaries.has_seen(id));
    }

    #[test]
    fn a_directory_outside_the_watch_has_no_canaries() {
        let root = tempfile::tempdir().unwrap();
        let elsewhere = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(root.path()).unwrap();
        assert!(Canaries::new(elsewhere.path(), &root).is_none());
    }

    #[test]
    fn clears_canaries_left_by_an_earlier_process() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join(".nx/workspace-data").join(CANARY_DIR_NAME);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("1-7"), "").unwrap();
        let canaries = canaries(root.path());
        assert_eq!(fs::read_dir(canaries.dir()).unwrap().count(), 0);
    }
}
