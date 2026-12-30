//! The driver when the daemon holds the hasher: this process picks the tasks
//! and reads their envs, and one `HASH_TASKS_UPFRONT` request hashes them

use std::collections::HashMap;

use napi::bindgen_prelude::{Either, Object, PromiseRaw, ToNapiValue};
use napi::{Env, sys};
use serde::Deserialize;

use super::UpfrontHashingOptions;
use super::envs::EnvsOfTasksToPlan;
use super::handoff::{Upfront, UpfrontHashing};
use crate::native::daemon::client::DaemonClient;
use crate::native::daemon::messages::DaemonRequest;
use crate::native::daemon::napi::{Payload, Reply};
use crate::native::ipc::framing::{self, deserialize, max_message_size};
use crate::native::ipc::value::DaemonValue;
use crate::native::tasks::details::{HashedTask, TaskDetails};
use crate::native::tasks::hashing::task_hashing::DaemonHashing;
use crate::native::tasks::task_io::has_task_input_subscribers;
use crate::native::tasks::types::{Task, TaskTarget};

/// `DaemonBasedTaskHasher.hashTasksUpfront` through the native daemon client
pub(super) struct ThroughDaemon<'a> {
    pub client: DaemonClient,
    pub request: &'a DaemonHashing,
    pub options: UpfrontHashingOptions,
    pub details: Option<TaskDetails>,
}

/// What JS gets of the daemon's answer: all of it, or each hash's `value` alone
pub(super) type DaemonAnswer = Reply<Upfront<Either<Payload, HashValues>>>;

impl ThroughDaemon<'_> {
    /// Has the daemon plan and hash the tasks, and records the details of those it hashed
    pub fn hash<'env>(
        self,
        env: &'env Env,
        tasks_to_plan: &[&Task],
        envs: EnvsOfTasksToPlan,
    ) -> napi::Result<PromiseRaw<'env, DaemonAnswer>> {
        let Self {
            client,
            request,
            options,
            details,
        } = self;
        let collect_inputs = has_task_input_subscribers();
        let skip_hash_details = options.skip_hash_details;
        let request = hashing_request(request, options, collect_inputs, tasks_to_plan, &envs)?;
        let sent = tasks_to_plan.iter().map(|&task| task.into()).collect();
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
                let rows = details_rows(&hashes, sent);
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

/// `hashTasksPayload` for the tasks to plan
fn hashing_request(
    hashing: &DaemonHashing,
    options: UpfrontHashingOptions,
    collect_inputs: bool,
    tasks_to_plan: &[&Task],
    envs: &EnvsOfTasksToPlan,
) -> anyhow::Result<DaemonRequest> {
    let task_graph = options.daemon_task_graph.ok_or_else(|| {
        anyhow::anyhow!("Hashing tasks up front through the daemon takes the task graph it is sent")
    })?;
    let all = task_graph.get("tasks");
    let task = |task: &&Task| {
        all.and_then(|tasks| tasks.get(&task.id))
            .cloned()
            .ok_or_else(|| anyhow::anyhow!("The task graph has no task {}", task.id))
    };
    Ok(DaemonRequest::HashTasksUpfront {
        runner_options: hashing.runner_options.clone(),
        task_envs: envs.shared(),
        tasks: DaemonValue::Array(
            tasks_to_plan
                .iter()
                .map(task)
                .collect::<anyhow::Result<_>>()?,
        ),
        task_graph,
        cwd: options.cwd,
        collect_inputs: Some(collect_inputs),
        ultracache_configurations_version: hashing.ultracache_configurations_version.clone(),
    })
}

/// A task to plan, held past the borrow of its task graph
struct TaskToPlan {
    id: String,
    target: TaskTarget,
}

impl From<&Task> for TaskToPlan {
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
fn details_rows(hashes: &HashMap<String, String>, sent: Vec<TaskToPlan>) -> Vec<HashedTask> {
    let rows = sent.into_iter().filter_map(|TaskToPlan { id, target }| {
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

    fn request(
        tasks: &[&Task],
        daemon_task_graph: Option<Value>,
        collect_inputs: bool,
    ) -> anyhow::Result<DaemonRequest> {
        let hashing = DaemonHashing {
            runner_options: serde_json::from_value(json!({ "parallel": 3 })).unwrap(),
            ultracache_configurations_version: None,
        };
        let options = UpfrontHashingOptions {
            daemon_task_graph: daemon_task_graph
                .map(|graph| serde_json::from_value(graph).unwrap()),
            cwd: "/cwd".into(),
            ..Default::default()
        };
        hashing_request(&hashing, options, collect_inputs, tasks, &envs(tasks))
    }

    /// The graph JS sends, which holds `app:build` and `app:test`
    fn sent_graph() -> Option<Value> {
        let task = |id: &str| json!({ "id": id, "overrides": { "watch": true } });
        Some(json!({
            "tasks": { "app:build": task("app:build"), "app:test": task("app:test") },
            "dependencies": {},
        }))
    }

    fn envs(tasks: &[&Task]) -> EnvsOfTasksToPlan {
        let root = tempfile::tempdir().unwrap();
        let host = HashMap::from([("HOST".to_string(), "1".to_string())]);
        let builder = TaskEnvBuilder::new(root.path().into(), ProcessEnv(Arc::new(host)));
        EnvsOfTasksToPlan::build(tasks, &graph_of_roots(&[("app", "apps/app")]), &builder).unwrap()
    }

    #[test]
    fn sends_the_tasks_to_plan_as_the_graph_holds_them_with_their_envs() {
        let graph = task_graph(&[("app:test", &[]), ("app:build", &[])], &[]);
        let tasks: Vec<&Task> = graph.tasks.values().collect();
        let sent = request(&tasks, sent_graph(), true).unwrap();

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
    fn fails_for_a_task_the_sent_graph_does_not_hold() {
        let graph = task_graph(&[("app:lint", &[])], &[]);
        let tasks: Vec<&Task> = graph.tasks.values().collect();
        let error = request(&tasks, sent_graph(), false).unwrap_err();
        assert_eq!(error.to_string(), "The task graph has no task app:lint");
    }

    #[test]
    fn fails_without_the_task_graph_the_daemon_is_sent() {
        let graph = task_graph(&[("app:build", &[])], &[]);
        let tasks: Vec<&Task> = graph.tasks.values().collect();
        let error = request(&tasks, None, false).unwrap_err();
        assert_eq!(
            error.to_string(),
            "Hashing tasks up front through the daemon takes the task graph it is sent"
        );
    }

    #[test]
    fn records_only_the_tasks_the_daemon_hashed() {
        let mut graph = task_graph(&[("app:build:production", &[]), ("app:test", &[])], &[]);
        graph.tasks[0].target.configuration = Some("production".into());
        let sent = graph.tasks.values().map(TaskToPlan::from).collect();
        let response = json!({
            "app:build:production": {
                "value": "abc",
                "details": { "command": "c", "nodes": { "a": "b" } },
                "inputs": { "files": ["a.ts"] },
            },
        });
        let response = message_pack::encode(&response).unwrap();

        let hashes = hash_values(&response, None).unwrap();
        let rows = details_rows(&hashes, sent);

        assert_eq!(hashes["app:build:production"], "abc");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].hash, "abc");
        assert_eq!(rows[0].project, "app");
        assert_eq!(rows[0].target, "build");
        assert_eq!(rows[0].configuration.as_deref(), Some("production"));
    }
}
