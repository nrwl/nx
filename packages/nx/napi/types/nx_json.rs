use std::collections::HashMap;

use nx_core::types as core;

use super::{JsInputs, core_named_inputs};

#[napi(object)]
/// Stripped version of the NxJson interface for use in rust
pub struct NxJson {
    #[napi(
        ts_type = "Record<string, Array<InputsInput | string | FileSetInput | RuntimeInput | EnvironmentInput | ExternalDependenciesInput | DepsOutputsInput | WorkingDirectoryInput | JsonInput>>"
    )]
    pub named_inputs: Option<HashMap<String, Vec<JsInputs>>>,
}

impl From<NxJson> for core::NxJson {
    fn from(nx_json: NxJson) -> Self {
        Self {
            named_inputs: nx_json.named_inputs.map(core_named_inputs),
        }
    }
}
