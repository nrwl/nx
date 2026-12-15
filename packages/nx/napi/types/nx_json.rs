use std::collections::HashMap;

use nx_core::types as core;

use super::{JsInputEntry, core_named_inputs};

#[napi(object, object_to_js = false)]
/// Stripped version of the NxJson interface for use in rust
pub struct NxJson {
    #[napi(
        ts_type = "Record<string, Array<import('../config/workspace-json-project-json').InputDefinition | string>>"
    )]
    pub named_inputs: Option<HashMap<String, Vec<JsInputEntry>>>,
}

impl From<NxJson> for core::NxJson {
    fn from(nx_json: NxJson) -> Self {
        Self {
            named_inputs: nx_json.named_inputs.map(core_named_inputs),
        }
    }
}
