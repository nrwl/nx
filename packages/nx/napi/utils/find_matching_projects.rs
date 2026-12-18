use std::sync::Arc;

use napi::bindgen_prelude::External;

use nx_core::project_graph::hashing::HashingProjectGraph;
use nx_core::utils::find_unmatched_patterns;

#[napi]
pub fn unmatched_project_patterns(
    project_graph: &External<Arc<HashingProjectGraph>>,
    patterns: Vec<String>,
) -> anyhow::Result<Vec<String>> {
    let patterns: Vec<&str> = patterns.iter().map(String::as_str).collect();
    Ok(find_unmatched_patterns(&patterns, project_graph)?
        .into_iter()
        .map(String::from)
        .collect())
}
