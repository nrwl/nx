//! The driver when the daemon holds the hasher: this process picks the tasks
//! and reads their envs, and one `HASH_TASKS_UPFRONT` request hashes them

use std::collections::HashMap;

use napi::bindgen_prelude::{Either, Object, PromiseRaw, ToNapiValue};
use napi::{Env, sys};
use serde::Deserialize;

use super::envs::CandidateEnvs;
use super::handoff::{Upfront, UpfrontHashing};
use crate::native::daemon::client::DaemonClient;
use crate::native::daemon::messages::{DaemonRequest, UltracacheConfigurationVersion};
use crate::native::daemon::napi::{Payload, Reply};
use crate::native::ipc::framing::{self, deserialize, max_message_size};
use crate::native::ipc::value::DaemonValue;
use crate::native::tasks::details::{HashedTask, TaskDetails};
use crate::native::tasks::types::{Task, TaskTarget};

/// `DaemonBasedTaskHasher.hashTasksUpfront` through the native daemon client
pub(super) struct ThroughDaemon {
    pub client: DaemonClient,
    pub request: HashingRequest,
    pub skip_hash_details: bool,
    pub details: Option<TaskDetails>,
}

/// What JS gets of the daemon's answer: all of it, or each hash's `value` alone
pub(super) type DaemonAnswer = Reply<Upfront<Either<Payload, HashValues>>>;

impl ThroughDaemon {
    /// Has the daemon hash the candidates, and records the details of those it hashed
    pub fn hash<'env>(
        self,
        env: &'env Env,
        candidates: &[&Task],
        envs: CandidateEnvs,
    ) -> napi::Result<PromiseRaw<'env, DaemonAnswer>> {
        let Self {
            client,
            request,
            skip_hash_details,
            details,
        } = self;
        let collect_inputs = request.collect_inputs;
        let request = request.of(candidates, &envs)?;
        let hashable = candidates.iter().map(|&task| task.into()).collect();
        let envs = envs.by_task();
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
pub(super) struct HashingRequest {
    pub runner_options: DaemonValue,
    /// `pruneTaskGraph(taskGraph)`, which the request sends whole
    pub task_graph: DaemonValue,
    pub cwd: String,
    pub collect_inputs: bool,
    pub ultracache_configurations_version: Option<UltracacheConfigurationVersion>,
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
    use crate::native::tasks::task_env::{ProcessEnv, TaskEnvBuilder};
    use crate::native::test_utils::{graph_of_roots, task_graph};
    use serde_json::{Value, json};
    use std::sync::Arc;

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
