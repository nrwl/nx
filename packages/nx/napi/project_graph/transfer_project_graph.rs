use std::sync::Arc;

use napi::bindgen_prelude::External;
use nx_core::project_graph::hashing as core;

use crate::project_graph::hashing::HashingProjectGraph;

#[napi]
/// Transfer the project graph from the JS world to the Rust world, so that we can pass the project graph via memory quicker
/// This wont be needed once the project graph is created in Rust
pub fn transfer_project_graph(
    project_graph: HashingProjectGraph,
) -> External<Arc<core::HashingProjectGraph>> {
    External::new(Arc::new(project_graph.into()))
}
