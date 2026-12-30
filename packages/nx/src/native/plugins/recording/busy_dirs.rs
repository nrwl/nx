use super::below;
use crate::native::utils::path_stat::see;
use napi::bindgen_prelude::BigInt;
use parking_lot::Mutex;
use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::path::{MAIN_SEPARATOR, Path};
use std::sync::LazyLock;
use std::sync::atomic::{AtomicU32, Ordering};

/// A directory's names as last listed, and when each was last found added or
/// removed.
struct Watch {
    /// Tells the directory from another one moved to its path.
    ino: u64,
    names: HashSet<OsString>,
    added: HashMap<OsString, i64>,
    removed: HashMap<OsString, i64>,
    first_ns: i64,
    ns: i64,
}

/// Directories other programs, or Nx itself, write to while a plugin runs.
static WATCHES: LazyLock<Mutex<HashMap<String, Watch>>> = LazyLock::new(Default::default);
static STAMPS: AtomicU32 = AtomicU32::new(0);

/// The filesystem clock's current time, read from a file written in
/// `stamp_dir`. File times come from a coarser clock than the process's own, so
/// only this can say whether a write followed it. Lists `busy_dirs` as of then.
#[napi]
pub fn start_stamp(stamp_dir: String, busy_dirs: Vec<String>) -> Option<BigInt> {
    stamp(&stamp_dir, &busy_dirs).map(BigInt::from)
}

/// Whether `name` appeared in the busy directory `dir` after `started_ns`.
#[napi]
pub fn added_since(
    stamp_dir: String,
    busy_dirs: Vec<String>,
    dir: String,
    name: String,
    started_ns: BigInt,
) -> bool {
    added_since_ns(&stamp_dir, &busy_dirs, &dir, &name, started_ns.get_i64().0)
}

pub(crate) fn added_since_ns(
    stamp_dir: &str,
    busy_dirs: &[String],
    dir: &str,
    name: &str,
    started_ns: i64,
) -> bool {
    if stamp(stamp_dir, busy_dirs).is_none() {
        return false;
    }
    WATCHES.lock().get(dir).is_some_and(|watch| {
        // The listing made as the call started finds what was there before it.
        watch.first_ns <= started_ns
            && watch
                .added
                .get(OsStr::new(name))
                .is_some_and(|ns| *ns > started_ns)
    })
}

pub(crate) fn stamp(stamp_dir: &str, busy_dirs: &[String]) -> Option<i64> {
    let count = STAMPS.fetch_add(1, Ordering::Relaxed);
    let path = Path::new(stamp_dir).join(format!("{}-{count}.stamp", std::process::id()));
    std::fs::create_dir_all(stamp_dir).ok()?;
    std::fs::write(&path, "").ok()?;
    let now = see(&path, true).map(|seen| seen.mtime);
    let _ = std::fs::remove_file(&path);
    let now = now?;
    let mut watches = WATCHES.lock();
    for dir in busy_dirs {
        list(&mut watches, dir, now);
    }
    Some(now)
}

fn list(watches: &mut HashMap<String, Watch>, dir: &str, now: i64) {
    let last = watches.remove(dir);
    let Some(seen) = see(Path::new(dir), true) else {
        return;
    };
    let last = match last.filter(|watch| watch.ino == seen.ino) {
        // A change in the tick of the last listing may have followed it.
        Some(watch) if seen.mtime < watch.ns => {
            watches.insert(dir.to_string(), watch);
            return;
        }
        last => last,
    };
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let names: HashSet<OsString> = entries.flatten().map(|entry| entry.file_name()).collect();
    let watch = match last {
        Some(mut watch) => {
            for name in names.difference(&watch.names) {
                watch.added.insert(name.clone(), now);
            }
            for name in watch.names.difference(&names) {
                watch.removed.insert(name.clone(), now);
            }
            watch.names = names;
            watch.ns = now;
            watch
        }
        None => Watch {
            ino: seen.ino,
            names,
            added: HashMap::new(),
            removed: HashMap::new(),
            first_ns: now,
            ns: now,
        },
    };
    watches.insert(dir.to_string(), watch);
}

/// When the watch on `dir` began, if it still is the directory with `ino`.
pub(super) fn watched_since(dir: &str, ino: u64) -> Option<i64> {
    WATCHES
        .lock()
        .get(dir)
        .filter(|watch| watch.ino == ino)
        .map(|watch| watch.first_ns)
}

/// Whether `path`'s entry in the busy directory `dir` was added, removed or
/// replaced at or after `started_ns`, as of the last listing. The directory's own
/// time says nothing about one entry. An entry both added and removed between two
/// listings goes unnoticed.
pub(super) fn entry_changed_since(dir: &str, path: &str, started_ns: i64) -> bool {
    let Some(name) = below(path, dir).and_then(|below| below.split(MAIN_SEPARATOR).next()) else {
        return true;
    };
    {
        let watches = WATCHES.lock();
        let Some(watch) = watches
            .get(dir)
            .filter(|watch| watch.first_ns <= started_ns)
        else {
            return true;
        };
        let since = |times: &HashMap<OsString, i64>| {
            times
                .get(OsStr::new(name))
                .is_some_and(|ns| *ns >= started_ns)
        };
        if since(&watch.added) || since(&watch.removed) {
            return true;
        }
    }
    see(&Path::new(dir).join(name), false).is_some_and(|entry| entry.changed >= started_ns)
}
