use crate::native::metrics::collector::process_metrics;
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::{Arc, Mutex};

use futures::FutureExt;
use futures::future::LocalBoxFuture;
use indexmap::IndexMap;
use napi::bindgen_prelude::*;
use napi::threadsafe_function::ThreadsafeFunction;
use serde_json::Value;
use tokio::sync::{mpsc, oneshot};

use crate::native::cache::cache::NxCache;
use crate::native::cache::http_remote_cache::HttpRemoteCache;
use crate::native::daemon::error::DaemonClientError;
use crate::native::daemon::messages::UltracacheConfigurationVersion;
use crate::native::daemon::napi::{NativeDaemonClient, rejection as daemon_rejection};
use crate::native::db::connection::NxDbConnection;
use crate::native::ipc::value::DaemonValue;
use crate::native::project_graph::types::ProjectGraph;
use crate::native::tasks::details::TaskDetails;
use crate::native::tasks::hashing::hash_planner::HashPlanner;
use crate::native::tasks::hashing::task_hasher::TaskHasher;
use crate::native::tasks::task_invocation_tracker::TaskInvocationTracker;
use crate::native::tasks::task_io::{
    self, TaskInputInfo, TaskOutputsUpdate, TaskPidUpdate, ThreadedSubscribers,
    threaded_subscribers,
};
use crate::native::tasks::types::{Task, TaskGraph, TaskGraphEdge};
use crate::native::ultracache::UltracacheConfigurations;
use crate::native::utils::socket_path::forked_process_socket_path;
use std::sync::atomic::{AtomicUsize, Ordering};

use super::host::{Host, OrchestratorTaskResult, StatusUpdate};
use super::launcher::JsHandle;
use super::launcher::readiness::ready_when::{self, ReadyWhen, ReadyWhenConfig};
use super::life_cycle::{HostLifeCycle, LifeCycle};
use super::output::dynamic::{DynamicOutput, DynamicOutputOptions, DynamicTask};
use super::output::static_output::{TerminalOutput, TerminalOutputOptions, TerminalTask};
use super::output::tui_summary::{SummaryStatuses, TuiSummary, TuiSummaryOptions};
use super::output::{self, Entry};
use super::task_reads::{self, TaskReads};
use super::{
    BatchGraph, LivePids, Orchestrator, OrchestratorConfig, OutputsDaemon, ProcessEnv,
    ReadyWhenInputs, RemoteCache, RemoteCacheSource, RunningTasks, kill_live_pids,
};
use crate::native::tasks::graph::{IndexedTaskGraph, PerTask};
use crate::native::tasks::hashing::task_hashing::{DaemonHasher, NativeHasher, TaskHashing};
use crate::native::tasks::life_cycles::{
    CommandEnd, LifeCycleSet, LifeCyclesOptions, PerformanceEnv, PerformanceSummary,
};
use crate::native::tasks::running_tasks_service::RunningTasksService;
use crate::native::tasks::task_history::NxTaskHistory;
use crate::native::terminal;
use crate::native::tui::lifecycle::{AppLifeCycle, PerformanceSummaryPayload};
use nx_child_process::node_fork;
use nx_js_value::JsValue;

#[napi(object)]
pub struct HostCall {
    pub kind: String,
    pub payload: Value,
}

/// Called `(call)`, not Node-style (`CalleeHandled = false`), and weak: a
/// pending call into the orchestrator keeps the event loop alive, not the host.
type HostFn = ThreadsafeFunction<HostCall, Promise<Value>, HostCall, Status, false, true>;

/// What a JS handle to a continuous task hears: a chunk of output, or its exit
#[napi(object)]
pub struct ContinuousEvent {
    pub output: Option<String>,
    pub is_command_header: Option<bool>,
    pub exit: Option<ContinuousExit>,
}

#[napi(object)]
pub struct ContinuousExit {
    pub code: i32,
    pub terminal_output: String,
}

type ContinuousEventFn =
    ThreadsafeFunction<ContinuousEvent, (), ContinuousEvent, Status, false, true>;

struct TsfnJsHandle(ContinuousEventFn);

impl JsHandle for TsfnJsHandle {
    fn output(&self, output: &str, is_command_header: bool) -> LocalBoxFuture<'_, ()> {
        let event = ContinuousEvent {
            output: Some(output.to_string()),
            is_command_header: Some(is_command_header),
            exit: None,
        };
        async move {
            let _ = self.0.call_async(event).await;
        }
        .boxed_local()
    }

    fn exit(&self, code: i32, terminal_output: &str) -> LocalBoxFuture<'_, ()> {
        let event = ContinuousEvent {
            output: None,
            is_command_header: None,
            exit: Some(ContinuousExit {
                code,
                terminal_output: terminal_output.to_string(),
            }),
        };
        async move {
            let _ = self.0.call_async(event).await;
        }
        .boxed_local()
    }
}

struct TsfnHost {
    call: HostFn,
    colors: bool,
    /// The TUI owns the screen, and swallows what JS would have written
    tui: bool,
    task_io: ThreadedSubscribers,
    summary: Option<SummaryStatuses>,
}

impl Host for TsfnHost {
    fn call(
        &self,
        kind: &'static str,
        payload: Value,
    ) -> LocalBoxFuture<'_, anyhow::Result<Value>> {
        async move {
            let start = crate::native::profiler::start();
            let promise = self
                .call
                .call_async(HostCall {
                    kind: kind.to_string(),
                    payload,
                })
                .await
                .map_err(|e| anyhow::anyhow!("{}", e.reason))?;
            let result = promise.await.map_err(|e| anyhow::anyhow!("{}", e.reason));
            if start.is_some() {
                crate::native::profiler::record(&format!("orchestrator:host:{kind}"), start);
            }
            result
        }
        .boxed_local()
    }

    fn terminal(&self, entry: Entry<'_>) {
        if !self.tui {
            terminal::send(output::render(entry, self.colors));
        }
    }

    fn task_process_started(
        &self,
        update: TaskPidUpdate,
    ) -> LocalBoxFuture<'_, anyhow::Result<()>> {
        self.task_io.pid(update).boxed_local()
    }

    fn task_inputs(&self, info: TaskInputInfo) -> LocalBoxFuture<'_, anyhow::Result<()>> {
        self.task_io.inputs(info).boxed_local()
    }

    fn task_outputs(&self, update: TaskOutputsUpdate) -> LocalBoxFuture<'_, anyhow::Result<()>> {
        self.task_io.outputs(update).boxed_local()
    }

    fn summary_statuses<'a>(
        &'a self,
        statuses: &'a [StatusUpdate],
    ) -> LocalBoxFuture<'a, anyhow::Result<()>> {
        if let Some(summary) = &self.summary {
            for update in statuses {
                if let Some(status) = update.shown() {
                    summary.set(&update.task_id, status);
                }
            }
        }
        futures::future::ready(Ok(())).boxed_local()
    }
}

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

#[napi(object)]
pub struct OrchestratorOptions {
    pub options: RunOptions,
    /// The resolved output style
    pub output_style: String,
    /// The output style as given
    pub specified_output_style: Option<String>,
    pub workspace_root: String,
    /// `workspaceDataDirectory`, the checkout's own
    pub workspace_data_directory: String,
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
    /// Each run task's hash, if hashed before the run
    pub hashes: Vec<Option<String>>,
    /// What JS reads of each producer outside the run that a task here waits on
    pub producer_statics: HashMap<String, TaskStatic>,
    /// The executor schemas tasks name by index
    pub executor_schemas: Vec<String>,
    /// Where the run shows a TUI, which the orchestrator makes and drives
    pub tui: Option<super::tui::TuiOptions>,
}

/// Who waits on whose readiness, from the full graph's continuous edges
struct Readiness<'a> {
    project_graph: &'a ProjectGraph,
    ready_producers: HashMap<String, Vec<String>>,
    /// On an agent the waiter may run in another process
    waited_producers: HashSet<String>,
    /// `getReadyDependencies`
    probed_producers: HashMap<String, Vec<String>>,
    /// Producers a task here waits on whose check may report a URL
    ready_url_producers: HashSet<String>,
}

impl<'a> Readiness<'a> {
    fn of(graph: &IndexedTaskGraph, full: &TaskGraph, project_graph: &'a ProjectGraph) -> Self {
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

    fn ready_when(&self, task: &Task) -> Option<ReadyWhenConfig> {
        ready_when_of(self.project_graph, task)
    }
}

/// `getReadyWhenConfig`
fn ready_when_of(project_graph: &ProjectGraph, task: &Task) -> Option<ReadyWhenConfig> {
    if !task.is_continuous() {
        return None;
    }
    let config = project_graph.target_of(task).ok()??.ready_when.as_ref()?;
    (!config.is_null())
        .then(|| ReadyWhen::parse_for(config, &task.target.project, &task.target.target))
}

/// Whether a task has a readyWhen, and what `getReadyWhenInputs` reads
fn inputs_of(
    project_graph: &ProjectGraph,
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
fn logs_ready(project_graph: &ProjectGraph, task: &Task) -> bool {
    let target = project_graph.target_of(task).ok().flatten();
    let ready_when = target.and_then(|t| t.ready_when.as_ref()?.as_object());
    task.is_continuous() && ready_when.is_some_and(|r| r.contains_key("logMatches"))
}

/// `--batch` and `NX_BATCH_MODE`, as the schedule decides
fn may_batch(batch: Option<bool>, mode: Option<&str>, prefer_batch: bool) -> bool {
    batch != Some(false)
        && mode != Some("false")
        && (prefer_batch || batch == Some(true) || mode == Some("true"))
}

/// Whether a task's output streams as it comes, for the run's output style
struct Streams<'a> {
    static_style: bool,
    prints_task_output: bool,
    tui_enabled: bool,
    /// `NX_STREAM_OUTPUT`
    env: Option<String>,
    initiating_project: Option<&'a str>,
}

impl Streams<'_> {
    /// `summary` prints log paths, so only a server streams under it
    fn of(&self, task: &Task, watch: bool) -> bool {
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

/// The run's own tasks, in order, with edges and roots as
/// `pruneToSelectedTasks(full, ids)` leaves them; one `full` lacks has no edges
fn run_graph(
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

/// The connection `getDbConnection` gives JS
fn db_connection(directory: PathBuf) -> Result<Arc<Mutex<NxDbConnection>>> {
    crate::native::db::shared_db_connection(directory, None)
        .map_err(|e| Error::from_reason(e.to_string()))
}

/// `getInvocationAncestorPids`
fn invocation_ancestor_pids() -> Vec<u32> {
    std::env::var("NX_INVOCATION_ANCESTOR_PIDS")
        .unwrap_or_default()
        .split(',')
        .filter_map(|pid| pid.trim().parse().ok())
        .filter(|&pid| pid > 0)
        .collect()
}

/// What JS knows of a run that its renderer needs
#[napi(object)]
#[cfg_attr(test, derive(serde::Deserialize), serde(rename_all = "camelCase"))]
pub struct OutputSettings {
    /// `runOne`, `runMany`, `summary` or `invokeRunner` for static output,
    /// `dynamic`, or `tui` for the summary the TUI prints at exit
    pub kind: String,
    pub tasks: Vec<TerminalTask>,
    pub project_names: Vec<String>,
    pub initiating_project: Option<String>,
    /// `formatFlags` of each override
    pub override_lines: Vec<String>,
    /// `printsFullTaskOutput(args)`
    pub prints_full_output: bool,
    pub run_one: bool,
    /// Run-one's target
    pub target: Option<String>,
    /// `formatTargetsAndProjects`' text, for dynamic output, and for run-one
    /// and run-many static output with tasks
    pub targets: Option<String>,
    /// `cacheDir`, where static output finds task logs
    pub cache_dir: String,
    /// `overrides.verbose === true`
    pub verbose: bool,
    /// `args.parallel`, when an integer
    pub parallel: Option<u32>,
    /// `!isNxCloudUsed(readNxJson())`: the `nx view-logs` hint may show
    pub view_logs: bool,
    /// A leaf of the task graph is continuous, so the run ends cancelled
    pub continuous_leaf: bool,
    pub colors: bool,
    pub columns: Option<u32>,
}

/// The renderer a run's output style needs
#[napi(ts_return_type = "TerminalOutput | DynamicOutput | TuiSummary")]
pub fn create_output(
    settings: OutputSettings,
) -> napi::Result<Either3<TerminalOutput, DynamicOutput, TuiSummary>> {
    colored::control::set_override(settings.colors);
    build_output(settings, log_grouping_enabled())
}

/// `createOutput`, with `isLogGroupingEnabled()`
pub(super) fn build_output(
    settings: OutputSettings,
    grouping: bool,
) -> napi::Result<Either3<TerminalOutput, DynamicOutput, TuiSummary>> {
    Ok(match settings.kind.as_str() {
        "dynamic" => Either3::B(DynamicOutput::new(DynamicOutputOptions {
            run_one: settings.run_one,
            tasks: settings
                .tasks
                .into_iter()
                .map(|t| DynamicTask {
                    id: t.id,
                    project: t.project,
                })
                .collect(),
            initiating_project: settings.initiating_project,
            target_name: settings.target.unwrap_or_default(),
            targets: settings.targets.unwrap_or_default(),
            project_count: settings.project_names.len() as u32,
            override_lines: settings.override_lines,
            verbose: settings.verbose,
            parallel: settings.parallel,
            view_logs: settings.view_logs,
            grouping,
            colors: settings.colors,
            columns: settings.columns,
        })),
        "tui" => Either3::C(TuiSummary::new(TuiSummaryOptions {
            task_count: settings.tasks.len() as u32,
            run_one: settings.run_one,
            initiating_project: settings.initiating_project,
            target: settings.target,
            continuous_leaf: settings.continuous_leaf,
            override_lines: settings.override_lines,
            view_logs: settings.view_logs,
            grouping,
            colors: settings.colors,
        })),
        _ => Either3::A(TerminalOutput::new(TerminalOutputOptions {
            style: settings.kind,
            tasks: settings.tasks,
            project_names: settings.project_names,
            initiating_project: settings.initiating_project,
            override_lines: settings.override_lines,
            prints_full_output: settings.prints_full_output,
            targets: settings.targets,
            cache_dir: settings.cache_dir,
            grouping,
            colors: settings.colors,
        })?),
    })
}

/// `isLogGroupingEnabled()`
fn log_grouping_enabled() -> bool {
    std::env::var("NX_SKIP_LOG_GROUPING").as_deref() != Ok("true")
        && std::env::var_os("GITHUB_ACTIONS").is_some_and(|v| !v.is_empty())
}

#[napi(object)]
pub struct StartOutcome {
    pub started: bool,
    /// Another Nx process runs it
    pub shared: bool,
    pub terminal_output: String,
}

#[napi(object)]
pub struct TaskStatusEntry {
    pub task_id: String,
    #[napi(ts_type = "string")]
    pub status: String,
}

/// What `run()` resolves to
#[napi(object)]
pub struct RunOutcome {
    pub statuses: Vec<TaskStatusEntry>,
    /// Milliseconds since the loops started and since they finished, on a
    /// monotonic clock, for JS's `task-execution` measure
    pub execution: Option<ExecutionTimes>,
    /// What the Rust life cycles' `endCommand` left for JS
    pub command_end: Option<CommandEnd>,
}

#[napi(object)]
pub struct ExecutionTimes {
    pub since_start: f64,
    pub since_end: f64,
}

pub(super) type Job = Box<dyn FnOnce(Rc<Orchestrator>) -> LocalBoxFuture<'static, ()> + Send>;

/// The orchestrator thread's work: each job, then, once `dispose()` drops the
/// sender, the shared tasks it still watches and the children it still reads
pub(super) async fn serve_jobs(
    orchestrator: Rc<Orchestrator>,
    mut jobs: mpsc::UnboundedReceiver<Job>,
) {
    while let Some(job) = jobs.recv().await {
        tokio::task::spawn_local(job(Rc::clone(&orchestrator)));
    }
    orchestrator.shared_tasks_ended().await;
    orchestrator.launcher.readers_ended().await;
}

#[napi]
pub struct TaskOrchestrator {
    jobs: Option<mpsc::UnboundedSender<Job>>,
    /// For the JS thread's own reads and releases of the checkout's rows
    running_tasks: RunningTasksService,
    /// The run's continuous tasks, whose rows a signal releases
    continuous_ids: Vec<String>,
    live_pids: LivePids,
    life_cycles: LifeCycleSet,
    terminal: Option<terminal::Owner>,
    /// Batches `nextBatch` handed out, until JS runs them
    batches: RefCell<HashMap<String, BatchGraph>>,
    tui: Option<AppLifeCycle>,
}

impl TaskOrchestrator {
    /// Queues the job now, on the JS thread, so jobs run in the order JS
    /// calls them; the promise resolves with its result
    fn run_job<'env, T: ToNapiValue + Send + 'static>(
        &self,
        env: &'env Env,
        f: impl FnOnce(Rc<Orchestrator>) -> LocalBoxFuture<'static, anyhow::Result<T>> + Send + 'static,
    ) -> Result<PromiseRaw<'env, T>> {
        let (tx, rx) = oneshot::channel();
        let job: Job = Box::new(move |o| {
            async move {
                // Its own task, so a panic rejects the call rather than leaving it pending
                let result = tokio::task::spawn_local(f(Rc::clone(&o)))
                    .await
                    .unwrap_or_else(|e| {
                        let message = match e.try_into_panic() {
                            Ok(payload) => super::panic_message(&*payload),
                            Err(e) => e.to_string(),
                        };
                        let message = o.background.job_panicked(message);
                        Err(anyhow::anyhow!("The task orchestrator panicked: {message}"))
                    });
                let _ = tx.send(result);
            }
            .boxed_local()
        });
        // Rejects rather than throws, so `.catch()` on the call sees it
        let sent = match self.jobs.as_ref() {
            None => Err("The task orchestrator was disposed"),
            Some(jobs) => jobs
                .send(job)
                .map_err(|_| "The task orchestrator has stopped"),
        };
        env.spawn_future_with_callback(
            async move {
                sent.map_err(Error::from_reason)?;
                rx.await
                    .map_err(|_| Error::from_reason("The task orchestrator has stopped"))
            },
            |env, result: anyhow::Result<T>| {
                result.map_err(|e| match e.downcast::<DaemonClientError>() {
                    // As the daemon client's own calls reject, for JS to rebuild its error
                    Ok(daemon) => daemon_rejection(env, daemon),
                    Err(e) => Error::from_reason(format!("{:#}", e)),
                })
            },
        )
    }
}

impl TaskOrchestrator {
    /// For calls JS makes synchronously. Only for jobs that never call the
    /// host: the JS thread is blocked until the job finishes.
    fn run_job_blocking<T: Send + 'static>(
        &self,
        f: impl FnOnce(Rc<Orchestrator>) -> T + Send + 'static,
    ) -> Result<T> {
        let (tx, rx) = oneshot::channel();
        let job: Job = Box::new(move |o| {
            let _ = tx.send(f(o));
            async {}.boxed_local()
        });
        self.jobs
            .as_ref()
            .ok_or_else(|| Error::from_reason("The task orchestrator was disposed"))?
            .send(job)
            .map_err(|_| Error::from_reason("The task orchestrator has stopped"))?;
        rx.blocking_recv()
            .map_err(|_| Error::from_reason("The task orchestrator has stopped"))
    }
}

#[napi]
impl TaskOrchestrator {
    #[napi(constructor)]
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        // `nativeTaskGraph` of the full task graph, where hashing or readiness
        // reads it, else of the run's
        #[napi(ts_arg_type = "ExternalObject<TaskGraph>")] graph: &External<TaskGraph>,
        #[napi(ts_arg_type = "ExternalObject<ProjectGraph>")] project_graph: &External<
            Arc<ProjectGraph>,
        >,
        statics: Vec<TaskStatic>,
        options: OrchestratorOptions,
        // The in-process hasher's, so tasks without a custom hasher hash here
        hasher: Option<&TaskHasher>,
        planner: Option<&HashPlanner>,
        // The run's, which the in-process hasher plans from
        ultracache_configurations: Option<&UltracacheConfigurations>,
        // The daemon, where it is on: it checks and records outputs, and
        // hashes where `daemon_hashing` says how
        daemon: Option<&NativeDaemonClient>,
        daemon_hashing: Option<DaemonHashing>,
        #[napi(ts_arg_type = "(call: HostCall) => Promise<any>")] host: HostFn,
        tui_summary: Option<&TuiSummary>,
        // Called once the TUI has closed
        #[napi(ts_arg_type = "() => void")] tui_done: Option<
            ThreadsafeFunction<(), Unknown<'static>, (), Status, false>,
        >,
    ) -> Result<Self> {
        let summary = tui_summary.map(TuiSummary::marks);
        let cwd = std::env::current_dir()?;
        // The checkout's own, as `getLocalDbConnection`, and the shared one, as `getDbConnection`
        let db = db_connection(options.workspace_data_directory.into())?;
        let js_running_tasks = RunningTasksService::new(&External::new(Arc::clone(&db)))
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let history_db = db_connection(options.shared_workspace_data_directory.into())?;
        let profile_file = std::env::var("NX_PROFILE")
            .ok()
            .filter(|p| !p.is_empty())
            .map(|p| cwd.join(p));
        let verbose = std::env::var("NX_VERBOSE_LOGGING").as_deref() == Ok("true");
        // `readPerfLoggingMode().enabled`
        let timings = std::env::var("NX_PERF_LOGGING")
            .is_ok_and(|v| !matches!(v.as_str(), "" | "false" | "0"));
        let life_cycles = LifeCycleSet::new(
            options.life_cycles,
            Path::new(&options.cache_directory).join("run.json"),
            verbose,
            timings,
            profile_file,
            Some(&history_db),
        );
        let project_graph = Arc::clone(project_graph);
        let full_graph: &TaskGraph = graph;
        let graph = run_graph(full_graph, options.run_tasks, options.hashes)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let tui_graph = options.tui.is_some().then(|| graph.clone());
        let graph = IndexedTaskGraph::new(graph)
            .map(Arc::new)
            .map_err(|e| Error::from_reason(e.to_string()))?;
        let continuous_ids = graph
            .tasks()
            .filter(|t| t.is_continuous())
            .map(|t| t.id.clone())
            .collect();
        if statics.len() != graph.len() {
            return Err(Error::from_reason(
                "Task statics are not aligned with the task graph",
            ));
        }
        let schemas: Vec<Option<Arc<JsValue>>> = options
            .executor_schemas
            .iter()
            .map(|schema| serde_json::from_str(schema).ok().map(Arc::new))
            .collect();
        let run = options.options;
        // `printsTaskOutput` and `printsFullTaskOutput`
        let prints_task_output = options.output_style != "summary";
        let prints_full_task_output = prints_task_output
            && (run.verbose == Some(true) || options.output_style != "static-failures-only");
        let tui_enabled = std::env::var("NX_TUI").as_deref() == Ok("true");
        let native_command_runner =
            std::env::var("NX_NATIVE_COMMAND_RUNNER").as_deref() != Ok("false");
        let streams = Streams {
            static_style: matches!(
                options.specified_output_style.as_deref(),
                Some("static" | "static-failures-only")
            ),
            prints_task_output,
            tui_enabled,
            env: std::env::var("NX_STREAM_OUTPUT").ok(),
            initiating_project: options.initiating_project.as_deref(),
        };
        let root = PathBuf::from(&options.workspace_root);
        let inputs_of = |task: &Task, reads: &TaskReads, schema: Option<u32>| {
            let json = || reads.ready_when_inputs(schema, &cwd, &root);
            inputs_of(&project_graph, &schemas, task, json)
        };
        let producer_ready_whens = options
            .producer_statics
            .into_iter()
            .filter_map(|(id, p)| {
                let task = full_graph.tasks.get(&id)?;
                let reads = TaskReads::new(&project_graph, task, p.overrides.as_deref());
                let (has_config, inputs) = inputs_of(task, &reads, p.schema);
                let ready_when = super::ProducerReadyWhen {
                    has_config,
                    inputs,
                    error: p.batch_info_error,
                };
                Some((id, ready_when))
            })
            .collect();
        let statics: PerTask<super::TaskStatic> = statics
            .into_iter()
            .zip(graph.tasks())
            .map(|(s, task)| {
                let reads = TaskReads::new(&project_graph, task, s.overrides.as_deref());
                let (has_ready_when_config, ready_when) = inputs_of(task, &reads, s.schema);
                let schema = s.schema.and_then(|i| schemas.get(i as usize)?.as_deref());
                let direct_output = task_reads::direct_output(
                    native_command_runner,
                    logs_ready(&project_graph, task),
                    tui_enabled,
                    schema,
                    streams.env.as_deref() == Some("true"),
                );
                super::TaskStatic {
                    ready_when,
                    batch_info: match s.batch_info_error {
                        Some(e) => Err(e),
                        None => Ok((s.has_batch_implementation, s.prefer_batch)),
                    },
                    has_ready_when_config,
                    overrides_hash: s.overrides_hash,
                    command_hash: s.command_hash,
                    env_owner_target: project_graph
                        .env_owner_target(task)
                        .map(|(target, non_atomized)| (target, Some(non_atomized))),
                    stream_output: streams.of(task, reads.watch()),
                    run_commands_options: reads.run_commands_options(),
                    fork_message: reads.fork_message(verbose),
                    direct_output,
                }
            })
            .collect();
        // A forked executor's parent registers its processes and hears its pids
        let forked_executor =
            std::env::var_os("NX_FORKED_TASK_EXECUTOR").is_some_and(|v| !v.is_empty());
        let initiating_tasks: HashSet<String> =
            options.initiating_task_ids.iter().cloned().collect();
        let tui_initiating_task_ids = options.initiating_task_ids.clone();
        let initiating_task_ids = graph.expand_through_noop(options.initiating_task_ids, |t| {
            project_graph.executor_name(t) == Ok(Some("nx:noop"))
        });
        let readiness = Readiness::of(&graph, full_graph, &project_graph);
        let tui = options.tui.zip(tui_graph).map(|(tui, tui_graph)| {
            super::tui::create(
                tui,
                tui_graph,
                tui_initiating_task_ids,
                options.initiating_project.is_some(),
                readiness.probed_producers.clone(),
                options.workspace_root.clone(),
            )
            .with_summary(summary.clone())
        });
        let ready_signal_socket = graph
            .tasks()
            .any(|t| ready_when::may_report_ready_url(readiness.ready_when(t).as_ref()))
            .then(|| {
                static READY_SOCKETS: AtomicUsize = AtomicUsize::new(0);
                let n = READY_SOCKETS.fetch_add(1, Ordering::Relaxed);
                // `readySignalSocketPath`
                forked_process_socket_path(
                    &options.workspace_root,
                    format!("{}-ready-{n}", std::process::id()),
                )
            });
        // `process.env` writes reach the process's env
        let process_env = ProcessEnv(Arc::new(
            std::env::vars_os()
                .map(|(k, v)| (k.to_string_lossy().into(), v.to_string_lossy().into()))
                .collect(),
        ));
        let batch_mode = std::env::var("NX_BATCH_MODE").ok();
        let batch_worker = statics
            .iter()
            .any(|s| {
                matches!(s.batch_info, Ok((true, prefer))
                    if may_batch(run.batch, batch_mode.as_deref(), prefer))
            })
            .then(|| super::BatchWorker {
                argv: node_fork::through_relay(options.batch_worker_argv, &options.fork_relay),
                env: super::batch_env(
                    &process_env,
                    &options.workspace_root,
                    run.skip_nx_cache == Some(true),
                ),
            });
        colored::control::set_override(options.color_supported);
        let command_format = match options.command_format.as_deref() {
            Some([before, after]) => Some((before.clone(), after.clone())),
            _ => None,
        };
        super::output::set_output_names(super::output::OutputNames {
            cli_name: options.cli_name.clone(),
            command: command_format,
        });
        let config = OrchestratorConfig {
            task_processes: (!forked_executor).then(|| process_metrics().task_process_registrar()),
            notify_task_pids: !forked_executor && task_io::has_task_pid_subscribers(),
            parallel: discrete_parallel(run.parallel, run.max_parallel),
            bail: options.bail,
            do_not_skip_cache: run.skip_nx_cache != Some(true),
            capture_stderr: run.capture_stderr == Some(true),
            tui_enabled,
            ci: crate::native::utils::ci::is_ci(),
            prints_task_output,
            prints_full_task_output,
            // `shouldGroupBatchOutput()`
            group_batch_output: log_grouping_enabled()
                && std::env::var("NX_STREAM_OUTPUT").as_deref() != Ok("true"),
            pty_supported: pty_supported(),
            color_supported: options.color_supported,
            workspace_root: options.workspace_root.into(),
            exec_path: options.exec_path,
            fork_argv: node_fork::through_relay(options.fork_argv, &options.fork_relay),
            fork_cwd: cwd.to_string_lossy().into_owned(),
            batch_worker,
            process_env,
            collect_task_inputs: task_io::has_task_input_subscribers(),
            cache_failures: std::env::var("NX_CACHE_FAILURES").as_deref() == Ok("true"),
            batch_option: run.batch,
            initiating_task_ids,
            initiating_tasks,
            // JS tests it for truth
            initiating_project: options.initiating_project.filter(|p| !p.is_empty()),
            ready_signal_socket,
            hashing_deferred_task_ids: options
                .hashing_deferred_task_ids
                .into_iter()
                .collect::<HashSet<_>>(),
            probed_producers: readiness.probed_producers,
            ready_producers: readiness.ready_producers,
            producer_ready_whens,
            waited_producers: readiness.waited_producers,
            ready_url_producers: readiness.ready_url_producers,
            live_pids: LivePids::default(),
            tui: tui.clone(),
        };
        let live_pids = Arc::clone(&config.live_pids);
        let max_cache_size = crate::native::cache::cache::resolve_max_cache_size(
            options.nx_json.max_cache_size.as_ref(),
            &options.cache_directory,
        )?;
        let cache = Arc::new(
            NxCache::new(
                config.workspace_root.clone(),
                options.cache_directory.into(),
                &External::new(Arc::clone(&history_db)),
                None,
                Some(max_cache_size),
            )
            .map_err(|e| Error::from_reason(e.to_string()))?,
        );
        let details = TaskDetails::new(&External::new(Arc::clone(&history_db)))?;
        let task_history = NxTaskHistory::new(&External::new(history_db))?;
        let daemon = daemon.map(NativeDaemonClient::client);
        let hashing = match (hasher, planner, &daemon, daemon_hashing) {
            (Some(hasher), Some(planner), ..) => Some(Arc::new(NativeHasher {
                hasher: hasher.clone(),
                planner: planner.clone(),
                graph: full_graph.clone(),
                cwd: cwd.to_string_lossy().into_owned(),
                ultracache_configurations: ultracache_configurations
                    .map(UltracacheConfigurations::reopened),
                custom_hasher_task_ids: options.custom_hasher_task_ids.unwrap_or_default(),
                details,
            }) as Arc<dyn TaskHashing>),
            (_, _, Some(daemon), Some(request)) => Some(Arc::new(DaemonHasher {
                client: daemon.clone(),
                runner_options: request.runner_options,
                task_graph: request.task_graph,
                cwd: cwd.to_string_lossy().into_owned(),
                ultracache_configurations_version: request.ultracache_configurations_version,
                details,
            }) as Arc<dyn TaskHashing>),
            _ => None,
        };
        let invocation_ancestor_pids = invocation_ancestor_pids();
        // `getInvocationRootPid`
        let invocation_root_pid = invocation_ancestor_pids
            .first()
            .copied()
            .unwrap_or_else(std::process::id);

        let task_io = threaded_subscribers();
        let (jobs_tx, jobs_rx) = mpsc::unbounded_channel::<Job>();
        // Weak, so the TUI does not keep the orchestrator's thread alive
        #[cfg(not(test))]
        if let Some(tui) = &config.tui {
            let jobs = jobs_tx.downgrade();
            tui.on_forced_shutdown(move || {
                let Some(jobs) = jobs.upgrade() else {
                    return;
                };
                let stop: Job = Box::new(|o| {
                    async move {
                        if o.request_stop()
                            && let Err(e) = o.cleanup().await
                        {
                            tracing::warn!("Stopping the run failed\n\n{e:#}");
                        }
                    }
                    .boxed_local()
                });
                let _ = jobs.send(stop);
            });
            tui.start(Box::new(move || {
                if let Some(done) = &tui_done {
                    done.call(
                        (),
                        napi::threadsafe_function::ThreadsafeFunctionCallMode::Blocking,
                    );
                }
            }))?;
        }
        #[cfg(test)]
        let _ = tui_done;
        let terminal = terminal::Owner::new(config.tui.is_some());
        let rust_life_cycles = life_cycles.clone();
        // As `getCache` calls it
        super::db_cache_enabled(config.color_supported, config.tui.is_some());
        std::thread::Builder::new()
            .name("nx-task-orchestrator".into())
            .spawn(move || {
                let runtime = tokio::runtime::Builder::new_current_thread()
                    .enable_time()
                    .enable_io()
                    .build()
                    .expect("the task orchestrator runtime");
                let local = tokio::task::LocalSet::new();
                local.block_on(&runtime, async move {
                    let tracker = TaskInvocationTracker::new(
                        &External::new(Arc::clone(&db)),
                        invocation_root_pid,
                        invocation_ancestor_pids,
                    )
                    .ok();
                    let running_tasks =
                        RunningTasksService::new(&External::new(db))
                            .ok()
                            .map(|running_tasks| {
                                Box::new(RefCell::new(running_tasks)) as Box<dyn RunningTasks>
                            });
                    let host: Rc<dyn Host> = Rc::new(TsfnHost {
                        call: host,
                        colors: config.color_supported,
                        tui: config.tui.is_some(),
                        task_io,
                        summary,
                    });
                    let mut members: Vec<Box<dyn LifeCycle>> = vec![];
                    if let Some(app) = config.tui.clone() {
                        members.push(Box::new(super::tui::TuiLifeCycle {
                            app,
                            host: Rc::clone(&host),
                        }));
                    }
                    members.push(Box::new(HostLifeCycle(Rc::clone(&host))));
                    members.push(Box::new(rust_life_cycles));
                    let orchestrator = Orchestrator::new(
                        host,
                        graph,
                        config,
                        project_graph,
                        statics,
                        tracker,
                        running_tasks,
                        task_history,
                        cache,
                        Some(Box::new(|| {
                            Rc::new(Arc::new(HttpRemoteCache::new())) as Rc<dyn RemoteCache>
                        }) as RemoteCacheSource),
                        hashing,
                        daemon.map(|daemon| Rc::new(daemon) as Rc<dyn OutputsDaemon>),
                        members,
                    );
                    serve_jobs(orchestrator, jobs_rx).await;
                });
            })
            .map_err(|e| Error::from_reason(e.to_string()))?;

        Ok(Self {
            jobs: Some(jobs_tx),
            running_tasks: js_running_tasks,
            continuous_ids,
            live_pids,
            life_cycles,
            terminal: Some(terminal),
            batches: RefCell::default(),
            tui,
        })
    }

    /// Nx Cloud's latest message, for the TUI to show
    #[napi]
    pub fn set_cloud_message(&self, message: String) {
        if let Some(tui) = &self.tui {
            tui.__set_cloud_message(message);
        }
    }

    /// Starts and ends the TUI's command, for a run that failed before it started one
    #[napi]
    pub fn end_tui(&self, thread_count: u32, summary: Option<PerformanceSummaryPayload>) {
        if let Some(tui) = &self.tui {
            tui.start_command_from_rust(Some(thread_count));
            tui.end_command_from_rust(summary);
        }
    }

    #[napi]
    pub fn init<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, ()>> {
        self.run_job(env, |o| async move { o.init().await }.boxed_local())
    }

    /// `run()` between JS's `startCommand` and `endCommand`, after which the
    /// Rust life cycles end
    #[napi]
    pub fn run<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, RunOutcome>> {
        self.run_job(env, move |o| {
            async move {
                let command_end = o.run().await?;
                let statuses = o
                    .completed_tasks()
                    .into_iter()
                    .map(|(task_id, status)| TaskStatusEntry {
                        task_id,
                        status: status.as_str().into(),
                    })
                    .collect();
                let execution =
                    o.execution_times()
                        .map(|(since_start, since_end)| ExecutionTimes {
                            since_start,
                            since_end,
                        });
                Ok(RunOutcome {
                    statuses,
                    execution,
                    command_end,
                })
            }
            .boxed_local()
        })
    }

    /// `PerformanceAnalysis.summary()` from the Rust life cycles
    #[napi]
    pub fn performance_summary(&self, env: PerformanceEnv) -> Option<PerformanceSummary> {
        self.life_cycles.performance_summary(&env)
    }

    /// Stops the run; resolves once cleanup has run
    #[napi]
    pub fn stop<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, ()>> {
        self.run_job(env, |o| {
            async move {
                if o.request_stop() {
                    o.cleanup().await?;
                }
                Ok(())
            }
            .boxed_local()
        })
    }

    #[napi]
    pub fn process_tasks<'env>(
        &self,
        env: &'env Env,
        task_ids: Vec<String>,
    ) -> Result<PromiseRaw<'env, ()>> {
        self.run_job(env, move |o| {
            async move {
                let idxs = task_ids
                    .iter()
                    .map(|id| o.task_idx(id))
                    .collect::<anyhow::Result<Vec<_>>>()?;
                o.processor.process_tasks(&idxs);
                Ok(())
            }
            .boxed_local()
        })
    }

    #[napi]
    pub fn resolve_cached_tasks<'env>(
        &self,
        env: &'env Env,
        do_not_skip_cache: bool,
        task_ids: Vec<String>,
        group_id: u32,
    ) -> Result<PromiseRaw<'env, Vec<OrchestratorTaskResult>>> {
        self.run_job(env, move |o| {
            async move {
                let idxs = task_ids
                    .iter()
                    .map(|id| o.task_idx(id))
                    .collect::<anyhow::Result<Vec<_>>>()?;
                let results = o
                    .resolve_cached_tasks(do_not_skip_cache, &idxs, group_id as usize)
                    .await?;
                Ok(results.into_iter().map(Into::into).collect())
            }
            .boxed_local()
        })
    }

    #[napi]
    pub fn run_task_directly<'env>(
        &self,
        env: &'env Env,
        do_not_skip_cache: bool,
        task_id: String,
        group_id: u32,
    ) -> Result<PromiseRaw<'env, OrchestratorTaskResult>> {
        self.run_job(env, move |o| {
            async move {
                let idx = o.task_idx(&task_id)?;
                let is_last_task = o.is_last_task();
                let result = o
                    .run_task_directly(do_not_skip_cache, idx, group_id as usize, is_last_task)
                    .await?;
                Ok(result.into())
            }
            .boxed_local()
        })
    }

    /// The next batch the schedule holds, if any
    #[napi]
    pub fn next_batch(&self) -> Result<Option<ScheduledBatch>> {
        let Some((batch, native)) = self.run_job_blocking(|o| {
            o.next_batch().map(|b| {
                let native = native_batch(&o, &b);
                (b, native)
            })
        })?
        else {
            return Ok(None);
        };
        self.batches.borrow_mut().insert(batch.id.clone(), batch);
        Ok(Some(native))
    }

    #[napi]
    pub fn apply_from_cache_or_run_batch<'env>(
        &self,
        env: &'env Env,
        do_not_skip_cache: bool,
        batch_id: String,
        group_id: u32,
    ) -> Result<PromiseRaw<'env, Vec<OrchestratorTaskResult>>> {
        let batch = self.batches.borrow_mut().remove(&batch_id);
        self.run_job(env, move |o| {
            async move {
                let batch =
                    batch.ok_or_else(|| anyhow::anyhow!("No batch {batch_id} was handed out"))?;
                let results = o
                    .apply_from_cache_or_run_batch(do_not_skip_cache, batch, group_id as usize)
                    .await?;
                Ok(results.into_iter().map(Into::into).collect())
            }
            .boxed_local()
        })
    }

    /// Resolves once the task started, or with why it did not
    #[napi]
    pub fn start_continuous_task<'env>(
        &self,
        env: &'env Env,
        task_id: String,
        group_id: u32,
        #[napi(ts_arg_type = "(event: ContinuousEvent) => void")] on_event: ContinuousEventFn,
    ) -> Result<PromiseRaw<'env, StartOutcome>> {
        self.run_job(env, move |o| {
            async move {
                let idx = o.task_idx(&task_id)?;
                let js_handle = Rc::new(TsfnJsHandle(on_event));
                Ok(
                    match o
                        .start_continuous_task(idx, group_id as usize, Some(js_handle))
                        .await?
                    {
                        super::StartOutcome::Started => StartOutcome {
                            started: true,
                            shared: false,
                            terminal_output: String::new(),
                        },
                        super::StartOutcome::Shared => StartOutcome {
                            started: true,
                            shared: true,
                            terminal_output: String::new(),
                        },
                        super::StartOutcome::Noop(terminal_output) => StartOutcome {
                            started: false,
                            shared: false,
                            terminal_output,
                        },
                    },
                )
            }
            .boxed_local()
        })
    }

    /// A JS handle's `kill`, for a continuous task this thread runs or watches
    #[napi]
    pub fn kill_continuous_task<'env>(
        &self,
        env: &'env Env,
        task_id: String,
        signal: Option<Either<String, i32>>,
    ) -> Result<PromiseRaw<'env, ()>> {
        self.run_job(env, move |o| {
            async move {
                let idx = o.task_idx(&task_id)?;
                o.kill_continuous_task(idx, signal.as_ref()).await;
                Ok(())
            }
            .boxed_local()
        })
    }

    /// Whether a JS handle reads its task's output; blocking, so a subscribe
    /// misses nothing printed after it
    #[napi]
    pub fn watch_continuous_output(&self, task_id: String, watch: bool) -> Result<()> {
        self.run_job_blocking(move |o| {
            if let Ok(idx) = o.task_idx(&task_id) {
                o.want_continuous_output(idx, watch);
            }
        })
    }

    /// Resolves once the exit of a continuous task this thread started or
    /// watches is handled, and no command it left runs
    #[napi]
    pub fn continuous_task_exit_handled<'env>(
        &self,
        env: &'env Env,
        task_id: String,
    ) -> Result<PromiseRaw<'env, ()>> {
        self.run_job(env, move |o| {
            async move {
                let idx = o.task_idx(&task_id)?;
                o.continuous_task_exit_handled(idx).await;
                Ok(())
            }
            .boxed_local()
        })
    }

    /// Which of `ids` some Nx process runs
    #[napi]
    pub fn running_tasks(&self, ids: Vec<String>) -> anyhow::Result<Vec<String>> {
        self.running_tasks.get_running_tasks(ids)
    }

    /// Removes this process's claims on the run's continuous tasks' rows
    #[napi]
    pub fn release_continuous_rows(&self) -> anyhow::Result<()> {
        for id in &self.continuous_ids {
            self.running_tasks.remove_running_task(id.clone())?;
        }
        Ok(())
    }

    /// Kills the children this orchestrator spawned, for a process exit hook
    #[napi]
    pub fn kill_spawned_processes(&self) {
        kill_live_pids(&self.live_pids, false);
    }

    /// Kills the forks and batch workers still running, as JS's `dispose`
    /// does, and ends the orchestrator thread once no shared task is watched
    /// and no child is read; calls still in flight then are cancelled and reject
    #[napi]
    pub fn dispose(&mut self) {
        kill_live_pids(&self.live_pids, true);
        let mut left = LEFT_RUNNING.lock().unwrap();
        left.retain(|live| !live.lock().unwrap().is_empty());
        left.push(Arc::clone(&self.live_pids));
        drop(left);
        self.jobs = None;
        self.terminal = None;
    }
}

/// The children disposed orchestrators left running, such as a server a
/// `readyWhen` left, which nx kills as it exits, as run-commands does its own
static LEFT_RUNNING: Mutex<Vec<LivePids>> = Mutex::new(Vec::new());

#[napi]
pub fn kill_processes_left_running() {
    for live in LEFT_RUNNING.lock().unwrap().iter() {
        kill_live_pids(live, false);
    }
}

/// `getThreadPoolSize`'s `--parallel`: false is 1, and true, empty or unset is
/// `maxParallel`, or 3. A value that is not a number counts as 3
fn discrete_parallel(
    parallel: Option<Either3<f64, bool, String>>,
    max_parallel: Option<Either<f64, String>>,
) -> usize {
    let number = |text: &str| text.trim().parse::<f64>().ok().filter(|n| !n.is_nan());
    let max = || match max_parallel {
        Some(Either::A(n)) if n != 0.0 && !n.is_nan() => n,
        Some(Either::B(text)) if !text.is_empty() => number(&text).unwrap_or(3.0),
        _ => 3.0,
    };
    let parallel = match parallel {
        Some(Either3::B(false)) => 1.0,
        Some(Either3::C(text)) if text == "false" => 1.0,
        None | Some(Either3::B(true)) => max(),
        Some(Either3::C(text)) if text.is_empty() || text == "true" => max(),
        Some(Either3::A(n)) => n,
        Some(Either3::C(text)) => number(&text).unwrap_or(3.0),
    };
    parallel as usize
}

/// `PseudoTerminal.isSupported()` and `NX_NATIVE_COMMAND_RUNNER`, read on the
/// JS thread, which may still write the env
fn pty_supported() -> bool {
    use std::io::IsTerminal;
    let env_is = |name: &str, value: &str| std::env::var(name).is_ok_and(|v| v == value);
    (!cfg!(windows) || env_is("NX_WINDOWS_PTY_SUPPORT", "true"))
        && std::io::stdout().is_terminal()
        && !env_is("NX_NATIVE_COMMAND_RUNNER", "false")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native::project_graph::types::{Project, Target};
    use crate::native::tasks::types::TaskTarget;

    fn task(id: &str, continuous: bool) -> Task {
        let (project, target) = id.split_once(':').unwrap();
        Task {
            id: id.into(),
            target: TaskTarget {
                project: project.into(),
                target: target.into(),
                configuration: None,
            },
            continuous: Some(continuous),
            ..Default::default()
        }
    }

    fn edge(id: &str, wait_for: Option<&str>) -> TaskGraphEdge {
        TaskGraphEdge {
            id: id.into(),
            wait_for: wait_for.map(Into::into),
            inputs: None,
        }
    }

    #[test]
    fn finds_the_env_owner_target_as_get_owner_target_for_task_does() {
        let target = |non_atomized: Option<&str>| Target {
            non_atomized_target: non_atomized.map(Into::into),
            ..Default::default()
        };
        let graph = ProjectGraph {
            nodes: HashMap::from([(
                "app".to_string(),
                Project {
                    targets: HashMap::from([
                        ("e2e-ci--a".into(), target(None)),
                        ("e2e-ci--b".into(), target(Some("e2e"))),
                        ("other".into(), target(None)),
                    ]),
                    target_groups: Some(vec![
                        vec!["other".into()],
                        vec!["e2e-ci--a".into(), "missing".into(), "e2e-ci--b".into()],
                    ]),
                    ..Default::default()
                },
            )]),
            ..Default::default()
        };
        assert_eq!(
            graph.env_owner_target(&task("app:e2e-ci--a", false)),
            Some(("e2e-ci--b".into(), "e2e".into()))
        );
        assert_eq!(graph.env_owner_target(&task("app:other", false)), None);
        assert_eq!(graph.env_owner_target(&task("gone:x", false)), None);
    }

    #[test]
    fn reads_a_log_probe_as_pipe_output_capture_does() {
        let graph = |ready_when: serde_json::Value| ProjectGraph {
            nodes: HashMap::from([(
                "app".to_string(),
                Project {
                    targets: HashMap::from([(
                        "serve".into(),
                        Target {
                            ready_when: Some(ready_when),
                            ..Default::default()
                        },
                    )]),
                    ..Default::default()
                },
            )]),
            ..Default::default()
        };
        let logs = graph(serde_json::json!({ "logMatches": null }));
        assert!(logs_ready(&logs, &task("app:serve", true)));
        assert!(!logs_ready(&logs, &task("app:serve", false)));
        let url = graph(serde_json::json!({ "url": "http://localhost" }));
        assert!(!logs_ready(&url, &task("app:serve", true)));
    }

    #[test]
    fn batches_only_where_the_schedule_may() {
        assert!(!may_batch(None, None, false));
        assert!(may_batch(None, None, true));
        assert!(may_batch(Some(true), None, false));
        assert!(!may_batch(Some(false), None, true));
        assert!(may_batch(None, Some("true"), false));
        assert!(!may_batch(Some(true), Some("false"), true));
    }

    #[test]
    fn streams_output_as_should_stream_output_does() {
        let streams = Streams {
            static_style: false,
            prints_task_output: true,
            tui_enabled: false,
            env: None,
            initiating_project: Some("app"),
        };
        assert!(streams.of(&task("app:build", false), false));
        assert!(!streams.of(&task("lib:build", false), false));
        assert!(streams.of(&task("lib:build", true), false));
        assert!(streams.of(&task("lib:serve", false), false));
        assert!(streams.of(&task("lib:build-watch", false), false));
        assert!(streams.of(&task("lib:build", false), true));
        let summary = Streams {
            prints_task_output: false,
            ..streams
        };
        assert!(!summary.of(&task("app:build", false), false));
        assert!(summary.of(&task("lib:serve", true), false));
        let forced = Streams {
            env: Some("true".into()),
            ..summary
        };
        assert!(!forced.of(&task("lib:build", false), false));
        let forced = Streams {
            prints_task_output: true,
            ..forced
        };
        assert!(forced.of(&task("lib:build", false), false));
        let tui = Streams {
            tui_enabled: true,
            ..forced
        };
        assert!(!tui.of(&task("app:build", false), false));
        let static_style = Streams {
            static_style: true,
            tui_enabled: false,
            ..tui
        };
        assert!(!static_style.of(&task("lib:serve", true), false));
    }

    #[test]
    fn selects_the_run_graph_as_prune_to_selected_tasks_does() {
        let mut full = TaskGraph {
            roots: vec!["a:b".into()],
            tasks: Default::default(),
            dependencies: HashMap::new(),
            continuous_dependencies: HashMap::new(),
        };
        for id in ["a:b", "c:b", "d:b"] {
            full.tasks.insert(id.into(), task(id, false));
            full.continuous_dependencies.insert(id.into(), vec![]);
        }
        full.dependencies.insert("a:b".into(), vec![]);
        full.dependencies
            .insert("c:b".into(), vec![edge("a:b", None)]);
        full.dependencies
            .insert("d:b".into(), vec![edge("a:b", None), edge("c:b", None)]);

        // The caller's own copy, not the full graph's
        let own = Task {
            outputs: vec!["dist/d".into()],
            cache: true,
            ..task("d:b", true)
        };
        let run = run_graph(
            &full,
            Some(vec![own, task("c:b", false), task("x:b", false)]),
            vec![Some("h".into()), None, None],
        )
        .unwrap();

        assert_eq!(run.tasks.keys().collect::<Vec<_>>(), ["d:b", "c:b", "x:b"]);
        assert_eq!(run.roots, ["c:b", "x:b"]);
        assert_eq!(run.dependencies["d:b"], [edge("c:b", None)]);
        assert!(run.dependencies["x:b"].is_empty());
        assert_eq!(run.tasks["d:b"].outputs, ["dist/d"]);
        assert!(run.tasks["d:b"].cache);
        assert_eq!(run.tasks["d:b"].continuous, Some(true));
        assert_eq!(run.tasks["d:b"].hash.as_deref(), Some("h"));
        assert!(run.tasks["c:b"].hash.is_none());
        assert_eq!(
            run_graph(&full, None, vec![None; 3]).unwrap().roots,
            ["a:b"]
        );
    }

    #[test]
    fn pairs_the_inputs_js_sends_with_the_graph_s_ready_when() {
        let mut project_graph = ProjectGraph::default();
        let project = project_graph.nodes.entry("app".into()).or_default();
        project.targets.insert(
            "serve".into(),
            Target {
                ready_when: Some(serde_json::json!({ "port": "{options.port}" })),
                ..Default::default()
            },
        );
        let schemas = [Some(Arc::new(
            serde_json::from_str::<JsValue>(r#"{ "properties": {} }"#).unwrap(),
        ))];
        let json = serde_json::json!({
            "overrides": {}, "configuration": "", "options": { "port": 4400 },
            "runCommands": false, "schema": 0,
            "projectRoot": "", "projectName": "app", "relativeCwd": "",
        })
        .to_string();

        let (has_config, inputs) =
            inputs_of(&project_graph, &schemas, &task("app:serve", true), || {
                Some(json.clone())
            });
        assert!(has_config);
        assert!(matches!(inputs.unwrap().config, Ok(ReadyWhen::Port { .. })));
        // What JS could not send still has a config, for the error it reports
        let (has_config, inputs) =
            inputs_of(&project_graph, &schemas, &task("app:serve", true), || None);
        assert!(has_config && inputs.is_none());
        // `getReadyWhenConfig` reads only continuous tasks
        let (has_config, inputs) =
            inputs_of(&project_graph, &schemas, &task("app:serve", false), || {
                Some(json)
            });
        assert!(!has_config && inputs.is_none());
    }

    #[test]
    fn reads_readiness_from_the_full_graph() {
        let target = |ready_when: Option<Value>| Target {
            ready_when,
            ..Default::default()
        };
        let project_graph = ProjectGraph {
            nodes: HashMap::from([(
                "app".to_string(),
                Project {
                    targets: HashMap::from([
                        (
                            "signal".into(),
                            target(Some(serde_json::json!({ "signal": true }))),
                        ),
                        (
                            "port".into(),
                            target(Some(serde_json::json!({ "port": 1 }))),
                        ),
                        ("plain".into(), target(None)),
                        ("e2e".into(), target(None)),
                        ("other".into(), target(None)),
                    ]),
                    ..Default::default()
                },
            )]),
            ..Default::default()
        };
        let mut full = TaskGraph {
            roots: vec![],
            tasks: Default::default(),
            dependencies: HashMap::new(),
            continuous_dependencies: HashMap::new(),
        };
        for (id, continuous) in [
            ("app:e2e", false),
            ("app:other", false),
            ("app:signal", true),
            ("app:port", true),
            ("app:plain", true),
        ] {
            full.tasks.insert(id.into(), task(id, continuous));
        }
        full.continuous_dependencies.insert(
            "app:e2e".into(),
            vec![
                edge("app:signal", Some("ready")),
                edge("app:port", Some("ready")),
                edge("app:plain", Some("ready")),
                edge("app:other", None),
            ],
        );
        full.continuous_dependencies
            .insert("app:other".into(), vec![edge("app:port", Some("ready"))]);
        let graph = IndexedTaskGraph::from_parts(
            vec![task("app:e2e", false)],
            vec![],
            vec![vec![]],
            vec![vec![]],
        )
        .unwrap();

        let r = Readiness::of(&graph, &full, &project_graph);

        assert_eq!(
            r.ready_producers["app:e2e"],
            ["app:signal", "app:port", "app:plain"]
        );
        assert!(!r.ready_producers.contains_key("app:other"));
        assert_eq!(r.probed_producers["app:e2e"], ["app:signal", "app:port"]);
        assert_eq!(r.probed_producers["app:other"], ["app:port"]);
        assert_eq!(
            r.waited_producers,
            HashSet::from(["app:signal", "app:port", "app:plain"].map(String::from))
        );
        assert_eq!(
            r.ready_url_producers,
            HashSet::from(["app:signal".to_string()])
        );
        // `readyWhen` counts only on a continuous task
        assert!(r.ready_when(&task("app:signal", false)).is_none());
        assert!(r.ready_when(&task("app:signal", true)).is_some());
    }

    #[test]
    fn resolves_parallel_as_get_thread_pool_size_does() {
        let text = |t: &str| Some(Either3::C(t.to_string()));
        assert_eq!(discrete_parallel(Some(Either3::A(5.0)), None), 5);
        assert_eq!(discrete_parallel(Some(Either3::B(false)), None), 1);
        assert_eq!(discrete_parallel(text("false"), None), 1);
        assert_eq!(discrete_parallel(None, None), 3);
        assert_eq!(discrete_parallel(Some(Either3::B(true)), None), 3);
        assert_eq!(discrete_parallel(text(""), Some(Either::A(7.0))), 7);
        assert_eq!(
            discrete_parallel(text("true"), Some(Either::B("4".into()))),
            4
        );
        assert_eq!(discrete_parallel(None, Some(Either::A(0.0))), 3);
        assert_eq!(discrete_parallel(text("6"), None), 6);
    }
}

fn native_batch(o: &Orchestrator, batch: &BatchGraph) -> ScheduledBatch {
    let by_task = |edges: &[Vec<_>]| {
        let ids = batch.tasks.iter().map(|&i| o.id(i));
        ids.zip(edges.iter().cloned()).collect()
    };
    ScheduledBatch {
        id: batch.id.clone(),
        executor_name: batch.executor_name.clone(),
        dependencies: by_task(&batch.dependencies),
        continuous_dependencies: by_task(&batch.continuous_dependencies),
        roots: batch.roots.iter().map(|&i| o.id(i)).collect(),
    }
}
