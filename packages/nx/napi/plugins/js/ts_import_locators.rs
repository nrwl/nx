use nx_core::plugins::js::ts_import_locators as core;
use std::collections::HashMap;

#[napi]
pub struct ImportResult {
    pub file: String,
    pub source_project: String,
    pub dynamic_import_expressions: Vec<String>,
    pub static_import_expressions: Vec<String>,
}

impl From<core::ImportResult> for ImportResult {
    fn from(result: core::ImportResult) -> Self {
        Self {
            file: result.file,
            source_project: result.source_project,
            dynamic_import_expressions: result.dynamic_import_expressions,
            static_import_expressions: result.static_import_expressions,
        }
    }
}

#[napi]
pub fn find_imports(
    project_file_map: HashMap<String, Vec<String>>,
) -> anyhow::Result<Vec<ImportResult>> {
    Ok(core::find_imports(project_file_map)?
        .into_iter()
        .map(Into::into)
        .collect())
}
