use std::path::PathBuf;

/// If `workspace_root` is inside a git worktree, returns the main repo root.
/// Returns `None` when already in the main repo (or not in a git repo at all).
#[napi]
pub fn get_main_worktree_root(workspace_root: PathBuf) -> anyhow::Result<Option<String>> {
    crate::native::worktree::get_main_worktree_root(workspace_root)
}
