use napi::bindgen_prelude::{Object, ToNapiValue};
use napi::{Env, sys};

use crate::native::tasks::details::HashedTask;
use crate::native::tasks::hashing::task_hasher::HashInputs;
use crate::native::tasks::types::Task;
use crate::native::types::{SharedStr, SharedStrMap};

/// A task's `Hash`, as `InProcessTaskHasher.createHashDetails` builds it
pub struct UpfrontHash {
    pub value: String,
    /// None when nothing reads `task.hashDetails`
    pub details: Option<UpfrontHashDetails>,
    /// Only when a subscriber reads them
    pub inputs: Option<HashInputs>,
}

pub struct UpfrontHashDetails {
    /// `hashTaskCommand`, folded into the hash's `value`
    pub command: String,
    /// `hashDetails.nodes`
    pub nodes: SharedStrMap,
}

impl UpfrontHash {
    pub fn value(&self) -> String {
        self.value.clone()
    }
}

impl ToNapiValue for UpfrontHash {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> napi::Result<sys::napi_value> {
        let napi_env = Env::from(env);
        let mut hash = Object::new(&napi_env)?;
        hash.set("value", val.value)?;
        if let Some(UpfrontHashDetails { command, nodes }) = val.details {
            let mut details = Object::new(&napi_env)?;
            details.set("command", command)?;
            details.set("nodes", nodes)?;
            details.set("implicitDeps", Object::new(&napi_env)?)?;
            details.set("runtime", Object::new(&napi_env)?)?;
            hash.set("details", details)?;
        }
        if let Some(inputs) = val.inputs {
            hash.set("inputs", inputs)?;
        }
        unsafe { Object::to_napi_value(env, hash) }
    }
}

/// `Record<string, Hash>`: the tasks hashed up front
pub struct UpfrontHashes(pub Vec<(String, UpfrontHash)>);

impl ToNapiValue for UpfrontHashes {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> napi::Result<sys::napi_value> {
        let _guard = SharedStr::install_handle_cache();
        let mut hashes = Object::new(&Env::from(env))?;
        for (task_id, hash) in val.0 {
            hashes.set(task_id, hash)?;
        }
        unsafe { Object::to_napi_value(env, hashes) }
    }
}

/// The row `TaskDetails.recordTaskDetails` keeps for a hashed task
pub(super) fn details_row(task: &Task, hash: &UpfrontHash) -> HashedTask {
    HashedTask {
        hash: hash.value.clone(),
        project: task.target.project.clone(),
        target: task.target.target.clone(),
        configuration: task.target.configuration.clone(),
    }
}
