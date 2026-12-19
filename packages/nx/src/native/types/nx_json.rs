use crate::types::JsInputs;
use std::collections::HashMap;

/// Stripped version of the NxJson interface for use in rust
pub struct NxJson {
    pub named_inputs: Option<HashMap<String, Vec<JsInputs>>>,
}
