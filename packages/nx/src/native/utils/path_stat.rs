use rayon::prelude::*;
use std::path::Path;

/// The positions of the paths whose `stat` is not the one recorded, or whose
/// absence is not. A recorded stat is `<inode>:<size>:<mtime>:<ctime>` with
/// times in nanoseconds, where the ctime is `-` for a hardlinked file, and
/// `-` alone records an absent path.
#[napi]
pub fn changed_stats(paths: Vec<String>, recorded: Vec<String>) -> Vec<u32> {
    paths
        .par_iter()
        .zip(&recorded)
        .with_min_len(64)
        .enumerate()
        .filter(|(_, (path, recorded))| stat_of(path) != **recorded)
        .map(|(i, _)| i as u32)
        .collect()
}

/// What `stat` reports for a path that exists.
#[derive(Clone, Debug, PartialEq)]
pub struct Seen {
    pub is_file: bool,
    pub is_dir: bool,
    pub is_symlink: bool,
    pub ino: u64,
    pub size: u64,
    /// Times are in nanoseconds.
    pub mtime: i64,
    /// The ctime of the inode, which every link to it moves.
    pub changed: i64,
    /// `None` for a hardlinked file. Its ctime moves whenever any link to it is
    /// added or removed, as pnpm does with its store on every install. Its own
    /// writes still move its mtime.
    pub ctime: Option<i64>,
}

impl Seen {
    /// As `changed_stats` takes it.
    pub fn describe(&self) -> String {
        let ctime = self.ctime.map_or("-".to_string(), |ns| ns.to_string());
        format!("{}:{}:{}:{ctime}", self.ino, self.size, self.mtime)
    }
}

/// Stats a path, or with `follow_links` off the link itself.
#[cfg(unix)]
pub fn see(path: &Path, follow_links: bool) -> Option<Seen> {
    use std::os::unix::fs::MetadataExt;

    let stat = if follow_links {
        std::fs::metadata(path)
    } else {
        std::fs::symlink_metadata(path)
    }
    .ok()?;
    let ns = |secs: i64, nanos: i64| secs.saturating_mul(1_000_000_000).saturating_add(nanos);
    let changed = ns(stat.ctime(), stat.ctime_nsec());
    let hardlinked = stat.is_file() && stat.nlink() > 1;
    Some(Seen {
        is_file: stat.is_file(),
        is_dir: stat.is_dir(),
        is_symlink: stat.is_symlink(),
        ino: stat.ino(),
        size: stat.size(),
        mtime: ns(stat.mtime(), stat.mtime_nsec()),
        changed,
        ctime: (!hardlinked).then_some(changed),
    })
}

/// Reads what Node's `stat` does, since `std` does not expose the change time.
#[cfg(windows)]
pub fn see(path: &Path, follow_links: bool) -> Option<Seen> {
    use std::fs::OpenOptions;
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::AsRawHandle;
    use winapi::um::fileapi::{
        BY_HANDLE_FILE_INFORMATION, FILE_BASIC_INFO, GetFileInformationByHandle,
    };
    use winapi::um::minwinbase::FileBasicInfo;
    use winapi::um::winbase::{
        FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT, GetFileInformationByHandleEx,
    };
    use winapi::um::winnt::FILE_READ_ATTRIBUTES;

    /// 100ns ticks between 1601, where file times start, and 1970.
    const EPOCH_TICKS: i64 = 116_444_736_000_000_000;

    let is_symlink = !follow_links
        && std::fs::symlink_metadata(path)
            .ok()?
            .file_type()
            .is_symlink();
    let link_flag = if is_symlink {
        FILE_FLAG_OPEN_REPARSE_POINT
    } else {
        0
    };
    let file = OpenOptions::new()
        .access_mode(FILE_READ_ATTRIBUTES)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | link_flag)
        .open(path)
        .ok()?;
    let handle = file.as_raw_handle().cast();
    // SAFETY: both structs are plain data, and `handle` stays open until the end.
    let (info, basic) = unsafe {
        let mut info: BY_HANDLE_FILE_INFORMATION = std::mem::zeroed();
        let mut basic: FILE_BASIC_INFO = std::mem::zeroed();
        if GetFileInformationByHandle(handle, &mut info) == 0
            || GetFileInformationByHandleEx(
                handle,
                FileBasicInfo,
                (&raw mut basic).cast(),
                size_of::<FILE_BASIC_INFO>() as u32,
            ) == 0
        {
            return None;
        }
        (info, basic)
    };
    let metadata = file.metadata().ok()?;
    let is_dir = metadata.is_dir() && !is_symlink;
    let is_file = !is_dir && !is_symlink;
    // SAFETY: a `LARGE_INTEGER` is valid as its 64-bit part.
    let ns = |ticks: &winapi::shared::ntdef::LARGE_INTEGER| unsafe {
        (*ticks.QuadPart() - EPOCH_TICKS).saturating_mul(100)
    };
    let changed = ns(&basic.ChangeTime);
    Some(Seen {
        is_file,
        is_dir,
        is_symlink,
        ino: u64::from(info.nFileIndexHigh) << 32 | u64::from(info.nFileIndexLow),
        size: if is_dir { 0 } else { metadata.len() },
        mtime: ns(&basic.LastWriteTime),
        changed,
        ctime: (!(is_file && info.nNumberOfLinks > 1)).then_some(changed),
    })
}

#[cfg(not(any(unix, windows)))]
pub fn see(_path: &Path, _follow_links: bool) -> Option<Seen> {
    None
}

fn stat_of(path: &str) -> String {
    see(Path::new(path), true).map_or("-".to_string(), |seen| seen.describe())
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
        let recorded: Vec<String> = paths.iter().map(|p| stat_of(p)).collect();
        assert!(changed_stats(paths.clone(), recorded.clone()).is_empty());

        write(at("edited"), "longer than before").unwrap();
        std::fs::remove_file(at("removed")).unwrap();
        write(at("added"), "").unwrap();

        assert_eq!(changed_stats(paths, recorded), [1, 2, 3]);
    }

    #[test]
    fn stats_the_target_or_the_link_itself() {
        let temp = TempDir::new().unwrap();
        let at = |name: &str| temp.path().join(name);
        write(at("file"), "abc").unwrap();
        std::os::unix::fs::symlink(at("file"), at("link")).unwrap();

        assert_eq!(see(&at("link"), true), see(&at("file"), true));
        let link = see(&at("link"), false).unwrap();
        assert!(link.is_symlink && !link.is_file);
        assert_eq!(see(&at("absent"), false), None);
    }

    #[test]
    fn leaves_the_ctime_of_a_hardlinked_file_out() {
        let temp = TempDir::new().unwrap();
        let file = temp.path().join("file").to_string_lossy().into_owned();
        write(&file, "").unwrap();
        hard_link(&file, temp.path().join("first")).unwrap();
        let recorded = stat_of(&file);
        hard_link(&file, temp.path().join("second")).unwrap();

        assert!(recorded.ends_with(":-"));
        assert!(changed_stats(vec![file], vec![recorded]).is_empty());
    }
}
