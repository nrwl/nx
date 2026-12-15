pub mod plugin_globs;

use crate::native::glob;

#[napi]
/// Checks which `paths` match the given `globs`, using the same glob engine
/// as the task hasher (`build_glob_set`). Used to statically match
/// `dependentTasksOutputFiles` globs against candidate paths.
pub fn match_glob_paths(globs: Vec<String>, paths: Vec<String>) -> anyhow::Result<Vec<bool>> {
    glob::match_glob_paths(globs, paths)
}
