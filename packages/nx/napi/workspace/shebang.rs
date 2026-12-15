use std::path::PathBuf;

use crate::native::workspace::shebang;

/// A workspace file that starts with `#!`, with its header (see
/// `read_shebang_header`).
#[napi(object)]
pub struct ShebangFile {
    pub file: String,
    pub header: String,
}

/// The `files` (workspace-relative) that start with `#!`, each with its header
/// (see `read_shebang_header`), read in parallel and sorted by path. Files that
/// cannot be read are left out, as are entries that `join` would follow out of
/// the root (rooted, drive-prefixed, or climbing with `..`).
#[napi]
pub fn read_shebang_headers(workspace_root: PathBuf, files: Vec<String>) -> Vec<ShebangFile> {
    shebang::read_shebang_headers(workspace_root, files)
        .into_iter()
        .map(|found| ShebangFile {
            file: found.file,
            header: found.header,
        })
        .collect()
}
