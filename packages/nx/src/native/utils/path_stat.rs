use napi::bindgen_prelude::{BigInt64Array, Uint8Array};
use rayon::prelude::*;

/// The positions of the paths whose `stat` is not the one recorded, or whose
/// absence is not. A recorded stat is `<inode>:<size>:<mtime>:<ctime>` with
/// times in nanoseconds, where the ctime is `-` for a hardlinked file, and
/// `-` alone records an absent path. Off Unix every position is returned.
#[napi]
pub fn changed_stats(paths: Vec<String>, recorded: Vec<String>) -> Vec<u32> {
    paths
        .par_iter()
        .zip(&recorded)
        .with_min_len(64)
        .enumerate()
        .filter(|(_, (path, recorded))| stat_of(path).as_deref() != Some(recorded.as_str()))
        .map(|(i, _)| i as u32)
        .collect()
}

/// What `stat` reports for a batch of paths, by position.
#[napi(object)]
pub struct PathStats {
    /// 0 for an absent path, 1 for a file, 2 for a directory and 3 for the rest.
    pub kinds: Uint8Array,
    /// As `changedStats` takes them.
    pub stats: Vec<String>,
    pub mtimes: BigInt64Array,
    /// 0 for a hardlinked file, whose ctime other links to it move.
    pub ctimes: BigInt64Array,
}

/// Stats every path, or with `follow_links` off the links themselves. `null` off
/// Unix.
#[napi]
pub fn stat_paths(paths: Vec<String>, follow_links: bool) -> Option<PathStats> {
    if !cfg!(unix) {
        return None;
    }
    let seen: Vec<Seen> = paths
        .par_iter()
        .with_min_len(64)
        .map(|path| see(path, follow_links).unwrap_or_default())
        .collect();
    Some(PathStats {
        kinds: seen.iter().map(|s| s.kind).collect::<Vec<_>>().into(),
        mtimes: seen.iter().map(|s| s.mtime).collect::<Vec<_>>().into(),
        ctimes: seen
            .iter()
            .map(|s| s.ctime.unwrap_or(0))
            .collect::<Vec<_>>()
            .into(),
        stats: seen.iter().map(Seen::describe).collect(),
    })
}

#[derive(Default)]
struct Seen {
    kind: u8,
    ino: u64,
    size: u64,
    mtime: i64,
    ctime: Option<i64>,
}

impl Seen {
    fn describe(&self) -> String {
        if self.kind == 0 {
            return "-".to_string();
        }
        let ctime = self.ctime.map_or("-".to_string(), |ns| ns.to_string());
        format!("{}:{}:{}:{ctime}", self.ino, self.size, self.mtime)
    }
}

#[cfg(unix)]
fn see(path: &str, follow_links: bool) -> Option<Seen> {
    use std::os::unix::fs::MetadataExt;

    let stat = if follow_links {
        std::fs::metadata(path)
    } else {
        std::fs::symlink_metadata(path)
    }
    .ok()?;
    let ns = |secs: i64, nanos: i64| secs.saturating_mul(1_000_000_000).saturating_add(nanos);
    let hardlinked = stat.is_file() && stat.nlink() > 1;
    Some(Seen {
        kind: if stat.is_file() {
            1
        } else if stat.is_dir() {
            2
        } else {
            3
        },
        ino: stat.ino(),
        size: stat.size(),
        mtime: ns(stat.mtime(), stat.mtime_nsec()),
        ctime: (!hardlinked).then(|| ns(stat.ctime(), stat.ctime_nsec())),
    })
}

#[cfg(not(unix))]
fn see(_path: &str, _follow_links: bool) -> Option<Seen> {
    None
}

#[cfg(unix)]
fn stat_of(path: &str) -> Option<String> {
    Some(see(path, true).unwrap_or_default().describe())
}

#[cfg(not(unix))]
fn stat_of(_path: &str) -> Option<String> {
    None
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use assert_fs::TempDir;
    use std::fs::{hard_link, write};

    #[test]
    fn finds_what_was_edited_added_or_removed() {
        let temp = TempDir::new().unwrap();
        let at = |name: &str| temp.path().join(name).to_string_lossy().into_owned();
        for name in ["same", "edited", "removed"] {
            write(at(name), name).unwrap();
        }
        let paths = ["same", "edited", "removed", "added", "absent"]
            .map(at)
            .to_vec();
        let recorded: Vec<String> = paths.iter().map(|p| stat_of(p).unwrap()).collect();
        assert!(changed_stats(paths.clone(), recorded.clone()).is_empty());

        write(at("edited"), "longer than before").unwrap();
        std::fs::remove_file(at("removed")).unwrap();
        write(at("added"), "").unwrap();

        assert_eq!(changed_stats(paths, recorded), [1, 2, 3]);
    }

    #[test]
    fn stats_each_path_or_the_link_itself() {
        let temp = TempDir::new().unwrap();
        let at = |name: &str| temp.path().join(name).to_string_lossy().into_owned();
        write(at("file"), "abc").unwrap();
        std::fs::create_dir(at("dir")).unwrap();
        std::os::unix::fs::symlink(at("file"), at("link")).unwrap();
        let paths = ["file", "dir", "link", "absent"].map(at).to_vec();

        let followed = stat_paths(paths.clone(), true).unwrap();
        assert_eq!(followed.kinds.to_vec(), [1, 2, 1, 0]);
        assert_eq!(followed.stats[2], followed.stats[0]);
        assert!(changed_stats(paths.clone(), followed.stats).is_empty());
        assert_eq!(
            stat_paths(paths, false).unwrap().kinds.to_vec(),
            [1, 2, 3, 0]
        );
    }

    #[test]
    fn leaves_the_ctime_of_a_hardlinked_file_out() {
        let temp = TempDir::new().unwrap();
        let file = temp.path().join("file").to_string_lossy().into_owned();
        write(&file, "").unwrap();
        hard_link(&file, temp.path().join("first")).unwrap();
        let recorded = stat_of(&file).unwrap();
        hard_link(&file, temp.path().join("second")).unwrap();

        assert!(recorded.ends_with(":-"));
        assert!(changed_stats(vec![file], vec![recorded]).is_empty());
    }
}
