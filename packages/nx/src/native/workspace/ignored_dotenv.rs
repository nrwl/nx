//! The gitignored dotenv files beside the workspace files. A walk leaves them
//! out, but plugins read them while building the graph, so a watching context
//! keeps their hashes to say which changed when the watch dropped events.

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use rayon::prelude::*;
use walkdir::WalkDir;

use super::context::Files;
use crate::native::hasher::hash_file_path;

/// Whether a task could load `path` as a dotenv file: `.env`, `.env.<id>` or
/// `.<id>.env`, or a file under a `.env.<id>` directory, as an id can hold `/`.
pub(super) fn is_dotenv_path(path: &Path) -> bool {
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(is_dotenv_name)
        || path
            .ancestors()
            .skip(1)
            .filter_map(|dir| dir.file_name()?.to_str())
            .any(is_dotenv_dir_name)
}

fn is_dotenv_name(name: &str) -> bool {
    name == ".env"
        || name.starts_with(".env.")
        || (name.len() > ".env".len() + 1 && name.starts_with('.') && name.ends_with(".env"))
}

fn is_dotenv_dir_name(name: &str) -> bool {
    name.starts_with(".env.")
}

/// The dotenv files in every directory that holds one of `files`, less
/// `files` themselves, with their hashes.
pub(super) fn find_ignored_dotenv_files(workspace_root: &Path, files: &Files) -> Files {
    let mut dirs = HashSet::from([Path::new("")]);
    for path in files.keys() {
        for dir in path.ancestors().skip(1) {
            if !dirs.insert(dir) {
                break;
            }
        }
    }
    dirs.into_par_iter()
        .flat_map_iter(|dir| dotenv_files_in(workspace_root, dir))
        .filter(|path| !files.contains_key(path))
        .filter_map(|path| {
            let hash = hash_file_path(workspace_root.join(&path))?;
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
        let Some(name) = name.to_str() else {
            continue;
        };
        if !is_dotenv_name(name) {
            continue;
        }
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            found.push(dir.join(name));
        } else if is_dotenv_dir_name(name) {
            found.extend(
                WalkDir::new(entry.path())
                    .into_iter()
                    .flatten()
                    .filter(|nested| !nested.file_type().is_dir())
                    .filter_map(|nested| {
                        Some(nested.path().strip_prefix(workspace_root).ok()?.to_owned())
                    }),
            );
        }
    }
    found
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
            "libs/foo/.venv/.env",
        ] {
            temp.child(file).write_str(file).unwrap();
        }
        let files: Files = ["libs/foo/package.json", "libs/foo/.env.tracked"]
            .into_iter()
            .map(|path| (PathBuf::from(path), String::new()))
            .collect();

        let found = find_ignored_dotenv_files(temp.path(), &files);

        let expected: Vec<PathBuf> = [
            ".env",
            "libs/foo/.e2e.env",
            "libs/foo/.env.e2e",
            "libs/foo/.env.e2e-ci/smoke/a",
        ]
        .into_iter()
        .map(PathBuf::from)
        .collect();
        assert_eq!(found.keys().cloned().collect::<Vec<_>>(), expected);
        assert!(expected.iter().all(|path| is_dotenv_path(path)));
        assert!(!is_dotenv_path(Path::new("libs/foo/.envrc")));
    }
}
