use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, LazyLock};

use napi::bindgen_prelude::{Buffer, External, Function};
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
use crate::native::tasks::hashing::hash_planner::HashPlanner;
use crate::native::tasks::hashing::task_hasher::{
    HashDetails, HashInputs, HasherOptions, TaskHasher,
};
use crate::native::tasks::types::TaskGraph;
use crate::native::types::NxJson;
use crate::native::ultracache::UltracacheConfigurations;
use crate::native::utils::daemon_enablement::daemon_decided;
use crate::native::workspace::workspace_files::{GlobalWorkspaceFiles, global_workspace_files};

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

/// `BuiltNativeTaskHasherImpl.hashTasks` with the hasher and planner JS hashes with, sharing their caches
pub struct NativeHasher {
    pub hasher: TaskHasher,
    /// `nativeTaskGraph(fullTaskGraph)`
    pub graph: TaskGraph,
    pub cwd: String,
    /// The run's, which the planner plans from as `BuiltNativeTaskHasherImpl.plan` does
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
pub struct DaemonHashing {
    pub runner_options: DaemonValue,
    pub ultracache_configurations_version: Option<UltracacheConfigurationVersion>,
}

/// The task hasher of this process's run: the one `build_global_task_hasher` built last
#[derive(Clone)]
pub(crate) enum GlobalTaskHasher {
    /// What `InProcessTaskHasher` hashes with too, and the configurations its planner plans from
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

/// What JS knows of the run that the global task hasher is built from
#[napi(object, object_to_js = false)]
pub struct GlobalTaskHasherOptions {
    pub workspace_root: String,
    pub nx_json: NxJson,
    #[napi(ts_type = "any")]
    pub runner_options: DaemonValue,
    pub selectively_hash_ts_config: bool,
}

/// The root tsconfig. `contents` is hashed, so it is JS's serialization, without its `paths`.
#[napi(object, object_to_js = false)]
pub struct RootTsConfig {
    pub contents: Buffer,
    pub paths: HashMap<String, Vec<String>>,
    pub path: Option<String>,
}

/// Builds the global task hasher, for Rust that hashes without being handed one. Returns the
/// in-process hasher for JS to hash with too, or nothing where the daemon hashes.
#[napi]
pub fn build_global_task_hasher(
    options: GlobalTaskHasherOptions,
    #[napi(ts_arg_type = "ExternalObject<HashingProjectGraph>")] project_graph: &External<
        Arc<HashingProjectGraph>,
    >,
    read_root_ts_config: Function<(), RootTsConfig>,
    ultracache_configurations: Option<&UltracacheConfigurations>,
    planner: Option<&HashPlanner>,
) -> napi::Result<Option<TaskHasher>> {
    let project_graph = Arc::clone(project_graph);
    build(
        daemon_decided(),
        options,
        Box::new(move || Ok(project_graph)),
        || read_root_ts_config.call(()),
        ultracache_configurations,
        planner,
    )
}

/// `build_global_task_hasher` over the native client's graph. Where the daemon hashes it is
/// read when first needed, so a graph still building off the JS thread is not waited on here.
#[napi]
pub fn build_global_task_hasher_over_daemon_graph(
    options: GlobalTaskHasherOptions,
    graph: &External<DaemonProjectGraph>,
    executor_projects: HashMap<String, String>,
    read_root_ts_config: Function<(), RootTsConfig>,
    ultracache_configurations: Option<&UltracacheConfigurations>,
    planner: Option<&HashPlanner>,
) -> napi::Result<Option<TaskHasher>> {
    build(
        daemon_decided(),
        options,
        Box::new(graph.hashing_graph_builder(executor_projects)),
        || read_root_ts_config.call(()),
        ultracache_configurations,
        planner,
    )
}

fn build(
    daemon_enabled: Option<bool>,
    options: GlobalTaskHasherOptions,
    build_graph: BuildGraph,
    read_root_ts_config: impl FnOnce() -> napi::Result<RootTsConfig>,
    ultracache_configurations: Option<&UltracacheConfigurations>,
    planner: Option<&HashPlanner>,
) -> napi::Result<Option<TaskHasher>> {
    let daemon_enabled = daemon_enabled.ok_or_else(|| {
        napi::Error::from_reason(
            "The daemon decision is not made, so the global task hasher cannot be built",
        )
    })?;
    let global = if daemon_enabled {
        through_daemon(options, build_graph, ultracache_configurations)
    } else {
        let files = global_workspace_files();
        GlobalTaskHasher::InProcess {
            hasher: in_process_hasher(options, build_graph, read_root_ts_config, planner, files)?,
            ultracache_configurations: ultracache_configurations
                .map(|configurations| Arc::new(configurations.reopened())),
        }
    };
    let in_process = match &global {
        GlobalTaskHasher::InProcess { hasher, .. } => Some(hasher.clone()),
        GlobalTaskHasher::ThroughDaemon { .. } => None,
    };
    *GLOBAL_TASK_HASHER.lock() = Some(global);
    Ok(in_process)
}

fn through_daemon(
    options: GlobalTaskHasherOptions,
    build_graph: BuildGraph,
    ultracache_configurations: Option<&UltracacheConfigurations>,
) -> GlobalTaskHasher {
    GlobalTaskHasher::ThroughDaemon {
        request: DaemonHashing {
            runner_options: options.runner_options,
            ultracache_configurations_version: ultracache_configurations.map(|configurations| {
                UltracacheConfigurationVersion {
                    commit: configurations.commit(),
                    fetched_at: configurations.resolution_ref().fetched_at as f64,
                }
            }),
        },
        nx_json: Arc::new(options.nx_json),
        project_graph: Arc::new(LazyLock::new(build_graph)),
    }
}

/// `NativeTaskHasherImpl`'s hasher, over the files Rust grouped itself
fn in_process_hasher(
    options: GlobalTaskHasherOptions,
    build_graph: BuildGraph,
    read_root_ts_config: impl FnOnce() -> napi::Result<RootTsConfig>,
    planner: Option<&HashPlanner>,
    files: Option<GlobalWorkspaceFiles>,
) -> napi::Result<TaskHasher> {
    let files = files.ok_or_else(|| {
        napi::Error::from_reason("Task hashing requires workspace file references.")
    })?;
    let planner = match planner {
        Some(planner) => planner.clone(),
        None => {
            let project_graph = build_graph().map_err(napi::Error::from_reason)?;
            HashPlanner::new(options.nx_json, &External::new(project_graph))
        }
    };
    let ts_config = read_root_ts_config()?;
    Ok(TaskHasher::new(
        options.workspace_root,
        &External::new(Arc::clone(planner.project_graph())),
        &External::new(files.project_files),
        &External::new(files.all_workspace_files),
        ts_config.contents,
        ts_config.paths,
        ts_config.path,
        Some(HasherOptions {
            selectively_hash_ts_config: options.selectively_hash_ts_config,
        }),
        &External::new(files.ignored_index),
        &planner,
    ))
}

/// The task hasher built last
pub(crate) fn global_task_hasher() -> napi::Result<GlobalTaskHasher> {
    let built = GLOBAL_TASK_HASHER.lock().clone();
    built.ok_or_else(|| {
        napi::Error::from_reason("This process has not built its global task hasher")
    })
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
    use crate::native::test_utils::{
        UltracacheImport, graph_of_roots, ultracache_configurations_imported,
    };
    use crate::native::types::{NxJson, SharedStr, SharedStrMap};
    use crate::native::workspace::ignored_index::IgnoredIndexReader;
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

    fn options() -> GlobalTaskHasherOptions {
        GlobalTaskHasherOptions {
            workspace_root: "/root".into(),
            nx_json: nx_json(),
            runner_options: DaemonValue::default(),
            selectively_hash_ts_config: false,
        }
    }

    fn projects(task_hasher: &GlobalTaskHasher) -> Vec<String> {
        let (project_graph, _) = task_hasher.workspace().ok().expect("no graph was built");
        project_graph.nodes.keys().cloned().collect()
    }

    // The only test that sets the global task hasher: a second one would race this over it
    #[test]
    fn rust_reads_the_task_hasher_built_last_and_builds_its_graph_when_first_read() {
        let set = |build_graph: BuildGraph| {
            *GLOBAL_TASK_HASHER.lock() = Some(through_daemon(options(), build_graph, None));
        };
        set(Box::new(|| Ok(graph_of("earlier"))));
        static BUILT: AtomicUsize = AtomicUsize::new(0);
        set(Box::new(|| {
            BUILT.fetch_add(1, Ordering::SeqCst);
            Ok(graph_of("last"))
        }));

        let global = global_task_hasher().unwrap();
        assert_eq!(BUILT.load(Ordering::SeqCst), 0);
        assert_eq!(projects(&global), ["last"]);
        assert_eq!(projects(&global_task_hasher().unwrap()), ["last"]);
        assert_eq!(BUILT.load(Ordering::SeqCst), 1);

        set(Box::new(|| {
            Err("The daemon sent no projectGraph".to_string())
        }));
        let error = global_task_hasher().unwrap().workspace().err().unwrap();
        assert_eq!(error.reason, "The daemon sent no projectGraph");
    }

    fn files() -> GlobalWorkspaceFiles {
        GlobalWorkspaceFiles {
            project_files: Default::default(),
            all_workspace_files: Default::default(),
            ignored_index: Arc::new(IgnoredIndexReader::unwatched()),
        }
    }

    fn root_ts_config() -> napi::Result<RootTsConfig> {
        Ok(RootTsConfig {
            contents: b"{}".to_vec().into(),
            paths: HashMap::new(),
            path: None,
        })
    }

    #[test]
    fn builds_the_in_process_hasher_over_the_run_graph_and_a_planner_of_its_own() {
        let build_graph: BuildGraph = Box::new(|| Ok(graph_of("run")));

        let hasher = in_process_hasher(options(), build_graph, root_ts_config, None, Some(files()))
            .ok()
            .unwrap();

        assert!(Arc::ptr_eq(
            hasher.project_graph(),
            hasher.planner().project_graph()
        ));
        let global = GlobalTaskHasher::InProcess {
            hasher,
            ultracache_configurations: None,
        };
        assert_eq!(projects(&global), ["run"]);
    }

    #[test]
    fn builds_the_in_process_hasher_over_the_graph_of_a_planner_js_shares() {
        let shared = HashPlanner::new(nx_json(), &External::new(graph_of("planned")));
        let build_graph: BuildGraph = Box::new(|| panic!("The run's graph was built"));

        let hasher = in_process_hasher(
            options(),
            build_graph,
            root_ts_config,
            Some(&shared),
            Some(files()),
        )
        .ok()
        .unwrap();

        assert!(Arc::ptr_eq(
            hasher.planner().project_graph(),
            shared.project_graph()
        ));
        assert!(Arc::ptr_eq(hasher.project_graph(), shared.project_graph()));
    }

    #[test]
    fn fails_in_process_without_workspace_files_before_it_reads_anything() {
        let build_graph: BuildGraph = Box::new(|| panic!("The run's graph was built"));
        let read_root_ts_config = || panic!("The root tsconfig was read");

        let error = in_process_hasher(options(), build_graph, read_root_ts_config, None, None)
            .err()
            .unwrap();

        assert_eq!(
            error.reason,
            "Task hashing requires workspace file references."
        );
    }

    #[test]
    fn builds_no_task_hasher_before_the_daemon_decision_is_made() {
        let build_graph: BuildGraph = Box::new(|| panic!("The run's graph was built"));
        let read_root_ts_config = || panic!("The root tsconfig was read");

        let error = build(
            None,
            options(),
            build_graph,
            read_root_ts_config,
            None,
            None,
        )
        .err()
        .unwrap();

        assert_eq!(
            error.reason,
            "The daemon decision is not made, so the global task hasher cannot be built"
        );
    }

    #[test]
    fn the_daemons_hasher_sends_the_version_of_the_configurations_the_run_hashes_from() {
        let (_dir, configurations) =
            ultracache_configurations_imported(&[], UltracacheImport::Json(None));
        let version = |configurations: Option<&UltracacheConfigurations>| {
            let build_graph: BuildGraph = Box::new(|| Ok(graph_of("run")));
            match through_daemon(options(), build_graph, configurations) {
                GlobalTaskHasher::ThroughDaemon { request, .. } => {
                    request.ultracache_configurations_version
                }
                GlobalTaskHasher::InProcess { .. } => panic!("The hasher is not the daemon's"),
            }
        };

        assert_eq!(version(None), None);
        assert_eq!(
            version(Some(&configurations)),
            Some(UltracacheConfigurationVersion {
                commit: "c".repeat(40),
                fetched_at: configurations.resolution().fetched_at as f64,
            })
        );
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
