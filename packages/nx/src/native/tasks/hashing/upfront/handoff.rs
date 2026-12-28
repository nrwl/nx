use std::collections::HashMap;
use std::sync::Arc;

use napi::bindgen_prelude::{External, Object, ToNapiValue};
use napi::{Env, sys};

use crate::native::tasks::task_env::EnvsReadUpfront;

/// What the up-front pass leaves for the run that follows it
pub struct UpfrontHashing {
    /// Each candidate's env. JS's `getTaskSpecificEnv` keeps the first env it
    /// reads for a task, so a task runs with the env it hashed with.
    pub envs: EnvsReadUpfront,
    /// The hash of each task hashed up front
    pub hashes: HashMap<String, String>,
    /// Nothing reads `task.hashDetails`, for the hashes of the run too
    pub skip_hash_details: bool,
}

impl UpfrontHashing {
    /// Each candidate's env, with the envs that tasks share held once
    pub fn task_envs(&self) -> UpfrontTaskEnvs {
        let (mut envs, mut index_of) = (vec![], HashMap::new());
        let env_index_by_task = (self.envs.0.iter())
            .map(|(task_id, env)| {
                let index = *index_of.entry(Arc::as_ptr(env)).or_insert_with(|| {
                    envs.push(env.to_map());
                    envs.len() as u32 - 1
                });
                (task_id.clone(), index)
            })
            .collect();
        UpfrontTaskEnvs {
            envs,
            env_index_by_task,
        }
    }
}

#[napi(object)]
pub struct UpfrontTaskEnvs {
    pub envs: Vec<HashMap<String, String>>,
    pub env_index_by_task: HashMap<String, u32>,
}

/// The envs the tasks were hashed with, for the JS orchestrator to run them with
#[napi]
pub fn upfront_task_envs(
    #[napi(ts_arg_type = "ExternalObject<UpfrontHashing>")] handle: &External<UpfrontHashing>,
) -> UpfrontTaskEnvs {
    handle.task_envs()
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
