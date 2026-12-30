//! `hashTasksThatDoNotDependOnOutputsOfOtherTasks`: hashes, before anything
//! runs, the tasks whose hash reads no other task's outputs

mod candidates;
mod envs;
mod handoff;
mod in_process;
mod results;
mod through_daemon;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use napi::Env;
use napi::bindgen_prelude::{ClassInstance, Either, External, PromiseRaw};

use crate::native::daemon::napi::process_daemon_client;
use crate::native::ipc::value::DaemonValue;
use crate::native::tasks::details::TaskDetails;
use crate::native::tasks::hashing::hash_planner::HashPlanner;
use crate::native::tasks::hashing::task_hashing::{ProcessHashing, process_hashing};
use crate::native::tasks::task_env::{ProcessEnv, TaskEnvBuilder};
use crate::native::tasks::task_io::has_task_input_subscribers;
use crate::native::tasks::types::{Task, TaskGraph};
use crate::native::ultracache::UltracacheConfigurations;
use candidates::candidates;
use envs::CandidateEnvs;
use handoff::Upfront;
pub use handoff::UpfrontHashing;
use in_process::InProcess;
use results::UpfrontHashes;
use through_daemon::{DaemonAnswer, HashingRequest, ThroughDaemon};

/// What only JS knows of the tasks to hash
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
#[allow(clippy::too_many_arguments)]
pub fn hash_tasks_upfront<'env>(
    env: &'env Env,
    // For the daemon's hasher, which keeps none. The in-process hasher's is kept with it.
    planner: Option<&HashPlanner>,
    #[napi(ts_arg_type = "ExternalObject<TaskGraph>")] task_graph: &External<TaskGraph>,
    options: UpfrontHashingOptions,
    // The run's, which decide the tasks that wait for their producers
    deferral_configurations: Option<ClassInstance<'_, UltracacheConfigurations>>,
    task_details: Option<ClassInstance<'_, TaskDetails>>,
) -> napi::Result<Either<Upfront<UpfrontHashes>, PromiseRaw<'env, DaemonAnswer>>> {
    let hashing = process_hashing()?;
    let planner = match (&hashing, planner) {
        (ProcessHashing::InProcess { planner, .. }, _) => planner,
        (ProcessHashing::ThroughDaemon(_), Some(planner)) => planner,
        (ProcessHashing::ThroughDaemon(_), None) => {
            return Err(napi::Error::from_reason(
                "Hashing tasks up front through the daemon takes a planner",
            ));
        }
    };
    let tasks = requested(task_graph, options.task_ids.as_deref())?;
    let candidates = candidates(
        &tasks,
        task_graph,
        planner,
        &options.custom_hasher_task_ids,
        deferral_configurations.as_deref(),
    );
    let builder = TaskEnvBuilder::new(
        PathBuf::from(options.workspace_root),
        ProcessEnv(Arc::new(options.env)),
    );
    let envs = CandidateEnvs::build(&candidates, planner.project_graph(), &builder)?;
    let collect_inputs = has_task_input_subscribers();
    match &hashing {
        ProcessHashing::InProcess {
            hasher,
            ultracache_configurations,
            ..
        } => {
            let hashing = InProcess {
                hasher,
                planner,
                configurations: ultracache_configurations.as_deref(),
                custom_hasher_task_ids: options
                    .plan_custom_hasher_task_ids
                    .as_deref()
                    .unwrap_or(&[]),
                cwd: options.cwd,
                collect_inputs,
                skip_hash_details: options.skip_hash_details,
                details: task_details.as_deref(),
            };
            let upfront = hashing.hash(&candidates, task_graph, &envs, &options.overrides)?;
            Ok(Either::A(upfront))
        }
        ProcessHashing::ThroughDaemon(daemon) => {
            let task_graph = options.daemon_task_graph.ok_or_else(|| {
                napi::Error::from_reason(
                    "Hashing tasks up front through the daemon takes the task graph it is sent",
                )
            })?;
            let hashing = ThroughDaemon {
                client: process_daemon_client()?,
                request: HashingRequest {
                    runner_options: daemon.runner_options.clone(),
                    task_graph,
                    cwd: options.cwd,
                    collect_inputs,
                    ultracache_configurations_version: daemon
                        .ultracache_configurations_version
                        .clone(),
                },
                skip_hash_details: options.skip_hash_details,
                details: task_details.as_deref().map(TaskDetails::share),
            };
            Ok(Either::B(hashing.hash(env, &candidates, envs)?))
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
