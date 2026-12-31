//! Turns what a traced plugin call touched into the fingerprints its cached
//! result is stored with, off the main thread.

mod busy_dirs;
mod moves;
mod read_log;
mod recorder;
mod snapshot;

pub(crate) use busy_dirs::{added_since_ns, stamp};
pub use read_log::{CallTrace, ReadLog, TouchedPaths};
#[cfg(test)]
pub(crate) use recorder::finish_recordings;
pub use recorder::{
    HashedFiles, RecordedPaths, RecordingDirs, RecordingOptions, hurry_recordings, record_call,
};
pub(crate) use recorder::{from_stored, stored};
pub(crate) use snapshot::{File, RACY_NS, listing_fingerprint};
use std::path::{MAIN_SEPARATOR, Path};

/// What `path` is below `dir`, empty for `dir` itself, or `None` elsewhere. Both
/// are normalized.
fn below<'a>(path: &'a str, dir: &str) -> Option<&'a str> {
    let dir = dir.strip_suffix(MAIN_SEPARATOR).unwrap_or(dir);
    let start = path.get(..dir.len())?;
    let same = if cfg!(windows) {
        start.to_lowercase() == dir.to_lowercase()
    } else {
        start == dir
    };
    let rest = &path[dir.len()..];
    match rest.strip_prefix(MAIN_SEPARATOR) {
        Some(rest) if same => Some(rest),
        None if same && rest.is_empty() => Some(rest),
        _ => None,
    }
}

fn parent(path: &str) -> Option<&str> {
    Path::new(path).parent()?.to_str()
}
