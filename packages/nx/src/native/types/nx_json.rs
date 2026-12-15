use crate::config::project::InputEntries;
use std::collections::HashMap;

/// Stripped version of the NxJson interface for use in rust
pub struct NxJson {
    pub named_inputs: Option<HashMap<String, InputEntries>>,
    /// As written, which `resolve_max_cache_size` reads
    #[napi(ts_type = "string")]
    pub max_cache_size: Option<serde_json::Value>,
}
