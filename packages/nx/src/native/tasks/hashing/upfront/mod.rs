//! `hashTasksThatDoNotDependOnOutputsOfOtherTasks`: hashes, before anything
//! runs, the tasks whose hash reads no other task's outputs

mod envs;
mod handoff;
mod in_process;
mod results;
mod tasks_to_plan;
mod through_daemon;

use std::collections::HashMap;
use std::mem;
use std::path::PathBuf;
use std::sync::Arc;

use napi::Env;
use napi::bindgen_prelude::{ClassInstance, Either, External, PromiseRaw};

use crate::native::daemon::napi::global_daemon_client;
use crate::native::ipc::value::DaemonValue;
use crate::native::tasks::details::TaskDetails;
use crate::native::tasks::hashing::task_hashing::{GlobalTaskHasher, global_task_hasher};
use crate::native::tasks::task_env::{ProcessEnv, TaskEnvBuilder};
use crate::native::tasks::types::{Task, TaskGraph};
use crate::native::ultracache::UltracacheConfigurations;
use envs::EnvsOfTasksToPlan;
use handoff::Upfront;
pub use handoff::UpfrontHashing;
use in_process::InProcess;
use results::UpfrontHashes;
use tasks_to_plan::tasks_to_plan;
use through_daemon::{DaemonAnswer, ThroughDaemon};

/// What only JS knows of the tasks to hash
#[cfg_attr(test, derive(Default))]
#[napi(object)]
pub struct UpfrontHashingOptions {
    /// The tasks to hash when not the whole graph: an agent runs a few of them
    pub task_ids: Option<Vec<String>>,
    /// Tasks whose executor has a custom hasher, which hash at run time
    pub custom_hasher_task_ids: Vec<String>,
    /// `ultracacheEligibilityOptions`' `customHasherTaskIds`, when the hasher has configurations
    pub plan_custom_hasher_task_ids: Option<Vec<String>>,
    /// `JSON.stringify` of the sorted overrides of each task that has any. The
    /// daemon reads them off its request's tasks instead.
    pub overrides: HashMap<String, String>,
    /// `process.env`
    pub env: HashMap<String, String>,
    /// `process.cwd()`
    pub cwd: String,
    pub workspace_root: String,
    /// Nothing reads `task.hashDetails`: no Nx Cloud runner, no `postTasksExecution`
    pub skip_hash_details: bool,
    /// `pruneTaskGraph(taskGraph)`, which the daemon is sent where it hashes
    #[napi(ts_type = "TaskGraph")]
    pub daemon_task_graph: Option<DaemonValue>,
}

/// Hashes the tasks that need no other task's outputs and records their
/// details. A task left out of `hashes` hashes at run time.
#[napi(ts_return_type = "UpfrontHashes | Promise<UpfrontHashes>")]
pub fn hash_tasks_upfront<'env>(
    env: &'env Env,
    #[napi(ts_arg_type = "ExternalObject<TaskGraph>")] task_graph: &External<TaskGraph>,
    mut options: UpfrontHashingOptions,
    // The run's, which decide the tasks that wait for their producers
    deferral_configurations: Option<ClassInstance<'_, UltracacheConfigurations>>,
    task_details: Option<ClassInstance<'_, TaskDetails>>,
) -> napi::Result<Either<Upfront<UpfrontHashes>, PromiseRaw<'env, DaemonAnswer>>> {
    let task_hasher = global_task_hasher()?;
    let (project_graph, nx_json) = task_hasher.workspace()?;
    let tasks = requested(task_graph, options.task_ids.as_deref())?;
    let mut tasks_to_plan = tasks_to_plan(
        &tasks,
        task_graph,
        project_graph,
        nx_json,
        &options.custom_hasher_task_ids,
        deferral_configurations.as_deref(),
    );
    // Taken, not copied: nothing below reads the env off the options
    let process_env = ProcessEnv(Arc::new(mem::take(&mut options.env)));
    let builder = TaskEnvBuilder::new(PathBuf::from(&options.workspace_root), process_env);
    let envs = EnvsOfTasksToPlan::build(&tasks_to_plan, project_graph, &builder);
    tasks_to_plan.retain(|task| envs.of(&task.id).is_some());
    match &task_hasher {
        GlobalTaskHasher::InProcess {
            hasher,
            ultracache_configurations,
        } => {
            let hashing = InProcess {
                hasher,
                configurations: ultracache_configurations.as_deref(),
                options,
                details: task_details.as_deref(),
            };
            Ok(Either::A(hashing.hash(
                &tasks_to_plan,
                task_graph,
                &envs,
            )?))
        }
        GlobalTaskHasher::ThroughDaemon { request, .. } => {
            let hashing = ThroughDaemon {
                client: global_daemon_client()?,
                request,
                options,
                details: task_details.as_deref().map(TaskDetails::share),
            };
            Ok(Either::B(hashing.hash(env, &tasks_to_plan, envs)?))
        }
    }
}

/// The tasks to hash, in the order JS lists them
fn requested<'g>(
    task_graph: &'g TaskGraph,
    task_ids: Option<&[String]>,
) -> anyhow::Result<Vec<&'g Task>> {
    let Some(task_ids) = task_ids else {
        return Ok(task_graph.tasks.values().collect());
    };
    let find = |id: &String| {
        let task = task_graph.tasks.get(id);
        task.ok_or_else(|| anyhow::anyhow!("Task with id '{id}' not found"))
    };
    task_ids.iter().map(find).collect()
}
