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

#[cfg(unix)]
fn stat_of(path: &str) -> Option<String> {
    use std::os::unix::fs::MetadataExt;

    let Ok(stat) = std::fs::metadata(path) else {
        return Some("-".to_string());
    };
    let ns = |secs: i64, nanos: i64| i128::from(secs) * 1_000_000_000 + i128::from(nanos);
    let ctime = if stat.is_file() && stat.nlink() > 1 {
        "-".to_string()
    } else {
        ns(stat.ctime(), stat.ctime_nsec()).to_string()
    };
    let mtime = ns(stat.mtime(), stat.mtime_nsec());
    Some(format!("{}:{}:{mtime}:{ctime}", stat.ino(), stat.size()))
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
