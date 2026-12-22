use std::collections::HashMap;
use std::ptr;

use napi::bindgen_prelude::{FromNapiValue, Result, TypeName, ValidateNapiValue, ValueType};
use napi::sys;
use nx_project_graph::config::project::InputEntry;

use crate::ipc::js::Js;
use crate::ipc::value::type_of;

/// `InputDefinition | string`, read from JS.
pub struct JsInputEntry(pub InputEntry);

impl TypeName for JsInputEntry {
    fn type_name() -> &'static str {
        "InputEntry"
    }

    fn value_type() -> ValueType {
        ValueType::Unknown
    }
}

impl ValidateNapiValue for JsInputEntry {
    unsafe fn validate(_env: sys::napi_env, _value: sys::napi_value) -> Result<sys::napi_value> {
        Ok(ptr::null_mut())
    }
}

impl FromNapiValue for JsInputEntry {
    unsafe fn from_napi_value(env: sys::napi_env, value: sys::napi_value) -> Result<Self> {
        // Most inputs are strings, which need no serde reader.
        if unsafe { type_of(env, value)? } == sys::ValueType::napi_string {
            return unsafe { String::from_napi_value(env, value) }
                .map(|name| Self(InputEntry::Named(name)));
        }
        unsafe { Js::from_napi_value(env, value) }
            .map(|Js(definition)| Self(InputEntry::Definition(definition)))
    }
}

pub fn core_inputs(inputs: Vec<JsInputEntry>) -> Vec<InputEntry> {
    inputs
        .into_iter()
        .map(|JsInputEntry(input)| input)
        .collect()
}

pub fn core_named_inputs(
    named_inputs: HashMap<String, Vec<JsInputEntry>>,
) -> HashMap<String, Vec<InputEntry>> {
    named_inputs
        .into_iter()
        .map(|(name, inputs)| (name, core_inputs(inputs)))
        .collect()
}
