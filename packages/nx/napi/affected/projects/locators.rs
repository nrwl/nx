use std::sync::Arc;

use napi::Status;
use napi::bindgen_prelude::{External, Promise};
use napi::threadsafe_function::ThreadsafeFunction;
use nx_core::affected::projects::locators as core;
use nx_core::project_graph::hashing::HashingProjectGraph;

use crate::types::NxJson;

/// A locator implemented in JavaScript, called once per run with the changed paths.
///
/// `CalleeHandled = false` (the fifth generic) is load-bearing: the `true` default
/// calls back Node-style as `(err, value)`, which the hand-written `ts_arg_type`
/// below would not reflect. Never hold one of these on a `#[napi]` struct — it
/// keeps an event-loop reference and the host never exits.
pub type JsLocator =
    ThreadsafeFunction<Vec<String>, Promise<Vec<String>>, Vec<String>, Status, false>;

#[napi(object)]
pub struct AffectedOptions {
    /// `createNodes` globs of every loaded plugin. Resolved in TypeScript because
    /// `getPlugins` is async and spawns plugin workers.
    pub project_glob_patterns: Vec<String>,
    pub project_deletion_affects_all_projects: bool,
    pub workspace_root: String,
}

impl From<AffectedOptions> for core::AffectedOptions {
    fn from(options: AffectedOptions) -> Self {
        Self {
            project_glob_patterns: options.project_glob_patterns,
            project_deletion_affects_all_projects: options.project_deletion_affects_all_projects,
            workspace_root: options.workspace_root,
        }
    }
}

/// Runs every locator and returns the touched project names, in locator order,
/// unsorted overall and with duplicates. Callers dedupe by walking the graph.
///
/// Every branch is deterministic, and must stay so: this order reaches
/// `result.nodes` insertion order and so `nx show projects --affected`.
#[napi]
pub async fn locate_touched_projects(
    project_graph: &External<Arc<HashingProjectGraph>>,
    nx_json: NxJson,
    touched_files: Vec<String>,
    options: AffectedOptions,
    #[napi(ts_arg_type = "Array<(files: string[]) => Promise<string[]>>")] js_locators: Vec<
        JsLocator,
    >,
) -> napi::Result<Vec<String>> {
    let graph = Arc::clone(project_graph);
    let mut touched =
        core::locate_touched_projects(&graph, &nx_json.into(), &touched_files, &options.into())?;

    for locator in js_locators {
        let promise = locator.call_async(touched_files.clone()).await?;
        touched.extend(promise.await?);
    }

    Ok(touched)
}

/// Only the projects that own a changed file, one entry per file, in input
/// order. `nx release` version plans ignore implicit and config-derived touches.
#[napi]
pub fn directly_touched_projects(
    project_graph: &External<Arc<HashingProjectGraph>>,
    touched_files: Vec<String>,
) -> Vec<String> {
    core::directly_touched_projects(project_graph, &touched_files)
}
