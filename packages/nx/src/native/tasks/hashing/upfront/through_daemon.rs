//! The driver when the daemon holds the hasher: this process picks the tasks
//! and reads their envs, and one `HASH_TASKS_UPFRONT` request hashes them

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;

use napi::bindgen_prelude::{ClassInstance, Either, External, Object, PromiseRaw, ToNapiValue};
use napi::{Env, sys};
use serde::Deserialize;

use super::candidates::candidates;
use super::envs::CandidateEnvs;
use super::handoff::{Upfront, UpfrontHashing};
use super::requested;
use crate::native::daemon::messages::{DaemonRequest, UltracacheConfigurationVersion};
use crate::native::daemon::napi::{NativeDaemonClient, Payload, Reply};
use crate::native::ipc::framing::{self, deserialize, max_message_size};
use crate::native::ipc::value::DaemonValue;
use crate::native::tasks::details::{HashedTask, TaskDetails};
use crate::native::tasks::hashing::hash_planner::HashPlanner;
use crate::native::tasks::task_env::{ProcessEnv, TaskEnvBuilder};
use crate::native::tasks::task_io::has_task_input_subscribers;
use crate::native::tasks::types::{Task, TaskGraph, TaskTarget};
use crate::native::ultracache::UltracacheConfigurations;

/// What only JS knows of the tasks the daemon hashes
#[napi(object, object_to_js = false)]
pub struct DaemonUpfrontHashingOptions {
    /// The tasks to hash when not the whole graph: an agent runs a few of them
    pub task_ids: Option<Vec<String>>,
    /// Tasks whose executor has a custom hasher, which hash at run time
    pub custom_hasher_task_ids: Vec<String>,
    /// `process.env`
    pub env: HashMap<String, String>,
    /// `process.cwd()`
    pub cwd: String,
    pub workspace_root: String,
    #[napi(ts_type = "any")]
    pub runner_options: DaemonValue,
    /// `pruneTaskGraph(taskGraph)`, which the request sends whole
    #[napi(ts_type = "import('../config/task-graph').TaskGraph")]
    pub task_graph: DaemonValue,
    pub ultracache_configurations_version: Option<UltracacheConfigurationVersion>,
    /// Nothing reads `task.hashDetails`: no Nx Cloud runner, no `postTasksExecution`
    pub skip_hash_details: bool,
}

/// Has the daemon hash the tasks that need no other task's outputs, and
/// records their details. A task left out of `hashes` hashes at run time.
#[napi(
    ts_return_type = "Promise<{ hashes: Record<string, UpfrontHash>; handle: ExternalObject<UpfrontHashing> }>"
)]
pub fn hash_tasks_upfront_through_daemon<'env>(
    env: &'env Env,
    client: &NativeDaemonClient,
    planner: &HashPlanner,
    #[napi(ts_arg_type = "ExternalObject<TaskGraph>")] task_graph: &External<TaskGraph>,
    options: DaemonUpfrontHashingOptions,
    // The run's, which decide the tasks that wait for their producers
    deferral_configurations: Option<ClassInstance<'_, UltracacheConfigurations>>,
    task_details: Option<ClassInstance<'_, TaskDetails>>,
) -> napi::Result<PromiseRaw<'env, Reply<Upfront<Either<Payload, HashValues>>>>> {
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
    let skip_hash_details = options.skip_hash_details;
    let request = HashingRequest {
        runner_options: options.runner_options,
        task_graph: options.task_graph,
        cwd: options.cwd,
        collect_inputs,
        ultracache_configurations_version: options.ultracache_configurations_version,
    }
    .of(&candidates, &envs)?;
    let hashable = candidates.iter().map(|&task| task.into()).collect();
    let envs = envs.by_task();
    let client = client.client();
    let details = task_details.as_deref().map(TaskDetails::share);
    // Read on the JS thread: Node may write the environment while another reads it
    let max_message_size = max_message_size();
    env.spawn_future(async move {
        let response = match client.request_raw(request, None).await {
            Ok(response) => response,
            Err(e) => return Ok(Reply::of(Err(e))),
        };
        let hashes = match hash_values(&response, max_message_size) {
            Ok(hashes) => hashes,
            Err(e) => return Ok(Reply::of(Err(e.into()))),
        };
        if let Some(details) = details {
            let rows = details_rows(&hashes, hashable);
            tokio::task::spawn_blocking(move || details.record_task_details(rows))
                .await
                .map_err(|e| napi::Error::from_reason(e.to_string()))??;
        }
        // The answer's inputs are for a subscriber, which gets the answer whole
        let for_js = if skip_hash_details && !collect_inputs {
            Either::B(HashValues(hashes.clone()))
        } else {
            Either::A(Payload::from(response))
        };
        Ok(Reply::of(Ok(Upfront {
            hashes: for_js,
            handle: UpfrontHashing {
                envs,
                hashes,
                skip_hash_details,
            },
        })))
    })
}

/// `Record<string, Hash>` of the daemon's answer, with each hash's `value` alone
pub struct HashValues(HashMap<String, String>);

impl ToNapiValue for HashValues {
    unsafe fn to_napi_value(env: sys::napi_env, val: Self) -> napi::Result<sys::napi_value> {
        let napi_env = Env::from(env);
        let mut hashes = Object::new(&napi_env)?;
        for (task_id, value) in val.0 {
            let mut hash = Object::new(&napi_env)?;
            hash.set("value", value)?;
            hashes.set(task_id, hash)?;
        }
        unsafe { Object::to_napi_value(env, hashes) }
    }
}

/// What `HASH_TASKS_UPFRONT` sends besides the tasks and their envs
struct HashingRequest {
    runner_options: DaemonValue,
    task_graph: DaemonValue,
    cwd: String,
    collect_inputs: bool,
    ultracache_configurations_version: Option<UltracacheConfigurationVersion>,
}

impl HashingRequest {
    /// `hashTasksPayload` for the candidates
    fn of(self, candidates: &[&Task], envs: &CandidateEnvs) -> anyhow::Result<DaemonRequest> {
        let all = self.task_graph.get("tasks");
        let task = |task: &&Task| {
            all.and_then(|tasks| tasks.get(&task.id))
                .cloned()
                .ok_or_else(|| anyhow::anyhow!("The task graph has no task {}", task.id))
        };
        Ok(DaemonRequest::HashTasksUpfront {
            runner_options: self.runner_options,
            task_envs: envs.shared(),
            tasks: DaemonValue::Array(candidates.iter().map(task).collect::<anyhow::Result<_>>()?),
            task_graph: self.task_graph,
            cwd: self.cwd,
            collect_inputs: Some(self.collect_inputs),
            ultracache_configurations_version: self.ultracache_configurations_version,
        })
    }
}

/// A candidate, held past the borrow of its task graph
struct Candidate {
    id: String,
    target: TaskTarget,
}

impl From<&Task> for Candidate {
    fn from(task: &Task) -> Self {
        Self {
            id: task.id.clone(),
            target: task.target.clone(),
        }
    }
}

/// All this process reads of a task's `Hash` in the daemon's answer
#[derive(Deserialize)]
struct Hashed {
    value: String,
}

/// The hash of each task in the daemon's answer
fn hash_values(
    response: &[u8],
    max_message_size: Option<u64>,
) -> framing::Result<HashMap<String, String>> {
    let hashed: HashMap<String, Hashed> = deserialize(response, max_message_size)?;
    Ok((hashed.into_iter())
        .map(|(id, hash)| (id, hash.value))
        .collect())
}

/// The rows `TaskDetails.recordTaskDetails` keeps for the tasks the daemon hashed
fn details_rows(hashes: &HashMap<String, String>, candidates: Vec<Candidate>) -> Vec<HashedTask> {
    let rows = candidates
        .into_iter()
        .filter_map(|Candidate { id, target }| {
            Some(HashedTask {
                hash: hashes.get(&id)?.clone(),
                project: target.project,
                target: target.target,
                configuration: target.configuration,
            })
        });
    rows.collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::ipc::message_pack;
    use crate::native::test_utils::{graph_of_roots, task_graph};
    use serde_json::{Value, json};

    fn request(collect_inputs: bool) -> HashingRequest {
        let task = |id: &str| json!({ "id": id, "overrides": { "watch": true } });
        let graph = json!({
            "tasks": { "app:build": task("app:build"), "app:test": task("app:test") },
            "dependencies": {},
        });
        HashingRequest {
            runner_options: serde_json::from_value(json!({ "parallel": 3 })).unwrap(),
            task_graph: serde_json::from_value(graph).unwrap(),
            cwd: "/cwd".into(),
            collect_inputs,
            ultracache_configurations_version: None,
        }
    }

    fn envs(tasks: &[&Task]) -> CandidateEnvs {
        let root = tempfile::tempdir().unwrap();
        let host = HashMap::from([("HOST".to_string(), "1".to_string())]);
        let builder = TaskEnvBuilder::new(root.path().into(), ProcessEnv(Arc::new(host)));
        CandidateEnvs::build(tasks, &graph_of_roots(&[("app", "apps/app")]), &builder).unwrap()
    }

    #[test]
    fn sends_the_candidates_as_the_graph_holds_them_with_their_envs() {
        let graph = task_graph(&[("app:test", &[]), ("app:build", &[])], &[]);
        let tasks: Vec<&Task> = graph.tasks.values().collect();
        let sent = request(true).of(&tasks, &envs(&tasks)).unwrap();

        let sent = serde_json::to_value(&sent).unwrap();
        let ids = |tasks: &Value| -> Vec<Value> {
            let tasks = tasks.as_array().unwrap().iter();
            tasks.map(|task| task["id"].clone()).collect()
        };
        assert_eq!(sent["type"], "HASH_TASKS_UPFRONT");
        assert_eq!(ids(&sent["tasks"]), ["app:test", "app:build"]);
        assert_eq!(sent["tasks"][0]["overrides"], json!({ "watch": true }));
        assert_eq!(sent["taskGraph"]["tasks"]["app:build"]["id"], "app:build");
        assert_eq!(sent["runnerOptions"], json!({ "parallel": 3 }));
        assert_eq!(sent["cwd"], "/cwd");
        assert_eq!(sent["collectInputs"], true);
        assert_eq!(sent["taskEnvs"]["envs"], json!([{ "HOST": "1" }]));
        assert_eq!(
            sent["taskEnvs"]["envIndexByTask"],
            json!({ "app:build": 0, "app:test": 0 })
        );
    }

    #[test]
    fn fails_for_a_candidate_the_sent_graph_does_not_hold() {
        let graph = task_graph(&[("app:lint", &[])], &[]);
        let tasks: Vec<&Task> = graph.tasks.values().collect();
        let error = request(false).of(&tasks, &envs(&tasks)).unwrap_err();
        assert_eq!(error.to_string(), "The task graph has no task app:lint");
    }

    #[test]
    fn records_only_the_candidates_the_daemon_hashed() {
        let mut graph = task_graph(&[("app:build:production", &[]), ("app:test", &[])], &[]);
        graph.tasks[0].target.configuration = Some("production".into());
        let candidates = graph.tasks.values().map(Candidate::from).collect();
        let response = json!({
            "app:build:production": {
                "value": "abc",
                "details": { "command": "c", "nodes": { "a": "b" } },
                "inputs": { "files": ["a.ts"] },
            },
        });
        let response = message_pack::encode(&response).unwrap();

        let hashes = hash_values(&response, None).unwrap();
        let rows = details_rows(&hashes, candidates);

        assert_eq!(hashes["app:build:production"], "abc");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].hash, "abc");
        assert_eq!(rows[0].project, "app");
        assert_eq!(rows[0].target, "build");
        assert_eq!(rows[0].configuration.as_deref(), Some("production"));
    }
}
