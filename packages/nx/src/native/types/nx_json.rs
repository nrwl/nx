use crate::native::config::project::InputEntry;
use std::collections::HashMap;

#[napi(object, object_to_js = false)]
/// Stripped version of the NxJson interface for use in rust
pub struct NxJson {
    #[napi(
        ts_type = "Record<string, Array<import('../config/workspace-json-project-json').InputDefinition | string>>"
    )]
    pub named_inputs: Option<HashMap<String, Vec<InputEntry>>>,
    /// As written, which `resolve_max_cache_size` reads
    #[napi(ts_type = "string")]
    pub max_cache_size: Option<serde_json::Value>,
}
