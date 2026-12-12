//! An `includeIgnored` fileset group: the files it matches, and their hash.
//!
//! `hash_files` folds a group in path order — tracked files from the file
//! map, the rest through the context's index, a declared path that is missing
//! contributing nothing. `collect_ignored_file_paths` is the same expansion
//! without the hashing, for a caller that wants only the list.
//!
//! `WorkspaceFileIndex` is here because the index over the file map was, and
//! is about the workspace rather than about ignored files; see NXC-5006.

use std::collections::BTreeSet;
use std::path::Path;
use std::sync::{Arc, OnceLock};

use anyhow::Result;
use rayon::prelude::*;
use xxhash_rust::xxh3;

use super::disk_expansion::{
    FilesExpansion, NOTHING_TRACKED, PathIndex, Source, expand_globs, parse_group, scope_roots,
};
use crate::native::types::FileData;
use crate::native::workspace::ignored_index::{IgnoredIndex, RunStage};

/// Folds `(path, content hash)` pairs in path order, like a fileset; a file
/// that is gone by the time it is read is left out. `known`
/// answers from the workspace file map, when the caller trusts it, so those
/// files are not read; everything else is the index's to answer or read.
/// `stage` decides whether a held hash may be served without a stat; see
/// `RunStage`.
pub(crate) fn hash_files(
    workspace_root: &Path,
    expansion: &FilesExpansion,
    known: impl Fn(&str) -> Option<String> + Sync,
    index: &IgnoredIndex,
    stage: RunStage,
) -> String {
    let files = file_hashes(workspace_root, expansion, known, index, stage);
    fold_file_hashes(files.iter().map(|(file, hash)| (file, hash)))
}

/// `hash_files` before the fold: each existing file with its content hash, in
/// path order.
pub(crate) fn file_hashes(
    workspace_root: &Path,
    expansion: &FilesExpansion,
    known: impl Fn(&str) -> Option<String> + Sync,
    index: &IgnoredIndex,
    stage: RunStage,
) -> Vec<(String, String)> {
    expansion
        .files
        .par_iter()
        .filter_map(|file| {
            known(file)
                .or_else(|| index.hash_file(workspace_root, file, None, stage))
                .map(|hash| (file.clone(), hash))
        })
        .collect()
}

pub(crate) fn fold_file_hashes<'a>(
    files: impl IntoIterator<Item = (&'a String, &'a String)>,
) -> String {
    let mut hasher = xxh3::Xxh3::new();
    for (file, hash) in files {
        hasher.update(file.as_bytes());
        hasher.update(hash.as_bytes());
    }
    hasher.digest().to_string()
}

/// The workspace file map indexed by path, built on first use and shared by
/// everyone who asks a plan about the workspace's tracked files: workspace
/// filesets, and what a disk-backed fileset may take on trust.
pub(crate) struct WorkspaceFileIndex {
    files: Arc<Vec<FileData>>,
    by_path: OnceLock<PathIndex>,
}

impl WorkspaceFileIndex {
    pub(crate) fn new(files: Arc<Vec<FileData>>) -> Self {
        Self {
            files,
            by_path: OnceLock::new(),
        }
    }

    pub(crate) fn files(&self) -> &[FileData] {
        &self.files
    }

    pub(crate) fn by_path(&self) -> &PathIndex {
        self.by_path.get_or_init(|| PathIndex::new(&self.files))
    }

    /// Whether the file map holds this exact path, so it needs no stat.
    pub(crate) fn tracks(&self, path: &str) -> bool {
        self.by_path().find(&self.files, path).is_some()
    }

    /// The hash the file map already holds for `path`.
    pub(crate) fn hash_of(&self, path: &str) -> Option<String> {
        self.by_path()
            .find(&self.files, path)
            .map(|i| self.files[i as usize].hash.clone())
    }
}

/// The matched file paths of an `includeIgnored` fileset group, sorted, the
/// same order hashing folds them. `source` says what may be leaned on instead
/// of the disk; see `Source`.
pub(crate) fn collect_ignored_file_paths(
    globs: &[String],
    project_roots: &[String],
    source: &Source,
) -> Result<Vec<String>> {
    Ok(expand_globs(globs, project_roots, source)?.files)
}

/// The files an `includeIgnored` fileset group matches on disk, sorted.
/// Given the workspace's project roots, an entry skips projects nested below
/// the one it reads from, as hashing does.
pub fn expand_files_input(
    workspace_root: &Path,
    globs: &[String],
    project_roots: Option<Vec<String>>,
    index: &IgnoredIndex,
) -> Result<Vec<String>> {
    let roots = match project_roots {
        Some(all) => {
            let all: BTreeSet<String> = all
                .into_iter()
                .map(|root| root.trim_end_matches('/').to_string())
                .filter(|root| !root.is_empty() && root != ".")
                .collect();
            scope_roots(&parse_group(globs)?.0, &all)
        }
        None => Vec::new(),
    };
    collect_ignored_file_paths(
        globs,
        &roots,
        &index.disk_source(workspace_root, NOTHING_TRACKED),
    )
}

/// @deprecated Use `WorkspaceContext.expandFilesInput` instead, which also
/// skips a configured cache directory. This will be removed in Nx 25.
// TODO(v25): remove. The Nx Cloud client calls it on older Nx versions.
#[napi(js_name = "expandFilesInput")]
pub fn expand_files_input_from_disk(
    workspace_root: String,
    globs: Vec<String>,
    project_roots: Option<Vec<String>>,
) -> Result<Vec<String>> {
    expand_files_input(
        Path::new(&workspace_root),
        &globs,
        project_roots,
        &IgnoredIndex::new(None),
    )
}

#[cfg(test)]
mod tests {
    use super::super::disk_expansion::tests::{expand_files, globs, workspace};
    use super::*;
    use assert_fs::prelude::*;

    #[test]
    fn an_exact_path_changes_the_hash_when_the_file_appears_and_when_it_goes() {
        let temp = workspace();
        let index = IgnoredIndex::new(None);
        let input = globs(&["dist/gen/generated.d.ts"]);

        let before = expand_files(temp.path(), &input).unwrap();
        assert!(before.files.is_empty());
        let hash_before = hash_files(
            temp.path(),
            &before,
            |_| None,
            &index,
            RunStage::ATaskMayHaveWritten,
        );

        temp.child("dist/gen/generated.d.ts")
            .write_str("x")
            .unwrap();
        let after = expand_files(temp.path(), &input).unwrap();
        assert_eq!(after.files, vec!["dist/gen/generated.d.ts"]);
        let hash_after = hash_files(
            temp.path(),
            &after,
            |_| None,
            &index,
            RunStage::ATaskMayHaveWritten,
        );

        assert_ne!(hash_before, hash_after);

        std::fs::remove_file(temp.path().join("dist/gen/generated.d.ts")).unwrap();
        let gone = expand_files(temp.path(), &input).unwrap();
        assert_eq!(
            hash_files(
                temp.path(),
                &gone,
                |_| None,
                &index,
                RunStage::ATaskMayHaveWritten
            ),
            hash_before
        );
    }

    #[test]
    fn a_listed_file_that_is_gone_when_read_is_left_out() {
        let temp = workspace();
        let index = IgnoredIndex::new(None);
        let listed = expand_files(temp.path(), &globs(&["dist/gen/*.js"])).unwrap();
        let with_both = hash_files(
            temp.path(),
            &listed,
            |_| None,
            &index,
            RunStage::ATaskMayHaveWritten,
        );
        std::fs::remove_file(temp.path().join("dist/gen/a.js")).unwrap();
        let without = expand_files(temp.path(), &globs(&["dist/gen/*.js"])).unwrap();
        assert_ne!(
            hash_files(
                temp.path(),
                &listed,
                |_| None,
                &index,
                RunStage::ATaskMayHaveWritten
            ),
            with_both
        );
        assert_eq!(
            hash_files(
                temp.path(),
                &listed,
                |_| None,
                &index,
                RunStage::ATaskMayHaveWritten
            ),
            hash_files(
                temp.path(),
                &without,
                |_| None,
                &index,
                RunStage::ATaskMayHaveWritten
            )
        );
    }

    #[test]
    fn file_map_hash_wins_over_disk() {
        let temp = workspace();
        let index = IgnoredIndex::new(None);
        let expansion = expand_files(temp.path(), &globs(&["dist/gen/a.js"])).unwrap();

        let from_disk = hash_files(
            temp.path(),
            &expansion,
            |_| None,
            &index,
            RunStage::ATaskMayHaveWritten,
        );
        let from_map = hash_files(
            temp.path(),
            &expansion,
            |path| (path == "dist/gen/a.js").then(|| "known".to_string()),
            &index,
            RunStage::ATaskMayHaveWritten,
        );
        assert_ne!(from_disk, from_map);
    }
}
