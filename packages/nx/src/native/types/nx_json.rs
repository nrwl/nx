use nx_project_graph::config::project::InputEntry;
use std::collections::HashMap;

/// Stripped version of the NxJson interface for use in rust
pub struct NxJson {
    pub named_inputs: Option<HashMap<String, Vec<InputEntry>>>,
    /// As written, which `resolve_max_cache_size` reads
    pub max_cache_size: Option<serde_json::Value>,
}
