//! Reads these task types from JS for the bindings that still live in this
//! crate. Declarations come from the napi crate's mirrors, so none are generated here.

use napi::bindgen_prelude::{FromNapiValue, Object, TypeName, ValueType};
use napi::{Error, Status, sys};

use super::running_tasks_service::TaskReadiness;
use super::types::{Task, TaskGraph, TaskGraphEdge, TaskHashDetails, TaskResult, TaskTarget};
use crate::config::project::{TaskUltracacheSettings, UltracacheMode};

fn required<T: FromNapiValue>(object: &Object, key: &str) -> napi::Result<T> {
    object
        .get::<T>(key)?
        .ok_or_else(|| Error::new(Status::InvalidArg, format!("Missing field `{key}`")))
}

fn optional<T: FromNapiValue>(object: &Object, key: &str) -> napi::Result<Option<T>> {
    Ok(object.get::<Option<T>>(key)?.flatten())
}

macro_rules! from_js_object {
    ($ty:ident { $($kind:ident $field:ident: $key:literal),* $(,)? }) => {
        impl TypeName for $ty {
            fn type_name() -> &'static str {
                stringify!($ty)
            }

            fn value_type() -> ValueType {
                ValueType::Object
            }
        }

        impl FromNapiValue for $ty {
            unsafe fn from_napi_value(
                env: sys::napi_env,
                value: sys::napi_value,
            ) -> napi::Result<Self> {
                let object = unsafe { Object::from_napi_value(env, value)? };
                Ok(Self {
                    $($field: $kind(&object, $key)?,)*
                })
            }
        }
    };
}

from_js_object!(Task {
    required id: "id",
    required target: "target",
    required overrides: "overrides",
    required outputs: "outputs",
    optional project_root: "projectRoot",
    optional hash: "hash",
    optional hash_details: "hashDetails",
    optional start_time: "startTime",
    optional end_time: "endTime",
    required cache: "cache",
    optional parallelism: "parallelism",
    optional continuous: "continuous",
    optional ultracache: "ultracache",
});

from_js_object!(TaskTarget {
    required project: "project",
    required target: "target",
    optional configuration: "configuration",
});

from_js_object!(TaskHashDetails {
    required command: "command",
    required nodes: "nodes",
    optional implicit_deps: "implicitDeps",
    optional runtime: "runtime",
});

from_js_object!(TaskUltracacheSettings {
    optional mode: "mode",
    optional collect_stats: "collectStats",
    optional ignore_reads: "ignoreReads",
    optional ignore_writes: "ignoreWrites",
    optional include_unstable_files: "includeUnstableFiles",
    optional exclude_folder_state_hash: "excludeFolderStateHash",
});

from_js_object!(TaskResult {
    required task: "task",
    required status: "status",
    required code: "code",
    optional terminal_output: "terminalOutput",
});

from_js_object!(TaskGraphEdge {
    required id: "id",
    optional wait_for: "waitFor",
    optional inputs: "inputs",
});

from_js_object!(TaskGraph {
    required roots: "roots",
    required tasks: "tasks",
    required dependencies: "dependencies",
    required continuous_dependencies: "continuousDependencies",
});

impl FromNapiValue for UltracacheMode {
    unsafe fn from_napi_value(env: sys::napi_env, value: sys::napi_value) -> napi::Result<Self> {
        match unsafe { String::from_napi_value(env, value)? }.as_str() {
            "on" => Ok(Self::On),
            "warn" => Ok(Self::Warn),
            "error" => Ok(Self::Error),
            "off" => Ok(Self::Off),
            other => Err(Error::new(
                Status::InvalidArg,
                format!("value `{other}` does not match any variant of enum `UltracacheMode`"),
            )),
        }
    }
}

impl TypeName for TaskReadiness {
    fn type_name() -> &'static str {
        "TaskReadiness"
    }

    fn value_type() -> ValueType {
        ValueType::Number
    }
}

impl FromNapiValue for TaskReadiness {
    unsafe fn from_napi_value(env: sys::napi_env, value: sys::napi_value) -> napi::Result<Self> {
        match unsafe { i32::from_napi_value(env, value)? } {
            0 => Ok(Self::Pending),
            1 => Ok(Self::Ready),
            2 => Ok(Self::Failed),
            other => Err(Error::new(
                Status::InvalidArg,
                format!("value `{other}` does not match any variant of enum `TaskReadiness`"),
            )),
        }
    }
}
