use crate::native::glob::plugin_globs;

/// The globs that decide which files a plugin's `createNodes` receives.
#[napi(object)]
pub struct PluginGlobs {
    /// The plugin's `createNodes` pattern. Omitted, every file passes it.
    pub pattern: Option<String>,
    pub include: Option<Vec<String>>,
    pub exclude: Option<Vec<String>>,
    /// Names the plugin in pattern errors.
    pub name: Option<String>,
    /// The plugin's position in `nx.json` `plugins`, for pattern errors.
    pub index: Option<u32>,
}

impl From<PluginGlobs> for plugin_globs::PluginGlobs {
    fn from(globs: PluginGlobs) -> Self {
        Self {
            pattern: globs.pattern,
            include: globs.include,
            exclude: globs.exclude,
            name: globs.name,
            index: globs.index,
        }
    }
}

#[napi]
/// The `files` that pass a plugin's `createNodes` pattern, `include` and
/// `exclude`, in input order. Matches the way the project graph finds each
/// plugin's config files.
pub fn match_plugin_files(files: Vec<String>, globs: PluginGlobs) -> napi::Result<Vec<String>> {
    plugin_globs::match_plugin_files(files, globs.into())
        .map_err(|error| napi::Error::from_reason(format!("{error:?}")))
}
