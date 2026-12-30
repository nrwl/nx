use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, LazyLock};

use napi::bindgen_prelude::External;
use parking_lot::Mutex;
use serde_json::Value;

use crate::native::daemon::client::DaemonClient;
use crate::native::daemon::messages::{
    DaemonRequest, SharedTaskEnvs, UltracacheConfigurationVersion,
};
use crate::native::daemon::napi::DaemonProjectGraph;
use crate::native::ipc::value::DaemonValue;
use crate::native::project_graph::hashing::HashingProjectGraph;
pub use crate::native::tasks::details::HashedTask as DetailsRow;
use crate::native::tasks::details::TaskDetails;
use crate::native::tasks::hashing::task_hasher::{HashDetails, HashInputs, TaskHasher};
use crate::native::tasks::types::TaskGraph;
use crate::native::types::NxJson;
use crate::native::ultracache::UltracacheConfigurations;

/// A task's hash as `TaskHasherImpl` returns it: before its command is folded
/// in, unless `command` is set
pub struct PartialHash {
    pub value: String,
    pub details: Value,
    /// Only when asked for
    pub inputs: Option<HashInputs>,
    /// Set when `value` already folds in this `hashTaskCommand`, as the daemon's does
    pub command: Option<String>,
}

/// Each task's hash, or the error it failed to hash with
pub type SettledHashes = HashMap<String, Result<PartialHash, String>>;

/// Hashes tasks that have no custom hasher, off the JS thread
pub trait TaskHashing: Send + Sync {
    /// Fails only when the whole batch fails
    fn hash(
        &self,
        task_ids: Vec<String>,
        envs: HashMap<String, HashMap<String, String>>,
        collect_inputs: bool,
    ) -> anyhow::Result<SettledHashes>;

    /// `TaskDetails.recordTaskDetails`, as JS's hasher records them
    fn record_details(&self, tasks: Vec<DetailsRow>) -> anyhow::Result<()>;
}

/// `NativeTaskHasherImpl.hashTasks` with JS's hasher and planner, sharing their caches
pub struct NativeHasher {
    pub hasher: TaskHasher,
    /// `nativeTaskGraph(fullTaskGraph)`
    pub graph: TaskGraph,
    pub cwd: String,
    /// The run's, which the planner plans from as `NativeTaskHasherImpl.plan` does
    pub ultracache_configurations: Option<UltracacheConfigurations>,
    /// `ultracacheEligibilityOptions`' `customHasherTaskIds`
    pub custom_hasher_task_ids: Vec<String>,
    /// `getTaskDetails()`'s, on the shared db
    pub details: TaskDetails,
}

impl TaskHashing for NativeHasher {
    fn hash(
        &self,
        task_ids: Vec<String>,
        envs: HashMap<String, HashMap<String, String>>,
        collect_inputs: bool,
    ) -> anyhow::Result<SettledHashes> {
        let ids = task_ids.iter().map(String::as_str).collect();
        let plans = self.hasher.planner().get_plans_settled(
            ids,
            &self.graph,
            self.ultracache_configurations.as_ref(),
            &self.custom_hasher_task_ids,
        );
        let settled =
            self.hasher
                .hash_planned(&plans, envs, self.cwd.clone(), Some(collect_inputs))?;
        let hashed = settled.hashes.0.iter().map(|entry| {
            let hash = partial_hash(entry.value(), collect_inputs);
            (entry.key().clone(), Ok(hash))
        });
        let failed = settled
            .failed
            .into_iter()
            .map(|(id, e)| (id, Err(format!("{e:#}"))));
        Ok(hashed.chain(failed).collect())
    }

    fn record_details(&self, tasks: Vec<DetailsRow>) -> anyhow::Result<()> {
        self.details.record_task_details(tasks)
    }
}

/// What every daemon hashing request sends, as `DaemonBasedTaskHasher` would
#[derive(Clone)]
#[napi(object, object_to_js = false)]
pub struct DaemonHashing {
    #[napi(ts_type = "any")]
    pub runner_options: DaemonValue,
    pub ultracache_configurations_version: Option<UltracacheConfigurationVersion>,
}

/// The task hasher of this process's run: the one `createTaskHasher` made last.
/// Its variant is the daemon decision, which `createTaskHasher` takes from `daemonClient.enabled()`.
#[derive(Clone)]
pub(crate) enum GlobalTaskHasher {
    /// `InProcessTaskHasher`'s hasher, and the configurations its planner plans from
    InProcess {
        hasher: TaskHasher,
        ultracache_configurations: Option<Arc<UltracacheConfigurations>>,
    },
    /// What `DaemonBasedTaskHasher`'s requests send, with the run's nx.json and project graph.
    /// The daemon plans. This process picks the tasks to send it and builds their envs.
    ThroughDaemon {
        request: DaemonHashing,
        nx_json: Arc<NxJson>,
        project_graph: Arc<LazyLock<BuiltGraph, BuildGraph>>,
    },
}

type BuiltGraph = Result<Arc<HashingProjectGraph>, String>;
/// Runs when the graph is first read: it may still be building off the JS thread
type BuildGraph = Box<dyn FnOnce() -> BuiltGraph + Send>;

impl GlobalTaskHasher {
    /// The run's project graph and nx.json
    pub(crate) fn workspace(&self) -> napi::Result<(&HashingProjectGraph, &NxJson)> {
        match self {
            Self::InProcess { hasher, .. } => {
                let planner = hasher.planner();
                Ok((planner.project_graph(), planner.nx_json()))
            }
            Self::ThroughDaemon {
                nx_json,
                project_graph,
                ..
            } => {
                let built: &BuiltGraph = project_graph;
                let project_graph = built.as_ref().map_err(napi::Error::from_reason)?;
                Ok((project_graph, nx_json))
            }
        }
    }
}

static GLOBAL_TASK_HASHER: Mutex<Option<GlobalTaskHasher>> = Mutex::new(None);

/// Makes `InProcessTaskHasher`'s hasher the global one, for Rust that hashes without being handed it
#[napi]
pub fn set_global_in_process_task_hasher(
    hasher: &TaskHasher,
    ultracache_configurations: Option<&UltracacheConfigurations>,
) {
    *GLOBAL_TASK_HASHER.lock() = Some(GlobalTaskHasher::InProcess {
        hasher: hasher.clone(),
        ultracache_configurations: ultracache_configurations
            .map(|configurations| Arc::new(configurations.reopened())),
    });
}

/// Makes `DaemonBasedTaskHasher` the global one, for Rust that asks the daemon without being handed it
#[napi]
pub fn set_global_daemon_task_hasher(
    hashing: DaemonHashing,
    nx_json: NxJson,
    #[napi(ts_arg_type = "ExternalObject<HashingProjectGraph>")] project_graph: &External<
        Arc<HashingProjectGraph>,
    >,
) {
    let project_graph = Arc::clone(project_graph);
    set_through_daemon(hashing, nx_json, Box::new(move || Ok(project_graph)));
}

/// `set_global_daemon_task_hasher` over the native client's graph. It is read when first
/// needed, so a graph still building off the JS thread is not waited on here.
#[napi]
pub fn set_global_daemon_task_hasher_over_daemon_graph(
    hashing: DaemonHashing,
    nx_json: NxJson,
    graph: &External<DaemonProjectGraph>,
    executor_projects: HashMap<String, String>,
) {
    let build_graph = graph.hashing_graph_builder(executor_projects);
    set_through_daemon(hashing, nx_json, Box::new(build_graph));
}

fn set_through_daemon(request: DaemonHashing, nx_json: NxJson, build_graph: BuildGraph) {
    *GLOBAL_TASK_HASHER.lock() = Some(GlobalTaskHasher::ThroughDaemon {
        request,
        nx_json: Arc::new(nx_json),
        project_graph: Arc::new(LazyLock::new(build_graph)),
    });
}

/// The task hasher JS set last
pub(crate) fn global_task_hasher() -> napi::Result<GlobalTaskHasher> {
    let set = GLOBAL_TASK_HASHER.lock().clone();
    set.ok_or_else(|| napi::Error::from_reason("This process has not set its global task hasher"))
}

/// `DaemonBasedTaskHasher.hashTasks` through the native daemon client
pub struct DaemonHasher {
    pub client: DaemonClient,
    pub runner_options: DaemonValue,
    /// `pruneTaskGraph(fullTaskGraph)`, which every request sends
    pub task_graph: DaemonValue,
    pub cwd: String,
    pub ultracache_configurations_version: Option<UltracacheConfigurationVersion>,
    /// `getTaskDetails()`'s, on the shared db
    pub details: TaskDetails,
}

/// `Hash`, as the daemon answers `HASH_TASKS`
#[derive(serde::Deserialize)]
struct DaemonHash {
    value: String,
    details: DaemonHashDetails,
    #[serde(default)]
    inputs: Option<DaemonHashInputs>,
}

/// One task's answer to `HASH_TASKS_SETTLED`
#[derive(serde::Deserialize)]
#[serde(untagged)]
enum DaemonSettledHash {
    Failed { error: String },
    Hashed(DaemonHash),
}

#[derive(serde::Deserialize)]
struct DaemonHashDetails {
    command: String,
    nodes: Value,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct DaemonHashInputs {
    files: Vec<String>,
    runtime: Vec<String>,
    environment: Vec<String>,
    dep_outputs: Vec<String>,
    external: Vec<String>,
}

impl TaskHashing for DaemonHasher {
    fn hash(
        &self,
        task_ids: Vec<String>,
        envs: HashMap<String, HashMap<String, String>>,
        collect_inputs: bool,
    ) -> anyhow::Result<SettledHashes> {
        let all = self.task_graph.get("tasks");
        let tasks = task_ids
            .iter()
            .map(|id| {
                all.and_then(|tasks| tasks.get(id))
                    .cloned()
                    .ok_or_else(|| anyhow::anyhow!("The task graph has no task {id}"))
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        let request = DaemonRequest::HashTasksSettled {
            runner_options: self.runner_options.clone(),
            task_envs: share_task_envs(envs),
            tasks: DaemonValue::Array(tasks),
            task_graph: self.task_graph.clone(),
            cwd: self.cwd.clone(),
            collect_inputs: Some(collect_inputs),
            ultracache_configurations_version: self.ultracache_configurations_version.clone(),
        };
        // The client's socket belongs to napi's runtime
        let client = self.client.clone();
        let (tx, rx) = tokio::sync::oneshot::channel();
        napi::bindgen_prelude::spawn(async move {
            let _ = tx.send(
                client
                    .request::<Vec<DaemonSettledHash>>(request, None)
                    .await,
            );
        });
        let hashes = rx
            .blocking_recv()
            .map_err(|_| anyhow::anyhow!("The daemon's hashing was dropped"))??;
        anyhow::ensure!(
            hashes.len() == task_ids.len(),
            "The daemon hashed {} tasks of {}",
            hashes.len(),
            task_ids.len()
        );
        Ok(task_ids
            .into_iter()
            .zip(hashes)
            .map(|(id, hash)| {
                let hash = match hash {
                    DaemonSettledHash::Failed { error } => return (id, Err(error)),
                    DaemonSettledHash::Hashed(hash) => hash,
                };
                let inputs = hash.inputs.map(|i| HashInputs {
                    files: i.files,
                    runtime: i.runtime,
                    environment: i.environment,
                    dep_outputs: i.dep_outputs,
                    external: i.external,
                });
                let partial = PartialHash {
                    value: hash.value,
                    details: hash.details.nodes,
                    inputs,
                    command: Some(hash.details.command),
                };
                (id, Ok(partial))
            })
            .collect())
    }

    fn record_details(&self, tasks: Vec<DetailsRow>) -> anyhow::Result<()> {
        self.details.record_task_details(tasks)
    }
}

/// `shareTaskEnvs`: each distinct env is sent once
fn share_task_envs(envs: HashMap<String, HashMap<String, String>>) -> SharedTaskEnvs {
    let mut shared = SharedTaskEnvs::default();
    let mut index_of: HashMap<BTreeMap<String, String>, u32> = HashMap::new();
    for (task, env) in envs {
        let sorted: BTreeMap<_, _> = env.clone().into_iter().collect();
        let index = *index_of.entry(sorted).or_insert_with(|| {
            shared.envs.push(env);
            shared.envs.len() as u32 - 1
        });
        shared.env_index_by_task.insert(task, index);
    }
    shared
}

/// What `hashTasks` hands back for one task, as JSON
fn partial_hash(hash: &HashDetails, collect_inputs: bool) -> PartialHash {
    let details = hash
        .details
        .iter()
        .map(|(k, v)| (k.to_string(), Value::String(v.to_string())))
        .collect::<serde_json::Map<_, _>>();
    let inputs = collect_inputs.then(|| hash.inputs.clone());
    PartialHash {
        value: hash.value.clone(),
        details: details.into(),
        inputs,
        command: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::test_utils::graph_of_roots;
    use crate::native::types::{NxJson, SharedStr, SharedStrMap};
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    fn graph_of(project_name: &str) -> Arc<HashingProjectGraph> {
        Arc::new(graph_of_roots(&[(project_name, "libs/lib")]))
    }

    fn nx_json() -> NxJson {
        NxJson {
            named_inputs: None,
            max_cache_size: None,
        }
    }

    // The only test that sets the global task hasher: a second one would race this over it
    #[test]
    fn rust_reads_the_task_hasher_js_set_last_and_builds_its_graph_when_first_read() {
        let version = |commit: &str| {
            Some(UltracacheConfigurationVersion {
                commit: commit.into(),
                fetched_at: 1.0,
            })
        };
        let hashing_of = |commit| DaemonHashing {
            runner_options: DaemonValue::default(),
            ultracache_configurations_version: version(commit),
        };
        let projects = |task_hasher: &GlobalTaskHasher| {
            let (project_graph, _) = task_hasher.workspace().ok().expect("no graph was built");
            project_graph.nodes.keys().cloned().collect::<Vec<_>>()
        };
        let earlier = External::new(graph_of("earlier"));
        set_global_daemon_task_hasher(hashing_of("earlier"), nx_json(), &earlier);
        static BUILT: AtomicUsize = AtomicUsize::new(0);
        let build_graph = || {
            BUILT.fetch_add(1, Ordering::SeqCst);
            Ok(graph_of("last"))
        };
        set_through_daemon(hashing_of("last"), nx_json(), Box::new(build_graph));

        let global = global_task_hasher().unwrap();
        assert_eq!(BUILT.load(Ordering::SeqCst), 0);
        assert_eq!(projects(&global), ["last"]);
        assert_eq!(projects(&global_task_hasher().unwrap()), ["last"]);
        assert_eq!(BUILT.load(Ordering::SeqCst), 1);
        let GlobalTaskHasher::ThroughDaemon { request, .. } = global else {
            panic!("The global task hasher is not the daemon's");
        };
        assert_eq!(request.ultracache_configurations_version, version("last"));

        let no_graph = || Err("The daemon sent no projectGraph".to_string());
        set_through_daemon(hashing_of("no graph"), nx_json(), Box::new(no_graph));
        let error = global_task_hasher().unwrap().workspace().err().unwrap();
        assert_eq!(error.reason, "The daemon sent no projectGraph");
    }

    fn details() -> HashDetails {
        HashDetails {
            value: "partial".into(),
            details: SharedStrMap::from(HashMap::from([(
                SharedStr::from("AllExternalDependencies".to_string()),
                SharedStr::from("e".to_string()),
            )])),
            inputs: HashInputs {
                files: vec!["a.ts".into()],
                runtime: vec![],
                environment: vec!["A".into()],
                dep_outputs: vec!["dist/b/x.js".into()],
                external: vec![],
            },
        }
    }

    #[test]
    fn a_partial_hash_holds_the_details_and_the_inputs_as_js_reads_them() {
        let hash = partial_hash(&details(), true);
        assert_eq!(hash.value, "partial");
        assert_eq!(hash.details, json!({ "AllExternalDependencies": "e" }));
        assert_eq!(
            serde_json::to_value(hash.inputs).unwrap(),
            json!({
                "files": ["a.ts"],
                "runtime": [],
                "environment": ["A"],
                "depOutputs": ["dist/b/x.js"],
                "external": [],
            })
        );
    }

    #[test]
    fn each_distinct_env_is_shared_once() {
        let env = |v: &str| HashMap::from([("A".to_string(), v.to_string())]);
        let shared = share_task_envs(HashMap::from([
            ("a".to_string(), env("1")),
            ("b".to_string(), env("2")),
            ("c".to_string(), env("1")),
        ]));
        assert_eq!(shared.envs.len(), 2);
        let index = |t: &str| shared.env_index_by_task[t] as usize;
        assert_eq!(index("a"), index("c"));
        assert_eq!(shared.envs[index("a")], env("1"));
        assert_eq!(shared.envs[index("b")], env("2"));
    }

    #[test]
    fn inputs_are_left_out_unless_asked_for() {
        assert!(partial_hash(&details(), false).inputs.is_none());
    }
}
