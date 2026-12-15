use std::cell::OnceCell;
use std::collections::HashMap;
use std::fs::{self, Metadata};
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};
use std::time::SystemTime;

use notify::event::{CreateKind, ModifyKind, RemoveKind, RenameMode};
use notify::{Event, EventKind};
use parking_lot::RwLock;
use tracing::trace;

use crate::watch::utils::canonicalize_event_paths;
use crate::watch::watch_filterer::WatchFilterer;

/// A notify event with a per-path stat computed on demand. A stat is a
/// syscall (on Windows a `CreateFileW` + `GetFileInformationByHandle`), and
/// most events never need it: the event kind already says file-vs-directory,
/// and filtered events are discarded before any consumer looks. So the stat
/// is deferred to first access and skipped whenever the kind answers first.
pub(super) struct RawWatchEvent {
    pub event: Event,
    /// Parallel to `event.paths` — a lazily-populated stat per path.
    metadata: Vec<OnceCell<io::Result<Metadata>>>,
}

impl RawWatchEvent {
    pub fn new(event: Event) -> Self {
        let event = canonicalize_event_paths(&event);
        let metadata = event.paths.iter().map(|_| OnceCell::new()).collect();
        Self { event, metadata }
    }

    fn metadata_at(&self, index: usize) -> &io::Result<Metadata> {
        self.metadata[index].get_or_init(|| fs::metadata(&self.event.paths[index]))
    }

    /// Whether the path at `index` is a directory, answered from the event
    /// kind when notify reports it definitively and only otherwise by a stat.
    pub(super) fn is_dir_at(&self, index: usize) -> bool {
        match is_dir_from_kind(&self.event.kind) {
            Some(is_dir) => is_dir,
            None => meta_is_dir(self.metadata_at(index)),
        }
    }

    /// Whether the path at `index` exists. Always a stat — the kind cannot
    /// confirm a removal against the atomic-rename race, which is its one use.
    pub(super) fn exists_at(&self, index: usize) -> bool {
        meta_exists(self.metadata_at(index))
    }

    /// Iterate `(path, stat)`, forcing the lazy stat for each path. Used by
    /// consumers that genuinely need metadata (macOS classification, the
    /// trace log). Kind-answerable questions should use `is_dir_at` instead.
    pub fn paths(&self) -> impl Iterator<Item = (&Path, &io::Result<Metadata>)> + '_ {
        (0..self.event.paths.len())
            .map(move |i| (self.event.paths[i].as_path(), self.metadata_at(i)))
    }

    pub fn first_path(&self) -> Option<&Path> {
        self.event.paths.first().map(PathBuf::as_path)
    }

    pub fn kind(&self) -> &EventKind {
        &self.event.kind
    }
}

pub(super) fn meta_is_dir(metadata: &io::Result<Metadata>) -> bool {
    metadata.as_ref().map(|m| m.is_dir()).unwrap_or(false)
}

pub(super) fn meta_exists(metadata: &io::Result<Metadata>) -> bool {
    metadata.is_ok()
}

/// `Some` only when notify states file-vs-directory definitively. `None` for
/// ambiguous kinds (`Any`, renames), which must fall back to a stat — a wrong
/// guess would send a directory path to JS or skip a real file.
pub(super) fn is_dir_from_kind(kind: &EventKind) -> Option<bool> {
    match kind {
        EventKind::Create(CreateKind::File) => Some(false),
        EventKind::Create(CreateKind::Folder) => Some(true),
        EventKind::Remove(RemoveKind::File) => Some(false),
        EventKind::Remove(RemoveKind::Folder) => Some(true),
        // inotify and ReadDirectoryChangesW raise Data only for files. FSEvents
        // does not distinguish, so macOS classifies from the stat instead.
        #[cfg(not(target_os = "macos"))]
        EventKind::Modify(ModifyKind::Data(_)) => Some(false),
        _ => None,
    }
}

#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum EventType {
    #[allow(non_camel_case_types)]
    delete,
    #[allow(non_camel_case_types)]
    update,
    #[allow(non_camel_case_types)]
    create,
    /// The kernel dropped events (e.g. an inotify queue overflow); per-path
    /// events cannot be trusted complete and consumers must re-walk.
    #[allow(non_camel_case_types)]
    rescan,
}

#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct WatchEvent {
    pub path: String,
    pub r#type: EventType,
}

impl From<&WatchEventInternal> for WatchEvent {
    fn from(value: &WatchEventInternal) -> Self {
        let path = value.path.display().to_string();

        #[cfg(windows)]
        let path = path.replace('\\', "/");

        WatchEvent {
            path,
            r#type: value.r#type,
        }
    }
}

/// `path` is stored relative to the watcher origin so it can be hashed,
/// merged, and surfaced to JS without re-stripping a prefix each time.
#[derive(Debug, Clone)]
pub(super) struct WatchEventInternal {
    pub path: PathBuf,
    pub r#type: EventType,
}

pub(super) fn transform_event_to_watch_events(
    value: &RawWatchEvent,
    origin: &str,
    filter: &WatchFilterer,
) -> anyhow::Result<Vec<WatchEventInternal>> {
    let Some(path_ref) = value.first_path() else {
        let error_msg = "unable to get path from the event";
        trace!(event = ?value.event, error_msg);
        anyhow::bail!(error_msg)
    };

    let event_kind = value.kind();

    // Only treat a stat-fail as delete when notify actually says the file
    // was removed. A transient stat failure during an atomic rename (the
    // file briefly doesn't exist between unlink and rename) would
    // otherwise misclassify a Modify/Create event as Delete — which then
    // makes updateFilesInContext remove the still-existing file from the
    // workspace context, silently dropping projects from the project
    // graph. The kind check is first so the confirming stat runs only on
    // Remove events, never on a create/write storm.
    if matches!(event_kind, EventKind::Remove(_)) && !value.exists_at(0) {
        return Ok(vec![WatchEventInternal {
            path: relative_to_origin(path_ref, origin),
            r#type: EventType::delete,
        }]);
    }

    #[cfg(target_os = "macos")]
    {
        use std::time::Duration;

        // FSEvents kinds are unreliable, so macOS classifies from the stat:
        // this is the one branch that genuinely needs metadata per event.
        let metadata = value.metadata_at(0);

        // A directory created or renamed into place carries files that had
        // no events of their own, so they are reported from a walk, as a new
        // folder is on Linux. Any other directory event is noise.
        if meta_is_dir(metadata) {
            return if matches!(
                event_kind,
                EventKind::Modify(ModifyKind::Metadata(_)) | EventKind::Access(_)
            ) {
                Ok(vec![])
            } else {
                folder_events(path_ref, origin, filter)
            };
        }

        let event_type = match metadata {
            // FSEvents on macOS coalesces operations and doesn't always
            // emit `EventKind::Remove(_)` for an `rm` (so the cross-
            // platform early-return that catches Linux removals can
            // miss them here). When stat fails we infer the file is
            // gone — risking a false Delete during a transient
            // atomic-rename window, but matching the behavior the
            // pre-fix watcher had on macOS so real removals classify
            // correctly.
            Err(_) => EventType::delete,
            Ok(t) => {
                // FSEvents reports Create for in-place updates of recently-active
                // paths; we disambiguate via inode timestamps. `fs::write` is
                // O_CREAT (stamps birthtime) + a separate write (stamps mtime)
                // ~100µs later, so strict ns equality mis-Updates fresh writes
                // and whole-second equality mis-Creates same-second updates.
                // Tolerance covers kernel jitter; bursts within IDLE_WINDOW
                // (100ms) coalesce and the (Create, Update) → Create merge rule
                // makes the per-event label immaterial inside that window.
                const FRESH_WRITE_TOLERANCE: Duration = Duration::from_millis(50);
                let delta = t
                    .modified()
                    .ok()
                    .zip(t.created().ok())
                    .and_then(|(m, b)| m.duration_since(b).ok());
                match delta {
                    Some(d) if d > FRESH_WRITE_TOLERANCE => EventType::update,
                    _ => EventType::create,
                }
            }
        };

        Ok(vec![WatchEventInternal {
            path: relative_to_origin(path_ref, origin),
            r#type: event_type,
        }])
    }

    #[cfg(target_os = "windows")]
    {
        // is_dir_at reads the kind first, so a definitive Create(File) skips
        // the stat; the ambiguous Modify(Any) that Windows delivers for a
        // write still stats. notify's Windows backend already stat'd to
        // classify the create, so the saved stat is a de-dup here — the
        // clean elimination lands on Linux. A directory created or renamed
        // into place is reported through its files, as on Linux.
        if value.is_dir_at(0) {
            return if matches!(
                event_kind,
                EventKind::Create(_) | EventKind::Modify(ModifyKind::Name(_))
            ) {
                folder_events(path_ref, origin, filter)
            } else {
                Ok(vec![])
            };
        }
        Ok(create_watch_event_internal(origin, event_kind, path_ref))
    }

    #[cfg(all(not(target_os = "macos"), not(target_os = "windows")))]
    {
        // A directory moved into place arrives as a rename, not a creation,
        // and inotify reports nothing for the files inside it.
        let moved_in_dir = matches!(
            event_kind,
            EventKind::Modify(ModifyKind::Name(RenameMode::To))
        ) && fs::symlink_metadata(path_ref).is_ok_and(|m| m.is_dir());
        if matches!(event_kind, EventKind::Create(CreateKind::Folder)) || moved_in_dir {
            folder_events(path_ref, origin, filter)
        } else {
            Ok(create_watch_event_internal(origin, event_kind, path_ref))
        }
    }
}

/// The ignore rules `folder_events` applies, cached per workspace root and
/// rebuilt when the root `.nxignore`'s stamp changes.
struct FolderEventRules {
    stamp: Option<(SystemTime, u64)>,
    nxignore: ignore::gitignore::Gitignore,
    hardcoded: std::sync::Arc<crate::glob::NxGlobSet>,
}

fn folder_event_rules(origin: &str) -> anyhow::Result<Arc<FolderEventRules>> {
    use crate::glob::build_glob_set;
    use crate::walker::HARDCODED_IGNORE_PATTERNS;
    use ignore::gitignore::GitignoreBuilder;

    static RULES: OnceLock<RwLock<HashMap<String, Arc<FolderEventRules>>>> = OnceLock::new();
    let cache = RULES.get_or_init(Default::default);
    let nxignore = Path::new(origin).join(".nxignore");
    let stamp = fs::metadata(&nxignore)
        .ok()
        .and_then(|meta| Some((meta.modified().ok()?, meta.len())));
    if let Some(rules) = cache.read().get(origin)
        && rules.stamp == stamp
    {
        return Ok(Arc::clone(rules));
    }

    let mut builder = GitignoreBuilder::new(origin);
    builder.add(nxignore);
    let rules = Arc::new(FolderEventRules {
        stamp,
        nxignore: builder.build()?,
        hardcoded: build_glob_set(HARDCODED_IGNORE_PATTERNS)?,
    });
    cache.write().insert(origin.to_string(), Arc::clone(&rules));
    Ok(rules)
}

/// A `create` for every file under a directory that appeared whole, so
/// files that had no events of their own are still reported. A file is
/// reported only when `filter` admits it, as its own event would be.
/// Links are not followed, the directory itself included: a linked directory
/// moved into the workspace would otherwise report files outside it.
fn folder_events(
    path_ref: &Path,
    origin: &str,
    filter: &WatchFilterer,
) -> anyhow::Result<Vec<WatchEventInternal>> {
    use ignore::Match;
    use walkdir::WalkDir;

    if fs::symlink_metadata(path_ref).map_or(true, |m| !m.is_dir()) {
        return Ok(vec![]);
    }

    // A checkout creates directories in bursts, and this runs on the watch
    // thread: rereading .nxignore and recompiling the globs per event would
    // hold up delivery.
    let rules = folder_event_rules(origin)?;
    let ignore = &rules.nxignore;
    let hardcoded = &rules.hardcoded;

    let result = WalkDir::new(path_ref)
        .follow_links(false)
        .follow_root_links(false)
        .into_iter()
        .filter_entry(|entry| !hardcoded.is_match(entry.path()))
        .flatten()
        .filter(|entry| !entry.file_type().is_dir())
        .filter(|entry| {
            !matches!(
                ignore.matched_path_or_any_parents(entry.path(), false),
                Match::Ignore(_)
            )
        })
        .filter(|entry| filter.admits(entry.path(), false))
        .map(|entry| WatchEventInternal {
            path: relative_to_origin(entry.path(), origin),
            r#type: EventType::create,
        })
        .collect();

    Ok(result)
}

#[allow(dead_code)]
// this is used in linux and windows blocks, and will show as "dead code" in macos
fn create_watch_event_internal(
    origin: &str,
    event_kind: &EventKind,
    path_ref: &Path,
) -> Vec<WatchEventInternal> {
    let event_type = match event_kind {
        EventKind::Create(CreateKind::File) => EventType::create,
        // Windows reports CreateKind::Any for file creation via ReadDirectoryChangesW
        EventKind::Create(CreateKind::Any) => EventType::create,
        EventKind::Modify(ModifyKind::Name(RenameMode::To)) => EventType::create,
        EventKind::Modify(ModifyKind::Name(RenameMode::From)) => EventType::delete,
        // notify-rs emits a coalesced rename event with both old and new
        // paths in addition to the per-side From/To events. Skip it: the
        // From/To pair already classifies correctly, and treating the
        // coalesced event as a generic Modify would override the From's
        // Delete on the source path with an erroneous Update.
        EventKind::Modify(ModifyKind::Name(RenameMode::Both | RenameMode::Any)) => {
            return Vec::new();
        }
        EventKind::Modify(_) => EventType::update,
        _ => EventType::update,
    };

    vec![WatchEventInternal {
        path: relative_to_origin(path_ref, origin),
        r#type: event_type,
    }]
}

/// Strip the watcher origin prefix from an event path. Falls back to the
/// original path if it doesn't live under origin (shouldn't happen — the
/// filterer rejects those — but we don't want a panic if it does).
fn relative_to_origin(path: &Path, origin: &str) -> PathBuf {
    path.strip_prefix(origin)
        .map(Path::to_path_buf)
        .unwrap_or_else(|_| path.to_path_buf())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::watch::watch_filterer::create_filter;
    use tempfile::TempDir;

    #[test]
    fn a_folder_walk_reports_only_what_the_filter_admits() {
        let temp = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        for file in [
            "tmp/keep.txt",
            "tmp/nx-cache/h1/code",
            "tmp/data/d/other.dat",
            "tmp/data/d/server-process.json",
        ] {
            let path = root.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "x").unwrap();
        }
        let origin = root.to_string_lossy().into_owned();
        let globs = [
            "/tmp/nx-cache".to_string(),
            "/tmp/data".to_string(),
            "!tmp/data/d/server-process.json".to_string(),
        ];
        let filter = create_filter(&origin, &globs, None).unwrap();
        let mut reported: Vec<String> = folder_events(
            &root.join("tmp"),
            &format!("{origin}{}", std::path::MAIN_SEPARATOR),
            &filter,
        )
        .unwrap()
        .into_iter()
        .map(|e| e.path.to_string_lossy().replace('\\', "/"))
        .collect();
        reported.sort();
        assert_eq!(
            reported,
            vec!["tmp/data/d/server-process.json", "tmp/keep.txt"]
        );
    }

    fn created_under(dir: &Path, origin: &str) -> Vec<String> {
        let mut paths: Vec<String> =
            folder_events(dir, origin, &create_filter(origin, &[], None).unwrap())
                .unwrap()
                .into_iter()
                .map(|event| event.path.to_string_lossy().replace('\\', "/"))
                .collect();
        paths.sort();
        paths
    }

    #[test]
    fn folder_events_follow_an_edited_root_nxignore() {
        let temp = TempDir::new().unwrap();
        let root = dunce::canonicalize(temp.path()).unwrap();
        let origin = root.to_str().unwrap();
        fs::create_dir_all(root.join("pkg")).unwrap();
        fs::write(root.join("pkg/a.ts"), "a").unwrap();
        fs::write(root.join("pkg/b.tmp"), "b").unwrap();

        fs::write(root.join(".nxignore"), "*.tmp\n").unwrap();
        assert_eq!(created_under(&root.join("pkg"), origin), vec!["pkg/a.ts"]);

        fs::write(root.join(".nxignore"), "").unwrap();
        assert_eq!(
            created_under(&root.join("pkg"), origin),
            vec!["pkg/a.ts", "pkg/b.tmp"]
        );
    }
}
