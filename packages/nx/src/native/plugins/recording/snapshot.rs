use super::busy_dirs::entry_changed_since;
use super::moves::Moves;
use super::parent;
use super::read_log::is_workspace_index;
use crate::native::hasher::{hash_array, hash_file_path};
use crate::native::utils::path_kind::path_kind;
use crate::native::utils::path_stat::{Seen, see};
use crate::native::workspace::hash_files_archive;
use dashmap::DashMap;
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::path::Path;
use std::sync::LazyLock;
use std::time::{SystemTime, UNIX_EPOCH};

/// How far a file's timestamps can trail its write: coarse clocks and 1-2s
/// filesystems.
const RACY_NS: i64 = 2_000_000_000;

const MAX_HASHED_FILES: usize = 50_000;

/// What identified each file's contents, by path, with the stat they had. Plugins
/// load many of the same modules.
static HASHED: LazyLock<DashMap<String, (String, String)>> = LazyLock::new(DashMap::new);

/// The paths a batch of calls touched, by how, without duplicates.
pub(super) struct Touched<'a> {
    /// Read or checked.
    pub files: Vec<&'a str>,
    pub reads: HashSet<&'a str>,
    /// Listed. One that was read is listed too.
    pub dirs: HashSet<&'a str>,
    pub probes: Vec<&'a str>,
}

pub(super) struct File {
    pub seen: Seen,
    /// The stat to record beside the contents.
    pub stat: String,
    /// What identifies the contents on any machine. `None` when they changed
    /// between the stat and the hash, and for a directory.
    pub portable: Option<String>,
}

/// What a batch of calls' paths are now. Every call in it must have ended, since
/// a change found here is dated against when each began.
pub(super) struct Snapshot<'a> {
    pub files: HashMap<&'a str, File>,
    pub listings: HashMap<&'a str, String>,
    pub kinds: HashMap<&'a str, String>,
    moves: Moves,
    busy_dirs: &'a [String],
}

/// What a snapshot is about to read, for tests to change files in between.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Step {
    Contents,
    Listings,
    Kinds,
    Times,
}

impl<'a> Snapshot<'a> {
    /// Reads contents, listings and kinds before the times that vouch for them, so
    /// a change made in between shows in those times. `refresh` lists the busy
    /// directories again.
    pub fn take(
        touched: Touched<'a>,
        data_dir: &str,
        busy_dirs: &'a [String],
        refresh: impl FnOnce(),
        before: impl Fn(Step),
    ) -> Self {
        let seen: Vec<(&str, Seen)> = touched
            .files
            .into_par_iter()
            .with_min_len(64)
            .filter_map(|path| Some((path, see(Path::new(path), true)?)))
            .collect();
        before(Step::Contents);
        if HASHED.len() > MAX_HASHED_FILES {
            HASHED.clear();
        }
        let files: HashMap<&str, File> = seen
            .into_par_iter()
            .map(|(path, seen)| (path, File::of(path, seen, data_dir)))
            .collect();
        before(Step::Listings);
        let mut dirs = touched.dirs;
        dirs.extend(
            files
                .iter()
                .filter(|(path, file)| file.seen.is_dir && touched.reads.contains(*path))
                .map(|(path, _)| *path),
        );
        let listings: HashMap<&str, String> = dirs
            .into_par_iter()
            .map(|dir| (dir, listing_fingerprint(dir)))
            .collect();
        before(Step::Kinds);
        let kinds: HashMap<&str, String> = touched
            .probes
            .into_par_iter()
            .with_min_len(64)
            .map(|path| (path, path_kind(Path::new(path))))
            .collect();
        before(Step::Times);
        refresh();
        let checked = files.keys().chain(listings.keys()).chain(kinds.keys());
        let moves = Moves::of(checked.copied(), listings.keys().copied());
        Snapshot {
            files,
            listings,
            kinds,
            moves,
            busy_dirs,
        }
    }

    /// Whether `path`, or something leading to it, moved at or after `started`.
    pub fn moved_since(&mut self, path: &str, started: i64) -> bool {
        self.moves.date(path) >= started
    }

    /// Whether `path` was added or removed at or after `started`. Doing so touches
    /// its nearest surviving ancestor, and creating or renaming one also moves its
    /// own ctime.
    pub fn added_or_removed_since(&mut self, path: &str, started: i64) -> bool {
        let Some(mut dir) = parent(path) else {
            return false;
        };
        if self.moved_since(dir, started) {
            return true;
        }
        let entry = self.moves.entry(path).and_then(|entry| entry.ctime);
        if entry.is_some_and(|ctime| ctime < started) {
            return false;
        }
        loop {
            if let Some(seen) = self.moves.dir(dir) {
                return changed_since(&seen, started)
                    && (!self.busy_dirs.iter().any(|busy| busy == dir)
                        || entry_changed_since(dir, path, started));
            }
            let Some(above) = parent(dir) else {
                return false;
            };
            dir = above;
        }
    }

    /// Whether `path` exists and neither it nor anything leading to it changed at or
    /// after `started`.
    pub fn unchanged_since(&mut self, path: &str, started: i64) -> bool {
        see(Path::new(path), true)
            .and_then(|seen| seen.ctime)
            .is_some_and(|ctime| ctime < started)
            && !self.moved_since(path, started)
    }

    /// Whether a listed directory's entries changed, or it moved, at or after
    /// `started`.
    pub fn listing_changed_since(&mut self, dir: &str, started: i64) -> bool {
        match self.moves.dir(dir) {
            Some(seen) => changed_since(&seen, started) || self.moved_since(dir, started),
            None => self.added_or_removed_since(dir, started),
        }
    }
}

pub(super) fn changed_since(seen: &Seen, started: i64) -> bool {
    seen.mtime >= started || seen.ctime.is_some_and(|ctime| ctime >= started)
}

impl File {
    fn of(path: &str, seen: Seen, data_dir: &str) -> Self {
        let stat = seen.describe();
        // A same-size edit in the same tick as the last one leaves the stat as it
        // was. A stat that matches nothing makes lookups compare the content until
        // one records a settled stat.
        let settled = now().saturating_sub(seen.mtime) >= RACY_NS;
        let portable = if seen.is_file {
            portable_of(path, &stat, settled, data_dir)
        } else {
            // Reading a pipe would wait for a writer.
            (!seen.is_dir).then(|| "hash:-".to_string())
        };
        File {
            seen,
            stat: if settled { stat } else { "racy".to_string() },
            portable,
        }
    }
}

fn portable_of(path: &str, stat: &str, settled: bool, data_dir: &str) -> Option<String> {
    if let Some(known) = HASHED.get(path)
        && known.0 == stat
    {
        return Some(known.1.clone());
    }
    let portable = fingerprint(path, data_dir);
    // An edit between the stat and the hash would pair the stat of what the call
    // read with the hash of what replaced it.
    if see(Path::new(path), true).is_none_or(|now| now.describe() != stat) {
        return None;
    }
    if settled {
        HASHED.insert(path.to_string(), (stat.to_string(), portable.clone()));
    }
    Some(portable)
}

fn fingerprint(path: &str, data_dir: &str) -> String {
    // Rewritten by every walk with a new time, so its bytes always differ.
    if is_workspace_index(path, data_dir)
        && let Some(files) = hash_files_archive(path.to_string())
    {
        return format!("files:{files}");
    }
    format!("hash:{}", hash_file_path(path).as_deref().unwrap_or("-"))
}

/// Each directory's entries, as their kind (`f`ile, `d`irectory, `l`ink or
/// `o`ther) followed by their name, hashed, or `-` for one that cannot be listed.
/// A listing reports the kinds without checking the entries.
#[napi]
pub fn listing_fingerprints(dirs: Vec<String>) -> Vec<String> {
    dirs.par_iter()
        .map(|dir| listing_fingerprint(dir))
        .collect()
}

fn listing_fingerprint(dir: &str) -> String {
    let named = |entry: std::io::Result<std::fs::DirEntry>| {
        let entry = entry?;
        let kind = match entry.file_type()? {
            kind if kind.is_file() => 'f',
            kind if kind.is_dir() => 'd',
            kind if kind.is_symlink() => 'l',
            _ => 'o',
        };
        Ok(Some(format!(
            "{kind}{}",
            entry.file_name().to_string_lossy()
        )))
    };
    let names =
        std::fs::read_dir(dir).and_then(|entries| entries.map(named).collect::<Result<_, _>>());
    names.map_or("-".to_string(), |mut names: Vec<_>| {
        names.sort_unstable();
        hash_array(names)
    })
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_nanos() as i64)
}
