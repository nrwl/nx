use super::busy_dirs::watched_since;
use super::parent;
use crate::native::utils::path_stat::{Seen, see};
use rayon::prelude::*;
use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};

/// Dates the last time a path, or a directory or symlink leading to it, could
/// have been moved into place. Moving one leaves the times below it alone, but
/// moves its own ctime and its parent's, so the earlier of the two bounds it.
/// Dates are kept, so make one only after reading what they vouch for.
#[derive(Default)]
pub(super) struct Moves {
    dates: HashMap<String, i64>,
    entries: HashMap<String, Option<Seen>>,
    dirs: HashMap<String, Option<Seen>>,
}

impl Moves {
    /// Reads in parallel what dating `paths` needs, and what `dir` reports for
    /// `dirs`.
    pub fn of<'a>(
        paths: impl Iterator<Item = &'a str>,
        dirs: impl Iterator<Item = &'a str>,
    ) -> Self {
        let mut leading = HashSet::new();
        let mut parents: HashSet<&str> = dirs.collect();
        for path in paths {
            let mut next = Some(path);
            while let Some(path) = next.filter(|path| leading.insert(*path)) {
                next = parent(path);
                parents.extend(next);
            }
        }
        let stat = |paths: HashSet<&str>, follow_links| {
            Vec::from_iter(paths)
                .into_par_iter()
                .with_min_len(64)
                .map(|path| (path.to_string(), see(Path::new(path), follow_links)))
                .collect()
        };
        Moves {
            dates: HashMap::new(),
            entries: stat(leading, false),
            dirs: stat(parents, true),
        }
    }

    /// What `stat` reports for a directory.
    pub fn dir(&mut self, dir: &str) -> Option<Seen> {
        kept(&mut self.dirs, dir, true)
    }

    /// What `lstat` reports for a path.
    pub fn entry(&mut self, path: &str) -> Option<Seen> {
        kept(&mut self.entries, path, false)
    }

    pub fn date(&mut self, path: &str) -> i64 {
        if let Some(date) = self.dates.get(path) {
            return *date;
        }
        // Ends a symlink loop.
        self.dates.insert(path.to_string(), 0);
        let Some(dir) = parent(path) else {
            return 0;
        };
        let mut date = self.date(dir);
        if let (Some(entry), Some(parent)) = (self.entry(path), self.dir(dir)) {
            let moved = entry.changed.min(parent.changed);
            // Both change all the time for a busy directory in another one.
            let held = watched_since(path, entry.ino).map_or(moved, |first| first - 1);
            date = date.max(held.min(moved));
            if entry.is_symlink
                && let Some(target) = link_target(path, dir)
            {
                date = date.max(self.date(&target));
            }
        }
        self.dates.insert(path.to_string(), date);
        date
    }
}

fn kept(known: &mut HashMap<String, Option<Seen>>, path: &str, follow_links: bool) -> Option<Seen> {
    if let Some(seen) = known.get(path) {
        return seen.clone();
    }
    let seen = see(Path::new(path), follow_links);
    known.insert(path.to_string(), seen.clone());
    seen
}

fn link_target(path: &str, dir: &str) -> Option<String> {
    let target = std::fs::read_link(path).ok()?;
    let from = dunce::canonicalize(dir).ok()?;
    normalized(&from.join(target))
        .to_str()
        .map(ToString::to_string)
}

/// `path` with `.` and `..` resolved without looking at the disk.
pub(super) fn normalized(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for part in path.components() {
        match part {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            part => normalized.push(part),
        }
    }
    normalized
}
