mod dep_outputs;
pub mod hash_plan_inspector;
pub mod hash_planner;
pub mod hashers;
mod inputs;
pub(crate) mod plan;
mod plan_memo;
mod recorded_globs;
pub mod task_hasher;
pub mod types;
pub mod ultracache_eligibility;
mod utils;

#[cfg(not(target_arch = "wasm32"))]
pub mod details;
#[cfg(not(target_arch = "wasm32"))]
mod napi_compat;
#[cfg(not(target_arch = "wasm32"))]
pub mod readiness;
#[cfg(not(target_arch = "wasm32"))]
pub mod running_tasks_service;
#[cfg(not(target_arch = "wasm32"))]
pub mod task_history;
#[cfg(not(target_arch = "wasm32"))]
pub mod task_invocation_tracker;

pub use crate::types::{
    DepsOutputsInput, EnvironmentInput, ExternalDependenciesInput, FileData, FileSetInput,
    InputsInput, JsonInput, NxJson, RuntimeInput, SharedStr, SharedStrMap, WorkingDirectoryInput,
};
