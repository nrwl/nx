use crate::native::glob::plugin_globs::{self, PluginGlobs};

#[napi]
/// The `files` that pass a plugin's `createNodes` pattern, `include` and
/// `exclude`, in input order. Matches the way the project graph finds each
/// plugin's config files.
pub fn match_plugin_files(files: Vec<String>, globs: PluginGlobs) -> napi::Result<Vec<String>> {
    plugin_globs::match_plugin_files(files, globs)
        .map_err(|error| napi::Error::from_reason(format!("{error:?}")))
}
