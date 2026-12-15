//! Project-level `nx affected`: the locators that name touched projects.
//!
//! Graph pruning stays in TypeScript: the native `HashingProjectGraph` models
//! `dependencies` as `HashMap<String, Vec<String>>`, with no edge `type` or
//! `source`, so it cannot rebuild what `filterAffected` returns.

use super::implicit_dependencies::implicitly_touched_projects;
use super::project_glob_changes::projects_from_project_glob_changes;
use super::touched_projects::touched_projects;
use crate::project_graph::hashing::HashingProjectGraph;
use crate::types::NxJson;

pub struct AffectedOptions {
    pub project_glob_patterns: Vec<String>,
    pub project_deletion_affects_all_projects: bool,
    pub workspace_root: String,
}

/// The native locators' touched project names, in locator order, unsorted
/// overall and with duplicates. Every branch is deterministic, and must stay
/// so: this order reaches `result.nodes` insertion order and so
/// `nx show projects --affected`.
pub fn locate_touched_projects(
    graph: &HashingProjectGraph,
    nx_json: &NxJson,
    touched_files: &[String],
    options: &AffectedOptions,
) -> anyhow::Result<Vec<String>> {
    let mut touched: Vec<String> = Vec::new();
    touched.extend(touched_projects(graph, touched_files));
    touched.extend(implicitly_touched_projects(graph, nx_json, touched_files)?);
    touched.extend(projects_from_project_glob_changes(
        graph,
        touched_files,
        options,
    )?);
    Ok(touched)
}

pub fn directly_touched_projects(
    graph: &HashingProjectGraph,
    touched_files: &[String],
) -> Vec<String> {
    touched_projects(graph, touched_files)
}

/// Sorted, because `HashingProjectGraph.nodes` is a `HashMap` and callers surface this
/// list directly — `nx show projects --affected --json` would otherwise emit the
/// same set in a different order on every run.
pub(super) fn all_project_names(graph: &HashingProjectGraph) -> Vec<String> {
    let mut names: Vec<String> = graph.nodes.keys().cloned().collect();
    names.sort();
    names
}
