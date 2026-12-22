//! The gitignored dotenv files beside the workspace files. A walk leaves them
//! out, but plugins read them while building the graph, so a watching context
//! keeps their hashes to say which changed when the watch dropped events.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use rayon::prelude::*;
use walkdir::WalkDir;

use super::context::Files;
use crate::native::glob::build_glob_set;
use crate::native::hasher::hash_file_path;
use crate::native::walker::HARDCODED_IGNORE_PATTERNS;

/// How many directories a `.<id>.env` name may span. Any dot-directory could
/// start one, so this keeps the search out of the depths of `.venv` or `.next`.
const MAX_SUFFIXED_DIRS: usize = 3;

/// Whether a task could load `path` as a dotenv file: `.env`, `.env.<id>` or
/// `.<id>.env`. An id can hold `/`, which nests the file under a directory
/// named `.env.<id>` or `.<id>`. As in `classifyDotEnvChanges`, only names
/// below the workspace root nest.
pub(super) fn is_dotenv_path(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
        return false;
    };
    is_dotenv_name(name)
        || path
            .ancestors()
            .skip(1)
            .filter(|dir| dir.parent().is_some_and(|parent| parent != Path::new("")))
            .filter_map(|dir| dir.file_name()?.to_str())
            .enumerate()
            .any(|(depth, dir)| {
                dir.starts_with(".env.")
                    || (depth < MAX_SUFFIXED_DIRS && dir.starts_with('.') && name.ends_with(".env"))
            })
}

fn is_dotenv_name(name: &str) -> bool {
    name == ".env"
        || name.starts_with(".env.")
        || (name.len() > ".env".len() + 1 && name.starts_with('.') && name.ends_with(".env"))
}

/// Hashes a dotenv file, or `None` when it is not a regular file. Reading a
/// named pipe, which a secret manager can mount as `.env`, waits for a writer.
pub(super) fn hash_dotenv_file(path: &Path) -> Option<String> {
    std::fs::metadata(path)
        .is_ok_and(|metadata| metadata.is_file())
        .then(|| hash_file_path(path))
        .flatten()
}

/// The dotenv files in every directory that holds one of `files`, less
/// `files` themselves, with their hashes. The watch also reports dotenv files
/// this does not search for, so those of `known` still on disk are kept.
pub(super) fn find_ignored_dotenv_files(
    workspace_root: &Path,
    files: &Files,
    known: Vec<PathBuf>,
) -> Files {
    let mut dirs = HashSet::from([Path::new("")]);
    for path in files.keys() {
        for dir in path.ancestors().skip(1) {
            if !dirs.insert(dir) {
                break;
            }
        }
    }
    let paths: HashSet<PathBuf> = dirs
        .into_par_iter()
        .flat_map_iter(|dir| dotenv_files_in(workspace_root, dir))
        .chain(known)
        .collect();
    paths
        .into_par_iter()
        .filter(|path| !files.contains_key(path))
        .filter_map(|path| {
            let hash = hash_dotenv_file(&workspace_root.join(&path))?;
            Some((path, hash))
        })
        .collect()
}

fn dotenv_files_in(workspace_root: &Path, dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(workspace_root.join(dir)) else {
        return vec![];
    };
    let mut found = vec![];
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str().filter(|name| name.starts_with('.')) else {
            continue;
        };
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            if is_dotenv_name(name) {
                found.push(dir.join(name));
            }
        } else if dir != Path::new("") {
            found.extend(nested_dotenv_files(workspace_root, &dir.join(name)));
        }
    }
    found
}

fn nested_dotenv_files(workspace_root: &Path, dir: &Path) -> Vec<PathBuf> {
    let never_entered =
        build_glob_set(HARDCODED_IGNORE_PATTERNS).expect("These static ignores always build");
    let relative = |path: &Path| path.strip_prefix(workspace_root).map(Path::to_owned).ok();
    let prefixed = dir
        .file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.starts_with(".env."));
    WalkDir::new(workspace_root.join(dir))
        .max_depth(if prefixed {
            usize::MAX
        } else {
            MAX_SUFFIXED_DIRS
        })
        .into_iter()
        .filter_entry(|entry| {
            !entry.file_type().is_dir()
                || relative(entry.path()).is_some_and(|path| !never_entered.is_match(path))
        })
        .flatten()
        .filter(|entry| !entry.file_type().is_dir())
        .filter_map(|entry| relative(entry.path()))
        .filter(|path| is_dotenv_path(path))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use assert_fs::TempDir;
    use assert_fs::prelude::*;

    #[test]
    fn finds_ignored_dotenv_files_beside_workspace_files() {
        let temp = TempDir::new().unwrap();
        for file in [
            ".env",
            "libs/foo/package.json",
            "libs/foo/.env.e2e",
            "libs/foo/.e2e.env",
            "libs/foo/.env.tracked",
            "libs/foo/.env.e2e-ci/smoke/a",
            "libs/foo/.envrc",
            "libs/foo/dist/.env",
            "libs/foo/.e2e/smoke.env",
            "libs/foo/.e2e/smoke.local.env",
            "libs/foo/.e2e/a/b/c.env",
            "libs/foo/.e2e/a/b/c/d.env",
            "libs/foo/.e2e/notes.txt",
            "libs/foo/.git/smoke.env",
            "libs/foo/e2e/smoke.env",
            ".e2e/smoke.env",
        ] {
            temp.child(file).write_str(file).unwrap();
        }
        let files: Files = ["libs/foo/package.json", "libs/foo/.env.tracked"]
            .into_iter()
            .map(|path| (PathBuf::from(path), String::new()))
            .collect();

        let found = find_ignored_dotenv_files(temp.path(), &files, vec![]);

        let expected: Vec<PathBuf> = [
            ".env",
            "libs/foo/.e2e/a/b/c.env",
            "libs/foo/.e2e/smoke.env",
            "libs/foo/.e2e/smoke.local.env",
            "libs/foo/.e2e.env",
            "libs/foo/.env.e2e",
            "libs/foo/.env.e2e-ci/smoke/a",
        ]
        .into_iter()
        .map(PathBuf::from)
        .collect();
        assert_eq!(found.keys().cloned().collect::<Vec<_>>(), expected);
        assert!(expected.iter().all(|path| is_dotenv_path(path)));
        for path in [
            "libs/foo/.envrc",
            "libs/foo/.e2e/a/b/c/d.env",
            "libs/foo/.e2e/notes.txt",
            "libs/foo/e2e/smoke.env",
            ".e2e/smoke.env",
        ] {
            assert!(!is_dotenv_path(Path::new(path)), "{path}");
        }
    }

    // Reading the pipe would block for good, so this runs on its own thread.
    #[cfg(unix)]
    #[test]
    fn skips_named_pipes() {
        use nix::sys::stat::Mode;
        use nix::unistd::mkfifo;

        let temp = TempDir::new().unwrap();
        temp.child("libs/foo/package.json").touch().unwrap();
        temp.child("libs/foo/.env.e2e/a").touch().unwrap();
        let mode = Mode::S_IRUSR | Mode::S_IWUSR;
        for pipe in ["libs/foo/.env", "libs/foo/.env.e2e/smoke"] {
            mkfifo(temp.child(pipe).path(), mode).unwrap();
        }
        std::os::unix::fs::symlink(".env", temp.child("libs/foo/.env.link").path()).unwrap();
        let files = Files::from([(PathBuf::from("libs/foo/package.json"), String::new())]);

        let (sender, receiver) = std::sync::mpsc::channel();
        let root = temp.path().to_owned();
        std::thread::spawn(move || sender.send(find_ignored_dotenv_files(&root, &files, vec![])));
        let found = receiver
            .recv_timeout(std::time::Duration::from_secs(10))
            .expect("the scan should not wait for a writer");

        assert_eq!(
            found.into_keys().collect::<Vec<_>>(),
            [PathBuf::from("libs/foo/.env.e2e/a")]
        );
    }
}
