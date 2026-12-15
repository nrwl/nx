use std::sync::Arc;

use napi::bindgen_prelude::External;

use crate::native::project_graph::types::ProjectGraph;
use crate::native::utils::find_unmatched_patterns;

#[napi]
pub fn unmatched_project_patterns(
    project_graph: &External<Arc<ProjectGraph>>,
    patterns: Vec<String>,
) -> anyhow::Result<Vec<String>> {
    let patterns: Vec<&str> = patterns.iter().map(String::as_str).collect();
    Ok(find_unmatched_patterns(&patterns, project_graph)?
        .into_iter()
        .map(String::from)
        .collect())
}
