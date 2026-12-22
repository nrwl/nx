use std::collections::HashMap;
use std::ptr;

use napi::bindgen_prelude::{Array, FromNapiValue, Result, TypeName, ValidateNapiValue, ValueType};
use napi::{check_status, sys};
use nx_project_graph::config::project::{InputEntries, InputEntry};

use crate::ipc::js;
use crate::ipc::value::{JsReader, type_of};

/// A list of `InputDefinition | string`, read from JS with one reader for all
/// its objects.
pub struct JsInputEntries(pub InputEntries);

impl TypeName for JsInputEntries {
    fn type_name() -> &'static str {
        "InputEntries"
    }

    fn value_type() -> ValueType {
        ValueType::Object
    }
}

impl ValidateNapiValue for JsInputEntries {
    unsafe fn validate(env: sys::napi_env, value: sys::napi_value) -> Result<sys::napi_value> {
        unsafe { Array::validate(env, value) }
    }
}

impl FromNapiValue for JsInputEntries {
    unsafe fn from_napi_value(env: sys::napi_env, value: sys::napi_value) -> Result<Self> {
        let mut len = 0;
        check_status!(
            unsafe { sys::napi_get_array_length(env, value, &mut len) },
            "Failed to get Array length"
        )?;
        let mut entries = Vec::with_capacity(len as usize);
        let mut reader = None;
        for index in 0..len {
            let mut item = ptr::null_mut();
            check_status!(unsafe { sys::napi_get_element(env, value, index, &mut item) })?;
            // Most inputs are strings, which need no serde reader.
            entries.push(
                if unsafe { type_of(env, item)? } == sys::ValueType::napi_string {
                    InputEntry::Named(unsafe { String::from_napi_value(env, item)? })
                } else {
                    let reader = reader.get_or_insert_with(|| JsReader::new(env));
                    InputEntry::Definition(unsafe { js::read(reader, item)? })
                },
            );
        }
        Ok(Self(entries.into()))
    }
}

pub fn core_named_inputs(
    named_inputs: HashMap<String, JsInputEntries>,
) -> HashMap<String, InputEntries> {
    named_inputs
        .into_iter()
        .map(|(name, JsInputEntries(inputs))| (name, inputs))
        .collect()
}
