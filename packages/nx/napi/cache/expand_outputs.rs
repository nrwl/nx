use std::path::PathBuf;

use crate::native::cache::expand_outputs;

#[napi]
pub fn expand_outputs(directory: PathBuf, entries: Vec<String>) -> anyhow::Result<Vec<String>> {
    expand_outputs::expand_outputs(directory, entries)
}

#[napi]
/// Statically checks which `paths` would be captured by the given output
/// `entries`, without touching the file system. Mirrors `expand_outputs`
/// semantics: entries match themselves and anything nested under them (so a
/// directory entry captures its contents), negated (`!`-prefixed) entries
/// exclude matches from the whole entry set, and a non-empty list with only
/// negated entries matches everything not excluded. An empty list matches
/// nothing.
pub fn match_output_paths(entries: Vec<String>, paths: Vec<String>) -> anyhow::Result<Vec<bool>> {
    expand_outputs::match_output_paths(entries, paths)
}

#[napi]
/// Batch version of get_files_for_outputs that processes multiple output
/// entries in parallel using Rayon. Each entry is a list of output paths
/// for a single task.
pub fn get_files_for_outputs_batch(
    directory: PathBuf,
    entries_batch: Vec<Vec<String>>,
) -> anyhow::Result<Vec<Vec<String>>> {
    expand_outputs::get_files_for_outputs_batch(directory, entries_batch)
}
