use rayon::prelude::*;
use std::fs::{Metadata, read_link, symlink_metadata};
use std::path::Path;

/// What each path is, as `stat` reports it: `f`ile, `d`irectory, `o`ther or `-`
/// for absent, followed by its permission bits, since `access` checks those. A
/// symlink adds its target, because resolving it, as `require` does, reads the
/// link rather than checking it.
#[napi]
pub fn path_kinds(paths: Vec<String>) -> Vec<String> {
    paths
        .par_iter()
        .with_min_len(64)
        .map(|path| path_kind(Path::new(path)))
        .collect()
}

pub(crate) fn path_kind(path: &Path) -> String {
    let Ok(own) = symlink_metadata(path) else {
        return "-".to_string();
    };
    if !own.is_symlink() {
        return kind_of(&own);
    }
    let kind = path
        .metadata()
        .map_or_else(|_| "-".to_string(), |target| kind_of(&target));
    match read_link(path) {
        Ok(target) => format!("{kind}>{}", target.display()),
        Err(_) => kind,
    }
}

fn kind_of(metadata: &Metadata) -> String {
    let kind = if metadata.is_file() {
        'f'
    } else if metadata.is_dir() {
        'd'
    } else {
        'o'
    };
    format!("{kind}{:o}", permission_bits(metadata))
}

#[cfg(unix)]
fn permission_bits(metadata: &Metadata) -> u32 {
    use std::os::unix::fs::PermissionsExt;
    metadata.permissions().mode() & 0o777
}

#[cfg(not(unix))]
fn permission_bits(metadata: &Metadata) -> u32 {
    if metadata.permissions().readonly() {
        0o444
    } else {
        0o666
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use assert_fs::TempDir;
    use std::fs::{Permissions, create_dir, set_permissions, write};
    use std::os::unix::fs::{PermissionsExt, symlink};

    #[test]
    fn names_what_each_path_is_in_order() {
        let temp = TempDir::new().unwrap();
        let at = |name: &str| temp.path().join(name);
        write(at("file"), "").unwrap();
        set_permissions(at("file"), Permissions::from_mode(0o640)).unwrap();
        create_dir(at("dir")).unwrap();
        set_permissions(at("dir"), Permissions::from_mode(0o755)).unwrap();
        symlink("file", at("link")).unwrap();
        symlink("gone", at("dangling")).unwrap();

        let paths = ["file", "dir", "link", "dangling", "missing", "file/below"]
            .map(|name| at(name).to_string_lossy().into_owned())
            .to_vec();

        assert_eq!(
            path_kinds(paths),
            ["f640", "d755", "f640>file", "->gone", "-", "-"]
        );
    }
}
