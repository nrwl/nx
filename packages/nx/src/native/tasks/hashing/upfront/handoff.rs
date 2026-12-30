use std::collections::HashMap;

use napi::bindgen_prelude::{External, Object, ToNapiValue};
use napi::{Env, sys};

use crate::native::tasks::task_env::EnvsReadUpfront;

/// What the up-front pass leaves for the run that follows it
pub struct UpfrontHashing {
    /// The env of each task to plan. JS's `getTaskSpecificEnv` keeps the first env it
    /// reads for a task, so a task runs with the env it hashed with.
    pub envs: EnvsReadUpfront,
    /// The hash of each task hashed up front
    pub hashes: HashMap<String, String>,
    /// Nothing reads `task.hashDetails`, for the hashes of the run too
    pub skip_hash_details: bool,
}

/// What a driver returns: `hashes`, each hashed task's `Hash`, and the
/// `handle` JS passes to the native orchestrator
pub struct Upfront<H> {
    pub hashes: H,
    pub handle: UpfrontHashing,
}

impl<H: ToNapiValue> ToNapiValue for Upfront<H> {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> napi::Result<sys::napi_value> {
        let mut upfront = Object::new(&Env::from(env))?;
        upfront.set("hashes", val.hashes)?;
        upfront.set("handle", External::new(val.handle))?;
        unsafe { Object::to_napi_value(env, upfront) }
    }
}
