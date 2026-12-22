use std::collections::HashMap;
use std::sync::Arc;

use napi::bindgen_prelude::{Buffer, Env, External, Object, ToNapiValue};
use napi::sys;
use nx_core::project_graph::hashing::HashingProjectGraph;
use nx_core::tasks::hashing::task_hasher as core;
use nx_core::tasks::types::HashPlans;
use nx_core::types::FileData;
use nx_core::workspace::ignored_index::IgnoredIndexReader;
use nx_core::workspace::types::ProjectFiles;

use crate::types::{SharedStrMap, install_handle_cache};

/// NAPI-compatible struct for returning hash inputs to JavaScript
#[napi(object)]
#[derive(Clone, Debug)]
pub struct HashInputs {
    /// Expanded file paths that were used as inputs
    pub files: Vec<String>,
    /// Runtime commands
    pub runtime: Vec<String>,
    /// Environment variable names
    pub environment: Vec<String>,
    /// Dependent task outputs
    pub dep_outputs: Vec<String>,
    /// External dependencies
    pub external: Vec<String>,
}

impl From<core::HashInputs> for HashInputs {
    fn from(inputs: core::HashInputs) -> Self {
        Self {
            files: inputs.files,
            runtime: inputs.runtime,
            environment: inputs.environment,
            dep_outputs: inputs.dep_outputs,
            external: inputs.external,
        }
    }
}

#[napi(object)]
pub struct HashDetails {
    pub value: String,
    #[napi(ts_type = "Record<string, string>")]
    pub details: SharedStrMap,
    /// Structured inputs used for hashing (file patterns, env vars, etc.)
    pub inputs: HashInputs,
}

impl From<core::HashDetails> for HashDetails {
    fn from(details: core::HashDetails) -> Self {
        Self {
            value: details.value,
            details: details.details.into(),
            inputs: details.inputs.into(),
        }
    }
}

#[napi(object)]
pub struct HasherOptions {
    pub selectively_hash_ts_config: bool,
}

impl From<HasherOptions> for core::HasherOptions {
    fn from(options: HasherOptions) -> Self {
        Self {
            selectively_hash_ts_config: options.selectively_hash_ts_config,
        }
    }
}

/// Return type of `hash_plans`. Shares JS strings for pooled detail keys and
/// values across tasks during a single conversion. The cache owns its Arcs
/// and is cleared before the native call's handle scope ends.
pub struct TaskHashes(core::TaskHashes);

impl ToNapiValue for TaskHashes {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> napi::Result<sys::napi_value> {
        let _guard = install_handle_cache();
        let mut object = Object::new(&Env::from(env))?;
        for (task_id, details) in val.0.0 {
            object.set(task_id, HashDetails::from(details))?;
        }
        unsafe { Object::to_napi_value(env, object) }
    }
}

/// Return type of `hash_plans_settled`
pub struct SettledHashes(core::SettledHashes);

impl ToNapiValue for SettledHashes {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> napi::Result<sys::napi_value> {
        let mut object = Object::new(&Env::from(env))?;
        object.set("hashes", TaskHashes(val.0.hashes))?;
        let errors: HashMap<String, String> = val
            .0
            .failed
            .into_iter()
            .map(|(id, e)| (id, format!("{e:#}")))
            .collect();
        object.set("errors", errors)?;
        unsafe { Object::to_napi_value(env, object) }
    }
}

/// Shares its state, caches included, with clones such as the native orchestrator's
#[napi]
pub struct TaskHasher {
    pub(super) inner: core::TaskHasher,
}

#[napi]
impl TaskHasher {
    #[napi(constructor)]
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        workspace_root: String,
        #[napi(ts_arg_type = "ExternalObject<HashingProjectGraph>")] project_graph: &External<
            Arc<HashingProjectGraph>,
        >,
        #[napi(ts_arg_type = "ExternalObject<Record<string, Array<FileData>>>")]
        project_file_map: &External<Arc<ProjectFiles>>,
        #[napi(ts_arg_type = "ExternalObject<Array<FileData>>")] all_workspace_files: &External<
            Arc<Vec<FileData>>,
        >,
        ts_config: Buffer,
        ts_config_paths: HashMap<String, Vec<String>>,
        root_tsconfig_path: Option<String>,
        options: Option<HasherOptions>,
        #[napi(ts_arg_type = "ExternalObject<IgnoredIndexReader>")] ignored_index: &External<
            Arc<IgnoredIndexReader>,
        >,
    ) -> Self {
        Self {
            inner: core::TaskHasher::new(
                workspace_root,
                project_graph,
                project_file_map,
                all_workspace_files,
                ts_config.to_vec(),
                ts_config_paths,
                root_tsconfig_path,
                options.map(Into::into),
                ignored_index,
            ),
        }
    }

    /// Hash each task's instructions using the env map keyed by `task.id`.
    /// Every task in `hash_plans` must have an entry in `per_task_envs` —
    /// a missing id surfaces as an error rather than silently hashing
    /// against an empty env. Callers that want to hash all tasks against
    /// the same env should build `per_task_envs` by keying that env under
    /// every task id.
    #[napi(ts_return_type = "Record<string, HashDetails>")]
    pub fn hash_plans(
        &self,
        #[napi(ts_arg_type = "ExternalObject<Record<string, Array<HashInstruction>>>")]
        hash_plans: &External<HashPlans>,
        per_task_envs: HashMap<String, HashMap<String, String>>,
        cwd: String,
        collect_task_inputs: Option<bool>,
    ) -> anyhow::Result<TaskHashes> {
        self.inner
            .hash_plans(hash_plans, per_task_envs, cwd, collect_task_inputs)
            .map(TaskHashes)
    }

    /// Like `hash_plans`, but only for the plans the planner did not defer
    /// (`HashPlans::deferred`: a task that reads another task's outputs, or a
    /// disk-backed fileset whose directory contains, or sits inside, an
    /// upstream task's output, or one that hashes its absolute cwd). The rest
    /// are left out and hash where they run; their ids are absent from the
    /// result and need no entry in `per_task_envs`.
    #[napi(ts_return_type = "Record<string, HashDetails>")]
    pub fn hash_plans_upfront(
        &self,
        #[napi(ts_arg_type = "ExternalObject<Record<string, Array<HashInstruction>>>")]
        hash_plans: &External<HashPlans>,
        per_task_envs: HashMap<String, HashMap<String, String>>,
        cwd: String,
        collect_task_inputs: Option<bool>,
    ) -> anyhow::Result<TaskHashes> {
        self.inner
            .hash_plans_upfront(hash_plans, per_task_envs, cwd, collect_task_inputs)
            .map(TaskHashes)
    }

    /// Hashes `task_ids` from plans built earlier, so a task the up-front batch
    /// deferred needs no second planning pass. Ids without a plan are absent
    /// from the result.
    #[napi(ts_return_type = "Record<string, HashDetails>")]
    pub fn hash_plans_for(
        &self,
        #[napi(ts_arg_type = "ExternalObject<Record<string, Array<HashInstruction>>>")]
        hash_plans: &External<HashPlans>,
        task_ids: Vec<String>,
        per_task_envs: HashMap<String, HashMap<String, String>>,
        cwd: String,
        collect_task_inputs: Option<bool>,
    ) -> anyhow::Result<TaskHashes> {
        self.inner
            .hash_plans_for(
                hash_plans,
                task_ids,
                per_task_envs,
                cwd,
                collect_task_inputs,
            )
            .map(TaskHashes)
    }

    /// `hashPlansFor`, with each task that failed to plan or hash in `errors`
    /// instead of failing the rest
    #[napi(
        ts_return_type = "{ hashes: Record<string, HashDetails>, errors: Record<string, string> }"
    )]
    pub fn hash_plans_settled(
        &self,
        #[napi(ts_arg_type = "ExternalObject<Record<string, Array<HashInstruction>>>")]
        hash_plans: &External<HashPlans>,
        task_ids: Vec<String>,
        per_task_envs: HashMap<String, HashMap<String, String>>,
        cwd: String,
        collect_task_inputs: Option<bool>,
    ) -> anyhow::Result<SettledHashes> {
        self.inner
            .hash_plans_settled(
                hash_plans,
                task_ids,
                per_task_envs,
                cwd,
                collect_task_inputs,
            )
            .map(SettledHashes)
    }
}
