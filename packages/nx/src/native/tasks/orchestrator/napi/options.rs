//! What JS passes the orchestrator, and the graph Rust builds from it

use super::*;

#[napi(object)]
pub struct TaskStatic {
    pub has_batch_implementation: bool,
    pub prefer_batch: bool,
    pub batch_info_error: Option<String>,
    pub overrides_hash: String,
    /// `hashTaskCommand`, for a task without a custom hasher
    pub command_hash: Option<String>,
    /// `JSON.stringify(task.overrides)`, unless it threw
    pub overrides: Option<String>,
    /// The executor's schema in `executorSchemas`, unless its lookup threw
    pub schema: Option<u32>,
}

/// A batch `nextBatch` hands JS, its edges keyed by task in batch order
#[napi(object)]
pub struct ScheduledBatch {
    pub id: String,
    pub executor_name: String,
    pub dependencies: IndexMap<String, Vec<crate::native::tasks::types::TaskGraphEdge>>,
    pub continuous_dependencies: IndexMap<String, Vec<crate::native::tasks::types::TaskGraphEdge>>,
    pub roots: Vec<String>,
}

/// The run's options, of which only these are read
#[napi(object)]
pub struct RunOptions {
    /// `--parallel` and `--maxParallel` as given, which `getThreadPoolSize` reads
    #[napi(ts_type = "number | boolean | string")]
    pub parallel: Option<Either3<f64, bool, String>>,
    #[napi(ts_type = "number | string")]
    pub max_parallel: Option<Either<f64, String>>,
    pub skip_nx_cache: Option<bool>,
    pub capture_stderr: Option<bool>,
    pub batch: Option<bool>,
    pub verbose: Option<bool>,
}

/// What every daemon hashing request sends, as `DaemonBasedTaskHasher` would
#[napi(object, object_to_js = false)]
pub struct DaemonHashing {
    #[napi(ts_type = "any")]
    pub runner_options: DaemonValue,
    /// `pruneTaskGraph(fullTaskGraph)`
    #[napi(ts_type = "TaskGraph")]
    pub task_graph: DaemonValue,
    pub ultracache_configurations_version: Option<UltracacheConfigurationVersion>,
}

#[napi(object, object_to_js = false)]
pub struct OrchestratorOptions {
    pub options: RunOptions,
    /// The resolved output style
    pub output_style: String,
    /// The output style as given
    pub specified_output_style: Option<String>,
    pub workspace_root: String,
    /// `workspaceDataDirectory`, the checkout's own
    pub workspace_data_directory: String,
    /// `LOCAL_DB_NAME`, the checkout's own database in it
    pub local_db_name: String,
    /// `sharedWorkspaceDataDirectory(workspaceRoot)`, where task history and the cache index live
    pub shared_workspace_data_directory: String,
    /// `cacheDir`
    pub cache_directory: String,
    pub nx_json: crate::native::types::NxJson,
    pub life_cycles: LifeCyclesOptions,
    /// `process.execPath`
    pub exec_path: String,
    /// `forkedNodeArgv(cli)`, which forked executors run
    pub fork_argv: Vec<String>,
    /// `forkedNodeArgv(workerPath)`, which batch workers run
    pub batch_worker_argv: Vec<String>,
    /// `fork.js`, which forks them on Windows
    pub fork_relay: String,
    pub bail: bool,
    /// `picocolors`' `isColorSupported`
    pub color_supported: bool,
    /// `output.cliName`, where a wrapper such as Lerna changed it
    pub cli_name: Option<String>,
    /// What `output.formatCommand` puts before and after its argument, where a
    /// wrapper changed it
    pub command_format: Option<Vec<String>>,
    /// Before `expandInitiatingTasksThroughNoop`
    pub initiating_task_ids: Vec<String>,
    /// `initiatingProject`
    pub initiating_project: Option<String>,
    pub hashing_deferred_task_ids: Vec<String>,
    /// `ultracacheEligibilityOptions`' `customHasherTaskIds`, with `ultracache_configurations`
    pub custom_hasher_task_ids: Option<Vec<String>>,
    /// The run's own tasks, where `graph` is the full task graph of an agent
    pub run_tasks: Option<Vec<Task>>,
    /// Each run task's hash, if hashed before the run. Left out with the
    /// up-front hashing's handle, which holds them.
    pub hashes: Option<Vec<Option<String>>>,
    /// With the handle: the run tasks whose hash is no longer the one it holds
    pub changed_hashes: Option<Vec<ChangedHash>>,
    /// What JS reads of each producer outside the run that a task here waits on
    pub producer_statics: HashMap<String, TaskStatic>,
    /// The executor schemas tasks name by index
    pub executor_schemas: Vec<String>,
    /// Where the run shows a TUI, which the orchestrator makes and drives
    pub tui: Option<super::super::tui::TuiOptions>,
}

/// Who waits on whose readiness, from the full graph's continuous edges
pub(super) struct Readiness<'a> {
    pub(super) project_graph: &'a HashingProjectGraph,
    pub(super) ready_producers: HashMap<String, Vec<String>>,
    /// On an agent the waiter may run in another process
    pub(super) waited_producers: HashSet<String>,
    /// `getReadyDependencies`
    pub(super) probed_producers: HashMap<String, Vec<String>>,
    /// Producers a task here waits on whose check may report a URL
    pub(super) ready_url_producers: HashSet<String>,
}

impl<'a> Readiness<'a> {
    pub(super) fn of(
        graph: &IndexedTaskGraph,
        full: &TaskGraph,
        project_graph: &'a HashingProjectGraph,
    ) -> Self {
        let full_tasks = full.tasks.values().map(|t| {
            (
                t,
                full.continuous_dependencies
                    .get(&t.id)
                    .map_or(&[][..], Vec::as_slice),
            )
        });
        let full_task = |id: &str| full.tasks.get(id);
        let mut this = Self {
            project_graph,
            ready_producers: HashMap::new(),
            waited_producers: HashSet::new(),
            probed_producers: HashMap::new(),
            ready_url_producers: HashSet::new(),
        };
        for (task, edges) in full_tasks {
            // `getReadyProducerIds`
            let producers: Vec<String> = edges
                .iter()
                .filter(|e| e.wait_for.as_deref() == Some("ready"))
                .map(|e| e.id.clone())
                .collect();
            this.waited_producers.extend(producers.iter().cloned());
            let probed: Vec<String> = producers
                .iter()
                .filter(|p| full_task(p).is_some_and(|p| this.ready_when(p).is_some()))
                .cloned()
                .collect();
            if !probed.is_empty() {
                this.probed_producers.insert(task.id.clone(), probed);
            }
            if !producers.is_empty() && graph.idx(&task.id).is_some() {
                for p in &producers {
                    if full_task(p).is_some_and(|p| {
                        ready_when::may_report_ready_url(this.ready_when(p).as_ref())
                    }) {
                        this.ready_url_producers.insert(p.clone());
                    }
                }
                this.ready_producers.insert(task.id.clone(), producers);
            }
        }
        this
    }

    pub(super) fn ready_when(&self, task: &Task) -> Option<ReadyWhenConfig> {
        ready_when_of(self.project_graph, task)
    }
}

/// `getReadyWhenConfig`
fn ready_when_of(project_graph: &HashingProjectGraph, task: &Task) -> Option<ReadyWhenConfig> {
    if !task.is_continuous() {
        return None;
    }
    let config = project_graph.target_of(task).ok()??.ready_when.as_ref()?;
    (!config.is_null())
        .then(|| ReadyWhen::parse_for(config, &task.target.project, &task.target.target))
}

/// Whether a task has a readyWhen, and what `getReadyWhenInputs` reads
pub(super) fn inputs_of(
    project_graph: &HashingProjectGraph,
    schemas: &[Option<Arc<JsValue>>],
    task: &Task,
    json: impl FnOnce() -> Option<String>,
) -> (bool, Option<Arc<ReadyWhenInputs>>) {
    let config = ready_when_of(project_graph, task);
    let has_config = config.is_some();
    let inputs = config
        .and_then(|config| ReadyWhenInputs::parse(&json()?, schemas, config))
        .map(Arc::new);
    (has_config, inputs)
}

/// `pipeOutputCapture`'s read: a log probe reads the captured output
pub(super) fn logs_ready(project_graph: &HashingProjectGraph, task: &Task) -> bool {
    let target = project_graph.target_of(task).ok().flatten();
    let ready_when = target.and_then(|t| t.ready_when.as_ref()?.as_object());
    task.is_continuous() && ready_when.is_some_and(|r| r.contains_key("logMatches"))
}

/// `--batch` and `NX_BATCH_MODE`, as the schedule decides
pub(super) fn may_batch(batch: Option<bool>, mode: Option<&str>, prefer_batch: bool) -> bool {
    batch != Some(false)
        && mode != Some("false")
        && (prefer_batch || batch == Some(true) || mode == Some("true"))
}

/// Whether a task's output streams as it comes, for the run's output style
pub(super) struct Streams<'a> {
    pub(super) static_style: bool,
    pub(super) prints_task_output: bool,
    pub(super) tui_enabled: bool,
    /// `NX_STREAM_OUTPUT`
    pub(super) env: Option<String>,
    pub(super) initiating_project: Option<&'a str>,
}

impl Streams<'_> {
    /// `summary` prints log paths, so only a server streams under it
    pub(super) fn of(&self, task: &Task, watch: bool) -> bool {
        if self.static_style || !(task.is_continuous() || self.prints_task_output) {
            return false;
        }
        // `shouldStreamOutput`
        if self.tui_enabled {
            return false;
        }
        match self.env.as_deref() {
            Some("true") => return true,
            Some("false") => return false,
            _ => {}
        }
        // `longRunningTask`
        let target = task.target.target.as_str();
        task.is_continuous()
            || watch
            || target.ends_with(":watch")
            || target.ends_with("-watch")
            || matches!(target, "serve" | "dev" | "start")
            || Some(task.target.project.as_str()) == self.initiating_project
    }
}

/// A run task whose `hash` JS changed after the up-front hashing
#[napi(object)]
pub struct ChangedHash {
    pub task_id: String,
    /// Absent where JS cleared it
    pub hash: Option<String>,
}

/// `task.hash` of each run task, in order: as JS lists them, else as the
/// up-front hashing left them but for the ones JS changed since
pub(super) fn run_hashes(
    full: &TaskGraph,
    run_tasks: Option<&[Task]>,
    listed: Option<Vec<Option<String>>>,
    upfront: Option<&UpfrontHashing>,
    changed: Vec<ChangedHash>,
) -> Vec<Option<String>> {
    if let Some(listed) = listed {
        return listed;
    }
    let mut changed: HashMap<String, Option<String>> =
        (changed.into_iter().map(|c| (c.task_id, c.hash))).collect();
    let mut hash = |id: &String| match changed.remove(id) {
        Some(hash) => hash,
        None => upfront.and_then(|upfront| upfront.hashes.get(id).cloned()),
    };
    match run_tasks {
        Some(tasks) => tasks.iter().map(|task| hash(&task.id)).collect(),
        None => full.tasks.keys().map(hash).collect(),
    }
}

/// The run's own tasks, in order, with edges and roots as
/// `pruneToSelectedTasks(full, ids)` leaves them; one `full` lacks has no edges
pub(super) fn run_graph(
    full: &TaskGraph,
    run_tasks: Option<Vec<Task>>,
    hashes: Vec<Option<String>>,
) -> anyhow::Result<TaskGraph> {
    let mut graph = match run_tasks {
        None => full.clone(),
        Some(tasks) => {
            let keep: HashSet<String> = tasks.iter().map(|t| t.id.clone()).collect();
            let kept = |edges: Option<&Vec<TaskGraphEdge>>| -> Vec<TaskGraphEdge> {
                edges
                    .into_iter()
                    .flatten()
                    .filter(|e| keep.contains(&e.id))
                    .cloned()
                    .collect()
            };
            let mut graph = TaskGraph {
                roots: vec![],
                tasks: Default::default(),
                dependencies: HashMap::new(),
                continuous_dependencies: HashMap::new(),
            };
            for task in tasks {
                let id = task.id.clone();
                graph
                    .dependencies
                    .insert(id.clone(), kept(full.dependencies.get(&id)));
                graph
                    .continuous_dependencies
                    .insert(id.clone(), kept(full.continuous_dependencies.get(&id)));
                graph.tasks.insert(id, task);
            }
            let roots = full
                .tasks
                .keys()
                .filter(|id| keep.contains(*id))
                .chain(
                    graph
                        .tasks
                        .keys()
                        .filter(|id| !full.tasks.contains_key(*id)),
                )
                .filter(|id| {
                    graph.dependencies[id.as_str()].is_empty()
                        && graph.continuous_dependencies[id.as_str()].is_empty()
                })
                .cloned()
                .collect();
            graph.roots = roots;
            graph
        }
    };
    if hashes.len() != graph.tasks.len() {
        anyhow::bail!("Task hashes are not aligned with the task graph");
    }
    for (task, hash) in graph.tasks.values_mut().zip(hashes) {
        task.hash = hash;
    }
    Ok(graph)
}
