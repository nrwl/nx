//! Port of `TaskOrchestrator`'s run loop. Method names follow the JS ones so
//! the two can be read side by side.
//!
//! Runs on one thread, cooperatively: state only changes between awaits, as in
//! the JS event loop, so the JS invariants about what can interleave hold here.

use crate::native::metrics::collector::TaskProcessRegistrar;
use std::cell::{Cell, RefCell, RefMut};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;

use anyhow::anyhow;
use futures::future::{LocalBoxFuture, Shared, join_all};
use futures::{FutureExt, StreamExt, TryStreamExt};
use tokio::sync::Notify;

use crate::native::cache::cache::{CacheRestore, CachedOutputs, CachedResult, NxCache};
use crate::native::cache::http_remote_cache::HttpRemoteCache;
use crate::native::hasher::hash_array;
use crate::native::tasks::running_tasks_service::{RunningTasksService, TaskReadiness};
use crate::native::tasks::task_invocation_tracker::TaskInvocationTracker;
use crate::native::tasks::task_io::TaskInputInfo;
use crate::native::tasks::types::TaskTarget;
use crate::native::workspace::outputs_tracking::OutputFile;

use super::graph::{IndexedTaskGraph, OrchestratorTask, TaskIdx};
use super::hashing::TaskHashing;
use super::host::{
    CachedTask, DisplayStatus, HashedTask, Host, HostCalls, PostRun, RecordedOutputs,
    RemoteCacheKind, StatusUpdate, TaskResult, TaskStatus,
};
use super::life_cycles::{EndedTask, now_ms};
use super::schedule::{BatchExecutorInfo, BatchMode, ScheduleOracle, TasksSchedule};

mod batch;
mod batch_output;
mod batch_worker;
mod continuous;
#[cfg(windows)]
mod create_process;
mod node_fork;
pub(super) mod output_style;
#[cfg(windows)]
mod pipe_security;
#[cfg(unix)]
mod plain_child;
#[cfg(windows)]
#[path = "core/plain_child_windows.rs"]
mod plain_child;
mod plan_commands;
mod ready_signal;
mod run_commands;
mod task_env;
#[cfg(all(test, unix))]
mod tests;
#[cfg(any(windows, test))]
mod windows_args;
use crate::native::tasks::dotenv::DotEnvFiles;
use crate::native::tasks::executor_options::run_commands_options;
pub use batch::BatchGraph;
use continuous::{ContinuousEntry, Readiness, ReadinessError, StopReason, gate};
pub use continuous::{
    LaunchCheck, ProbeVerdict, ProducerWait, ReadyWait, ReadyWhenInputs, SharedCheck, StartOutcome,
};
use output_style::paint;
pub(crate) use plan_commands::{JsError, PlanError};
use plan_commands::{PlanContext, plan_plain_commands, read_env};
pub use run_commands::{CommandsPlan, ForkPlan, LivePids, TaskPlan, kill_live_pids};
pub use task_env::ProcessEnv;
use task_env::{DotEnvTarget, OutputPath, TaskEnv, TaskEnvs, child_env};

/// What the host knows about a task up front, so the schedule never waits on JS
#[derive(Clone)]
pub struct TaskStatic {
    /// `getExecutorNameForTask`, or why it threw
    pub executor_name: Result<Option<String>, String>,
    /// `getExecutorForTask`, or why it threw
    pub batch_info: Result<(bool, bool), String>,
    pub has_ready_when_config: bool,
    pub has_outputs: bool,
    /// `hashTaskOverrides`
    pub overrides_hash: String,
    pub hash: Option<String>,
    /// `hashTaskCommand`, set when the task has no custom hasher and may hash in Rust
    pub command_hash: Option<String>,
    /// `getOwnerTargetForTask`, where it found an atomized target group
    pub env_owner_target: Option<(String, Option<String>)>,
    /// Whether its output streams as it comes, for its output style
    pub stream_output: bool,
    /// The options `runTask` combines for a run-commands task, as JSON
    pub run_commands_options: Option<String>,
    /// `forkMessage`, for any task that runs something
    pub fork_message: Option<String>,
    /// `!pipeOutputCapture`: under `NX_NATIVE_COMMAND_RUNNER=false`, its fork
    /// writes its own output
    pub direct_output: bool,
    /// Its target's `ultracache.mode` is `off`, so no one hears its pid
    pub ultracache_off: bool,
    /// What `getReadyWhenInputs` reads, when JSON carries it exactly
    pub ready_when: Option<Arc<ReadyWhenInputs>>,
}

#[derive(Debug, Clone, Default)]
pub struct OrchestratorConfig {
    /// Where spawned tasks' pids go for process metrics
    pub task_processes: Option<TaskProcessRegistrar>,
    pub notify_task_pids: bool,
    pub parallel: usize,
    pub bail: bool,
    /// `skipNxCache` is unset or false
    pub do_not_skip_cache: bool,
    /// `captureStderr`
    pub capture_stderr: bool,
    pub tui_enabled: bool,
    /// `printsTaskOutput(resolvedOutputStyle)`: the style is not `summary`
    pub prints_task_output: bool,
    /// `printsFullTaskOutput`, as the batch fold reads it
    pub prints_full_task_output: bool,
    /// `shouldGroupBatchOutput()`
    pub group_batch_output: bool,
    /// `PseudoTerminal.isSupported()` and `NX_NATIVE_COMMAND_RUNNER` allow a pty
    pub pty_supported: bool,
    /// `picocolors`' `isColorSupported` in the host
    pub color_supported: bool,
    pub workspace_root: std::path::PathBuf,
    pub process_env: ProcessEnv,
    /// Something subscribes to task hash inputs, in `task_io`
    pub collect_task_inputs: bool,
    pub cache_failures: bool,
    pub batch_option: Option<bool>,
    pub initiating_task_ids: HashSet<String>,
    /// `initiatingProject`, without which a streamed fork gets no pty
    pub initiating_project: Option<String>,
    /// The socket for ready signals, or why JS could not make one; `None`
    /// fails a signal check
    pub ready_signal_socket: Option<Result<String, String>>,
    pub hashing_deferred_task_ids: HashSet<String>,
    /// Probed producers by task id, read from the full graph
    pub probed_producers: HashMap<String, Vec<String>>,
    /// `getReadyProducerIds` for each task, from the full graph
    pub ready_producers: HashMap<String, Vec<String>>,
    /// `getReadyWhenWait` for each producer in `ready_producers`
    pub producer_waits: HashMap<String, ProducerWait>,
    /// Producers anything in the full graph waits on (`hasReadyWaiter`)
    pub waited_producers: HashSet<String>,
    /// Producers in `ready_producers` whose check may report a URL
    pub ready_url_producers: HashSet<String>,
    /// Children this thread spawned, shared with the JS thread's exit hook
    pub live_pids: LivePids,
    /// The TUI, for pty tasks spawned here
    pub tui: Option<crate::native::tui::lifecycle::AppLifeCycle>,
    /// The Rust life cycles, which JS's composite holds as `RustLifeCycles`
    pub life_cycles: Option<super::life_cycles::LifeCycles>,
    /// `process.execPath`
    pub exec_path: String,
    /// `forkedNodeArgv(cli)`, which forked executors run: the relay follows
    /// `execPath` on Windows
    pub fork_argv: Vec<String>,
    /// Where forked executors run
    pub fork_cwd: String,
}

type SharedHash = Shared<LocalBoxFuture<'static, Result<Option<String>, String>>>;
type SharedUnit = Shared<LocalBoxFuture<'static, ()>>;
type SharedJson = Shared<LocalBoxFuture<'static, Result<Rc<String>, String>>>;

#[derive(Default)]
struct State {
    hashes: Vec<Option<String>>,
    /// Each task's `getTaskSpecificEnv`, from when it was first read
    task_envs: HashMap<TaskIdx, Result<Arc<TaskEnv>, String>>,
    processed: HashMap<TaskIdx, SharedHash>,
    /// Sent to step 1's `hashTasks`, so it asks once per task
    hash_requested: HashSet<TaskIdx>,
    /// Hashes confirmed absent from the cache this run; see `cacheMissedHashes`
    cache_missed_hashes: HashSet<String>,
    completed: HashMap<TaskIdx, TaskStatus>,
    completed_order: Vec<TaskIdx>,
    /// Each task's start and end, as its JS `Task` carries them
    times: HashMap<TaskIdx, (Option<f64>, Option<f64>)>,
    pending_workers: HashMap<u64, SharedUnit>,
    /// Group of each worker that may give its slot back early, until it does
    worker_slots: HashMap<TaskIdx, usize>,
    /// Pending workers that gave their slot back and only finish post-run steps
    finishing_workers: usize,
    next_worker_id: u64,
    groups: Vec<bool>,
    overflow_group_start: usize,
    bailed: bool,
    stop_requested: bool,
    readiness_settled: bool,
    /// Running discrete tasks and whether they are being stopped
    running_discrete: HashMap<TaskIdx, bool>,
    /// Finished tasks whose `endTasks` is in flight with `postRunSteps`
    ending: HashSet<TaskIdx>,
    discrete_exit_handled: HashMap<TaskIdx, SharedUnit>,
    registered_invocations: HashSet<TaskIdx>,
    readiness_holds: Vec<String>,
    cleanup: Option<Shared<LocalBoxFuture<'static, Result<(), String>>>>,
    readiness: HashMap<TaskIdx, Readiness>,
    /// The probes this thread runs, which a stop waits for
    probe_runs: Vec<SharedUnit>,
    ready_signal: Option<Rc<ready_signal::ReadySignalServer>>,
    /// A readiness failure's completion, awaited by the producer's exit
    readiness_failures: HashMap<TaskIdx, SharedUnit>,
    /// Why a producer failed its check, appended to its kept output
    readiness_failure_reasons: HashMap<TaskIdx, String>,
    /// Producers whose hold was logged; each is logged once
    waiting_logged: HashSet<String>,
    ready_urls: HashMap<String, String>,
    running_continuous: HashMap<TaskIdx, ContinuousEntry>,
    /// Group and claim of each continuous task started, kept past its entry
    continuous_groups: HashMap<TaskIdx, (usize, bool)>,
    continuous_exit_handled: HashMap<TaskIdx, SharedUnit>,
    continuous_exit_senders: HashMap<TaskIdx, tokio::sync::oneshot::Sender<()>>,
    /// Open while commands a continuous task's exit left run
    continuous_commands_left: HashMap<TaskIdx, SharedUnit>,
    /// Open until a starting task's entry exists
    continuous_start_gates: HashMap<TaskIdx, SharedUnit>,
    /// Continuous tasks this thread runs, until their exit is handled
    continuous_runs: HashMap<TaskIdx, SharedUnit>,
    /// Servers another process runs that this thread watches; setting the flag
    /// stops the watch
    shared_tasks: HashMap<TaskIdx, Rc<Cell<bool>>>,
    continuous_tasks_started: usize,
    continuous_seq: usize,
    panic: Option<String>,
    /// Resolves once the batch the coordinator is running has reported
    running_batch: Option<SharedUnit>,
    /// Tasks whose processes this thread spawns, from their plan until they end
    spawned: HashMap<TaskIdx, Rc<run_commands::SpawnedTask>>,
    /// From `init`: the remote cache, if any
    remote: Option<Remote>,
    /// From `init`: the daemon checks and records outputs
    daemon: bool,
    /// Files the cache wrote for each task, until the daemon records them
    output_files: HashMap<TaskIdx, Vec<OutputFile>>,
    /// Folds rendered for each batch id, which labels a re-run's fold
    batch_fold_renders: HashMap<String, usize>,
}

/// The `running_tasks` rows through which nx processes share continuous tasks
pub trait TaskRows {
    /// Those of `ids` a live process has claimed
    fn running(&self, ids: &[String]) -> anyhow::Result<Vec<String>>;
    fn claim(&self, id: &str) -> anyhow::Result<()>;
    /// A no-op unless this process holds the claim
    fn release(&self, id: &str) -> anyhow::Result<()>;
    fn readiness(&self, id: &str) -> anyhow::Result<Option<TaskReadiness>>;
    fn publish(&self, id: &str, status: TaskReadiness, url: Option<&str>) -> anyhow::Result<()>;
    fn ready_url(&self, id: &str) -> anyhow::Result<Option<String>>;
}

impl TaskRows for RefCell<RunningTasksService> {
    fn running(&self, ids: &[String]) -> anyhow::Result<Vec<String>> {
        self.borrow_mut().get_running_tasks(ids.to_vec())
    }
    fn claim(&self, id: &str) -> anyhow::Result<()> {
        self.borrow_mut().add_running_task(id.to_string())
    }
    fn release(&self, id: &str) -> anyhow::Result<()> {
        self.borrow().remove_running_task(id.to_string())
    }
    fn readiness(&self, id: &str) -> anyhow::Result<Option<TaskReadiness>> {
        self.borrow().get_task_readiness(id.to_string())
    }
    fn publish(&self, id: &str, status: TaskReadiness, url: Option<&str>) -> anyhow::Result<()> {
        self.borrow()
            .set_task_readiness(id.to_string(), status, url.map(str::to_string))
    }
    fn ready_url(&self, id: &str) -> anyhow::Result<Option<String>> {
        self.borrow().get_task_ready_url(id.to_string())
    }
}

pub type EstimatesSource = Box<dyn Fn(Vec<TaskTarget>) -> anyhow::Result<HashMap<String, f64>>>;

/// The local cache: `NxCache`, shared with JS. Its calls block, so they run
/// off this thread.
pub trait LocalCache: Send + Sync {
    fn cache_directory(&self) -> String;
    /// `temporaryOutputPath`: where a task's terminal output is kept
    fn task_outputs_path(&self, hash: &str) -> String;
    fn get_batch(&self, hashes: Vec<String>) -> anyhow::Result<Vec<Option<CachedResult>>>;
    /// Indexes an entry the remote cache extracted and restores its outputs; `None`
    /// if an output links outside
    fn apply_remote(
        &self,
        hash: String,
        result: CachedResult,
        outputs: Vec<String>,
    ) -> anyhow::Result<Option<String>>;
    fn restore(&self, entries: Vec<CacheRestore>) -> anyhow::Result<Vec<Option<Vec<OutputFile>>>>;
    fn put(
        &self,
        hash: String,
        terminal_output: String,
        outputs: Vec<String>,
        code: i16,
    ) -> anyhow::Result<CachedOutputs>;
}

impl LocalCache for NxCache {
    fn cache_directory(&self) -> String {
        self.cache_directory.clone()
    }

    fn task_outputs_path(&self, hash: &str) -> String {
        self.get_task_outputs_path(hash.to_string())
    }

    fn get_batch(&self, hashes: Vec<String>) -> anyhow::Result<Vec<Option<CachedResult>>> {
        NxCache::get_batch(self, hashes)
    }

    fn apply_remote(
        &self,
        hash: String,
        result: CachedResult,
        outputs: Vec<String>,
    ) -> anyhow::Result<Option<String>> {
        self.apply_remote_cache_results(hash, result, Some(outputs))
    }

    fn restore(&self, entries: Vec<CacheRestore>) -> anyhow::Result<Vec<Option<Vec<OutputFile>>>> {
        self.copy_files_from_cache_batch(entries)
    }

    fn put(
        &self,
        hash: String,
        terminal_output: String,
        outputs: Vec<String>,
        code: i16,
    ) -> anyhow::Result<CachedOutputs> {
        NxCache::put(self, hash, terminal_output, outputs, code)
    }
}

/// The self-hosted HTTP remote cache, which needs no JS
pub trait RemoteCache {
    fn retrieve(
        &self,
        hash: String,
        cache_directory: String,
    ) -> LocalBoxFuture<'static, napi::Result<Option<CachedResult>>>;
    fn store(
        &self,
        hash: String,
        cache_directory: String,
        terminal_output: String,
        code: u32,
    ) -> LocalBoxFuture<'static, napi::Result<bool>>;
}

pub type RemoteCacheSource = Box<dyn Fn() -> Rc<dyn RemoteCache>>;

/// On napi's multi-thread runtime, as packing and unpacking block
impl RemoteCache for Arc<HttpRemoteCache> {
    fn retrieve(
        &self,
        hash: String,
        cache_directory: String,
    ) -> LocalBoxFuture<'static, napi::Result<Option<CachedResult>>> {
        let http = Arc::clone(self);
        on_napi_runtime(
            async move { HttpRemoteCache::retrieve(&http, hash, cache_directory).await },
        )
    }

    fn store(
        &self,
        hash: String,
        cache_directory: String,
        terminal_output: String,
        code: u32,
    ) -> LocalBoxFuture<'static, napi::Result<bool>> {
        let http = Arc::clone(self);
        on_napi_runtime(async move {
            HttpRemoteCache::store(&http, hash, cache_directory, terminal_output, code).await
        })
    }
}

fn on_napi_runtime<T: Send + 'static>(
    work: impl std::future::Future<Output = napi::Result<T>> + Send + 'static,
) -> LocalBoxFuture<'static, napi::Result<T>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    napi::bindgen_prelude::spawn(async move {
        let _ = tx.send(work.await);
    });
    async move {
        rx.await.unwrap_or_else(|_| {
            Err(napi::Error::from_reason(
                "The remote cache call was dropped",
            ))
        })
    }
    .boxed_local()
}

/// Where local misses are fetched from and new entries uploaded to
#[derive(Clone)]
enum Remote {
    Http(Rc<dyn RemoteCache>),
    /// Through the host: Nx Cloud and the npm-package caches
    Js,
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> anyhow::Result<T> + Send + 'static,
) -> anyhow::Result<T> {
    tokio::task::spawn_blocking(work).await?
}

/// `tryAndRetry` on a blocking thread
async fn with_retries<T: Send + 'static>(
    work: impl Fn() -> anyhow::Result<T> + Send + Sync + 'static,
) -> anyhow::Result<T> {
    let work = Arc::new(work);
    retrying(|| {
        let attempt = Arc::clone(&work);
        blocking(move || attempt())
    })
    .await
}

/// `tryAndRetry`: six attempts, backing off over up to ~20 s
async fn retrying<T, E: std::fmt::Debug, F: std::future::Future<Output = Result<T, E>>>(
    mut attempt: impl FnMut() -> F,
) -> Result<T, E> {
    let base: f64 = rand::random_range(2.0..4.0);
    let mut attempts = 0;
    loop {
        attempts += 1;
        match attempt().await {
            Err(e) if attempts < 6 => {
                tracing::debug!("Retrying a cache operation: {e:?}");
                tokio::time::sleep(std::time::Duration::from_secs_f64(
                    0.015 * base.powi(attempts),
                ))
                .await;
            }
            done => return done,
        }
    }
}

/// Restores all in one call, or, if that fails, each on its own with
/// `copyFilesFromCache`'s retries
async fn restore_outputs(
    cache: &Arc<dyn LocalCache>,
    entries: Vec<CacheRestore>,
) -> anyhow::Result<Vec<Option<Vec<OutputFile>>>> {
    let copy = |e: &CacheRestore| CacheRestore {
        cached_result: e.cached_result.clone(),
        outputs: e.outputs.clone(),
    };
    let batch: Vec<CacheRestore> = entries.iter().map(copy).collect();
    let all = Arc::clone(cache);
    if let Ok(files) = blocking(move || all.restore(batch)).await {
        return Ok(files);
    }
    join_all(entries.into_iter().map(|entry| {
        let cache = Arc::clone(cache);
        with_retries(move || Ok(cache.restore(vec![copy(&entry)])?.pop().flatten()))
    }))
    .await
    .into_iter()
    .collect()
}

/// A cache hit, before its outputs are restored
struct CacheHit {
    code: i32,
    terminal_output: String,
    /// The entry to restore outputs from; remote hits come restored
    local: Option<CachedResult>,
}

pub struct Orchestrator {
    host: Rc<dyn Host>,
    graph: Arc<IndexedTaskGraph>,
    config: OrchestratorConfig,
    statics: Vec<TaskStatic>,
    tracker: Option<TaskInvocationTracker>,
    /// None where JS has no `RunningTasksService`
    rows: Option<Box<dyn TaskRows>>,
    estimates_source: Option<EstimatesSource>,
    cache: Arc<dyn LocalCache>,
    /// Without one, the HTTP cache is reached through the host
    http_cache_source: Option<RemoteCacheSource>,
    /// Without one, every task hashes through the host
    hashing: Option<Arc<dyn TaskHashing>>,
    task_envs: Arc<TaskEnvs>,
    /// run-commands' `envFile`s, for plans made here
    env_files: RefCell<DotEnvFiles>,
    /// The pruned full task graph's JSON, which every fork's message carries
    fork_task_graph: RefCell<Option<SharedJson>>,
    pid: u32,
    /// Batch workers not yet reaped, which cleanup kills
    batch_pids: LivePids,
    schedule: RefCell<TasksSchedule>,
    st: RefCell<State>,
    wake: Notify,
    stop: Notify,
}

/// Answers the schedule from what the host reported up front
struct StaticOracle<'a> {
    graph: &'a IndexedTaskGraph,
    statics: &'a [TaskStatic],
    rows: Option<&'a dyn TaskRows>,
    holds: &'a mut Vec<String>,
}

impl StaticOracle<'_> {
    fn of(&self, task: &OrchestratorTask) -> &TaskStatic {
        &self.statics[self.graph.idx(&task.id).expect("task in graph")]
    }
}

impl ScheduleOracle for StaticOracle<'_> {
    fn executor_name(&mut self, task: &OrchestratorTask) -> anyhow::Result<Option<String>> {
        self.of(task).executor_name.clone().map_err(|e| anyhow!(e))
    }

    fn batch_executor_info(
        &mut self,
        task: &OrchestratorTask,
    ) -> anyhow::Result<BatchExecutorInfo> {
        let (has_batch_implementation, prefer_batch) =
            self.of(task).batch_info.clone().map_err(|e| anyhow!(e))?;
        Ok(BatchExecutorInfo {
            has_batch_implementation,
            prefer_batch,
        })
    }

    fn has_ready_when_config(&mut self, task: &OrchestratorTask) -> anyhow::Result<bool> {
        Ok(self.of(task).has_ready_when_config)
    }

    fn readiness_elsewhere(&mut self, producer_id: &str) -> anyhow::Result<Option<TaskReadiness>> {
        Ok(self
            .rows
            .and_then(|rows| rows.readiness(producer_id).ok().flatten()))
    }

    fn on_readiness_hold(&mut self, producer_id: &str) -> anyhow::Result<()> {
        self.holds.push(producer_id.to_string());
        Ok(())
    }
}

pub(crate) fn panic_message(payload: &(dyn std::any::Any + Send)) -> String {
    payload
        .downcast_ref::<&str>()
        .map(|s| s.to_string())
        .or_else(|| payload.downcast_ref::<String>().cloned())
        .unwrap_or_else(|| "unknown panic".to_string())
}

impl Orchestrator {
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        host: Rc<dyn Host>,
        graph: Arc<IndexedTaskGraph>,
        config: OrchestratorConfig,
        statics: Vec<TaskStatic>,
        tracker: Option<TaskInvocationTracker>,
        rows: Option<Box<dyn TaskRows>>,
        estimates_source: Option<EstimatesSource>,
        cache: Arc<dyn LocalCache>,
        http_cache_source: Option<RemoteCacheSource>,
        hashing: Option<Arc<dyn TaskHashing>>,
    ) -> Rc<Self> {
        let schedule = TasksSchedule::new(Arc::clone(&graph), config.probed_producers.clone());
        let task_envs = TaskEnvs::new(config.workspace_root.clone(), config.process_env.clone());
        let env_files = RefCell::new(DotEnvFiles::new(&config.process_env.0));
        Rc::new(Self {
            host,
            st: RefCell::new(State {
                hashes: statics.iter().map(|s| s.hash.clone()).collect(),
                ..Default::default()
            }),
            schedule: RefCell::new(schedule),
            graph,
            config,
            statics,
            tracker,
            rows,
            estimates_source,
            cache,
            http_cache_source,
            hashing,
            task_envs: Arc::new(task_envs),
            env_files,
            fork_task_graph: RefCell::default(),
            pid: std::process::id(),
            batch_pids: LivePids::default(),
            wake: Notify::new(),
            stop: Notify::new(),
        })
    }

    fn st(&self) -> RefMut<'_, State> {
        self.st.borrow_mut()
    }

    fn live_pids(&self) -> &LivePids {
        &self.config.live_pids
    }

    fn calls(&self) -> HostCalls<'_> {
        HostCalls(&*self.host)
    }

    fn id(&self, idx: TaskIdx) -> String {
        self.graph.id(idx).to_string()
    }

    fn ids(&self, idxs: &[TaskIdx]) -> Vec<String> {
        idxs.iter().map(|&i| self.id(i)).collect()
    }

    /// The pid half of `registerTaskProcessStart`
    async fn task_process_started(&self, id: &str, pid: u32) -> anyhow::Result<()> {
        if self.config.notify_task_pids
            && self
                .graph
                .idx(id)
                .is_some_and(|t| !self.statics[t].ultracache_off)
        {
            self.calls().task_process_started(id, pid).await?;
        }
        Ok(())
    }

    pub fn task_idx(&self, id: &str) -> anyhow::Result<TaskIdx> {
        self.graph
            .idx(id)
            .ok_or_else(|| anyhow!("Task \"{}\" is not in the task graph", id))
    }

    pub fn set_hash(&self, idx: TaskIdx, hash: Option<String>) {
        self.st().hashes[idx] = hash;
    }

    fn hash(&self, idx: TaskIdx) -> Option<String> {
        self.st.borrow().hashes[idx].clone()
    }

    fn is_completed(&self, idx: TaskIdx) -> bool {
        self.st.borrow().completed.contains_key(&idx)
    }

    /// Spawned so it runs whether or not anything awaits it, like a promise.
    /// A panic stops the run, and `run()` rejects with it.
    pub(crate) fn spawn<T: 'static>(
        self: &Rc<Self>,
        f: impl std::future::Future<Output = T> + 'static,
    ) -> tokio::task::JoinHandle<Result<T, String>> {
        let this = Rc::clone(self);
        tokio::task::spawn_local(async move {
            std::panic::AssertUnwindSafe(f)
                .catch_unwind()
                .await
                .map_err(|payload| {
                    let message = panic_message(&*payload);
                    this.record_panic(&message);
                    message
                })
        })
    }

    /// `spawn`, awaitable many times; awaiters re-panic with the message
    fn shared<T: Clone + 'static>(
        self: &Rc<Self>,
        f: impl std::future::Future<Output = T> + 'static,
    ) -> Shared<LocalBoxFuture<'static, T>> {
        let handle = self.spawn(f);
        async move {
            match handle.await {
                Ok(Ok(value)) => value,
                Ok(Err(message)) => panic!("{message}"),
                Err(e) => panic!("{e}"),
            }
        }
        .boxed_local()
        .shared()
    }

    pub(crate) fn record_panic(&self, message: &str) {
        self.st().panic.get_or_insert_with(|| message.to_string());
        self.request_stop();
    }

    /// Resolves once an in-flight batch has reported its results
    pub async fn running_batch_done(&self) {
        let batch = self.st.borrow().running_batch.clone();
        if let Some(batch) = batch {
            batch.await;
        }
    }

    /// The first panic in the run, if any
    pub fn panic(&self) -> Option<String> {
        self.st.borrow().panic.clone()
    }

    pub fn stop_requested(&self) -> bool {
        self.st.borrow().stop_requested
    }

    /// The statuses `run()` resolves to, in completion order
    pub fn completed_tasks(&self) -> Vec<(String, TaskStatus)> {
        let st = self.st.borrow();
        st.completed_order
            .iter()
            .map(|&i| (self.id(i), st.completed[&i]))
            .collect()
    }

    fn batch_mode(&self) -> BatchMode {
        let env = std::env::var("NX_BATCH_MODE").ok();
        BatchMode {
            option: self.config.batch_option,
            env_enabled: env.as_deref() == Some("true"),
            env_disabled: env.as_deref() == Some("false"),
        }
    }

    /// `tasksSchedule.scheduleNextTasks()`, then logging any readiness holds
    async fn schedule_next_tasks(&self) -> anyhow::Result<()> {
        let holds = {
            let mut holds = std::mem::take(&mut self.st().readiness_holds);
            let mut oracle = StaticOracle {
                graph: &self.graph,
                statics: &self.statics,
                rows: self.rows.as_deref(),
                holds: &mut holds,
            };
            self.schedule
                .borrow_mut()
                .schedule_next_tasks(self.batch_mode(), &mut oracle)?;
            holds
        };
        if !holds.is_empty() {
            self.log_readiness_holds(&holds).await?;
        }
        Ok(())
    }

    // region init / run

    pub async fn init(self: &Rc<Self>) -> anyhow::Result<()> {
        if let Some(tracker) = &self.tracker {
            tracker.cleanup_stale()?;
        }
        let calls = self.calls();
        // `init` is polled first, so JS works on it while the query runs
        let (data, estimates) =
            futures::join!(calls.init(), async { self.estimated_task_timings() });
        let data = data?;
        let remote = data
            .remote_cache
            .map(|kind| match (kind, &self.http_cache_source) {
                (RemoteCacheKind::Http, Some(source)) => Remote::Http(source()),
                _ => Remote::Js,
            });
        {
            let mut st = self.st();
            st.remote = remote;
            st.daemon = data.daemon;
        }
        self.schedule
            .borrow_mut()
            .init(estimates?, data.project_dependencies);
        self.schedule_next_tasks().await?;
        if self.config.tui_enabled {
            let timings = self.schedule.borrow().estimated_task_timings().clone();
            self.calls().set_estimated_task_timings(&timings).await?;
        }
        Ok(())
    }

    fn estimated_task_timings(&self) -> anyhow::Result<HashMap<String, f64>> {
        let Some(source) = &self.estimates_source else {
            return Ok(HashMap::new());
        };
        source(
            self.graph
                .tasks
                .iter()
                .map(|t| TaskTarget {
                    project: t.project.clone(),
                    target: t.target.clone(),
                    configuration: t.configuration.clone(),
                })
                .collect(),
        )
    }

    /// `run()` after `init()`, up to cleanup. The caller races it with a stop.
    pub async fn run_loops(
        self: &Rc<Self>,
        discrete: usize,
        continuous: usize,
    ) -> anyhow::Result<()> {
        self.st().overflow_group_start = discrete + continuous;
        if let Some(life_cycles) = &self.config.life_cycles {
            life_cycles.start_run(&self.graph, discrete);
        }
        self.calls()
            .performance_mark("task-execution:start")
            .await?;
        let this = Rc::clone(self);
        let coordinator = self.spawn(async move {
            this.execute_coordinator_loop(this.config.do_not_skip_cache, discrete)
                .await
        });
        let continuous_loops = (0..continuous).map(|_| {
            let this = Rc::clone(self);
            self.spawn(async move { this.execute_continuous_task_loop(continuous).await })
        });
        // As `Promise.all`, the first error ends the wait and the rest run on
        let loops = std::iter::once(coordinator)
            .chain(continuous_loops)
            .map(|handle| async move {
                match handle.await {
                    Ok(Ok(result)) => result,
                    Ok(Err(panic)) => panic!("{panic}"),
                    Err(e) => Err(e.into()),
                }
            });
        futures::future::try_join_all(loops).await?;
        Ok(())
    }

    pub async fn finish(self: &Rc<Self>) -> anyhow::Result<()> {
        self.calls().performance_mark("task-execution:end").await?;
        if !self.stop_requested() {
            self.calls().finish_run().await?;
        }
        Ok(())
    }

    // endregion

    // region coordinator

    async fn execute_coordinator_loop(
        self: &Rc<Self>,
        do_not_skip_cache: bool,
        parallelism: usize,
    ) -> anyhow::Result<()> {
        loop {
            if self.stop_requested() {
                break;
            }
            // On bail, start nothing new but let running tasks finish
            if self.st.borrow().bailed {
                let pending: Vec<SharedUnit> =
                    self.st.borrow().pending_workers.values().cloned().collect();
                join_all(pending).await;
                if self.stop_requested() {
                    break;
                }
                for idx in 0..self.graph.len() {
                    if !self.graph.tasks[idx].continuous && !self.is_completed(idx) {
                        self.record_completed(idx, TaskStatus::Skipped);
                        if self.config.tui_enabled {
                            self.calls()
                                .set_task_status(&self.id(idx), TaskStatus::Skipped, None)
                                .await?;
                        }
                    }
                }
                break;
            }

            self.schedule_after_readiness().await?;

            // 1. Hash before processing, so the cache lookup below sees hashes
            let unhashed = self.batch_hashable_tasks();
            if !unhashed.is_empty() {
                self.st().hash_requested.extend(unhashed.iter().copied());
                self.hash_tasks(&unhashed, false).await?;
            }

            // 2. Bulk-resolve cache hits before processing
            if do_not_skip_cache {
                if self.resolve_cached_tasks_bulk().await? {
                    continue;
                }
                if self.has_unresolved_cacheable_task() {
                    continue;
                }
            }

            // 3. Process the remaining scheduled tasks. Ones scheduled while
            // awaiting the steps above go back to step 1, or each hashes alone.
            if !self.batch_hashable_tasks().is_empty() {
                continue;
            }
            self.process_all_scheduled_tasks();

            // 4. Batches
            let batch = self.next_batch();
            if let Some(batch) = batch {
                let group_id = self.close_group();
                let (batch_done, running_batch) = gate();
                self.st().running_batch = Some(running_batch);
                let result = self
                    .apply_from_cache_or_run_batch(do_not_skip_cache, batch, group_id)
                    .await;
                self.st().running_batch = None;
                drop(batch_done);
                self.open_group(group_id);
                result?;
                continue;
            }

            if self.st.borrow().bailed {
                continue;
            }

            // 5. Dispatch cache misses as individual workers
            while {
                let st = self.st.borrow();
                st.pending_workers.len() - st.finishing_workers < parallelism
            } {
                let next = {
                    let graph = &self.graph;
                    let discrete = |t: TaskIdx| !graph.tasks[t].continuous;
                    self.schedule.borrow_mut().next_task(Some(&discrete))
                };
                let Some(task) = next else { break };
                let group_id = self.close_group();
                // Its slot frees at exit only if completing it can't change what
                // starts next (no dependents, no bail) and tasks overlap anyway
                let may_free_early = parallelism > 1
                    && !self.config.bail
                    && self.graph.reverse_deps[task].is_empty();
                // Read as it's dispatched: the schedule empties while it awaits
                let is_last_task = self.is_last_task();
                self.dispatch_discrete_worker(
                    do_not_skip_cache,
                    task,
                    group_id,
                    may_free_early,
                    is_last_task,
                );
            }

            // 6. Nothing left to dispatch and nothing in flight
            if !self.schedule.borrow().has_tasks() && self.st.borrow().pending_workers.is_empty() {
                break;
            }

            // 7. Wait for a worker to finish
            if self.st.borrow().readiness_settled {
                continue;
            }
            self.wait_for_tasks().await;
        }
        Ok(())
    }

    pub fn next_batch(&self) -> Option<BatchGraph> {
        self.schedule
            .borrow_mut()
            .next_batch()
            .map(BatchGraph::from_scheduled)
    }

    pub fn to_native_batch(
        &self,
        batch: &BatchGraph,
    ) -> super::schedule_napi::NativeScheduledBatch {
        let ids = |idxs: &[TaskIdx]| idxs.iter().map(|&i| self.id(i)).collect();
        super::schedule_napi::NativeScheduledBatch {
            id: batch.id.clone(),
            executor_name: batch.executor_name.clone(),
            task_ids: ids(&batch.tasks),
            dependencies: batch.dependencies.clone(),
            continuous_dependencies: batch.continuous_dependencies.clone(),
            roots: ids(&batch.roots),
        }
    }

    async fn wait_for_tasks(&self) {
        self.wake.notified().await;
    }

    fn release_threads(&self) {
        self.wake.notify_waiters();
    }

    /// Scheduled tasks with no hash yet whose dependencies have all completed
    fn batch_hashable_tasks(&self) -> Vec<TaskIdx> {
        let schedule = self.schedule.borrow();
        let st = self.st.borrow();
        schedule
            .scheduled_tasks()
            .iter()
            .copied()
            .filter(|&t| {
                st.hashes[t].is_none()
                    && !st.hash_requested.contains(&t)
                    && self.graph.dep_idx[t]
                        .iter()
                        .all(|d| st.completed.contains_key(d))
            })
            .collect()
    }

    fn has_unresolved_cacheable_task(&self) -> bool {
        let schedule = self.schedule.borrow();
        let st = self.st.borrow();
        schedule.scheduled_tasks().iter().any(|&t| {
            let task = &self.graph.tasks[t];
            !task.continuous
                && task.cache
                && st.hashes[t]
                    .as_ref()
                    .is_none_or(|h| !st.cache_missed_hashes.contains(h))
        })
    }

    /// A verdict releases tasks the schedule has not admitted yet
    async fn schedule_after_readiness(&self) -> anyhow::Result<()> {
        let settled = std::mem::take(&mut self.st().readiness_settled);
        if settled {
            self.schedule_next_tasks_and_release_threads().await?;
        }
        Ok(())
    }

    // endregion

    // region processing

    async fn hash_tasks(&self, tasks: &[TaskIdx], rehash: bool) -> anyhow::Result<()> {
        let start = now_ms();
        let hashed = self.hash_tasks_in_js_or_rust(tasks, rehash).await;
        if let Some(life_cycles) = &self.config.life_cycles {
            life_cycles.hashed(start, now_ms());
        }
        hashed
    }

    /// The life cycles' `setTaskReadiness`
    pub(super) async fn set_task_readiness(
        &self,
        id: &str,
        status: TaskReadiness,
    ) -> anyhow::Result<()> {
        if let (Some(life_cycles), TaskReadiness::Ready) = (&self.config.life_cycles, status) {
            life_cycles.set_task_ready(id);
        }
        self.calls().set_task_readiness(id, status).await
    }

    async fn hash_tasks_in_js_or_rust(
        &self,
        tasks: &[TaskIdx],
        rehash: bool,
    ) -> anyhow::Result<()> {
        let (rust, js): (Vec<TaskIdx>, Vec<TaskIdx>) = tasks
            .iter()
            .partition(|&&t| self.hashing.is_some() && self.statics[t].command_hash.is_some());
        let in_js = async {
            if js.is_empty() {
                return Ok(());
            }
            let hashes = self.calls().hash_tasks(&self.ids(&js), rehash).await?;
            let mut st = self.st();
            for &t in &js {
                st.hashes[t] = hashes.get(self.graph.id(t)).cloned();
            }
            Ok(())
        };
        let (in_js, in_rust) = futures::join!(in_js, self.hash_in_rust(&rust, rehash));
        in_js.and(in_rust)
    }

    /// JS takes the results; planning and hashing run here
    async fn hash_in_rust(&self, tasks: &[TaskIdx], rehash: bool) -> anyhow::Result<()> {
        let to_hash: Vec<TaskIdx> = {
            let st = self.st.borrow();
            tasks
                .iter()
                .copied()
                .filter(|&t| rehash || st.hashes[t].is_none())
                .collect()
        };
        let Some(hashing) = self.hashing.clone().filter(|_| !to_hash.is_empty()) else {
            return Ok(());
        };
        self.load_task_envs(&to_hash).await;
        // As `getTaskSpecificEnv` throws out of JS's coordinator loop
        let envs = to_hash
            .iter()
            .map(|&t| self.task_env(t).map_err(|e| anyhow!(e)))
            .collect::<anyhow::Result<Vec<_>>>()?;
        let ids = self.ids(&to_hash);
        let collect_inputs = self.config.collect_task_inputs;
        let mut partial = blocking(move || {
            let envs = ids
                .iter()
                .cloned()
                .zip(envs.iter().map(|e| e.to_map()))
                .collect();
            hashing.hash(ids, envs, collect_inputs)
        })
        .await?;
        let mut inputs = vec![];
        let hashed = to_hash
            .iter()
            .map(|&t| {
                let id = self.graph.id(t);
                let hash = partial
                    .remove(id)
                    .ok_or_else(|| anyhow!("The native hasher returned no hash for {id}"))?;
                let command = self.statics[t].command_hash.clone().unwrap_or_default();
                if let Some(task_inputs) = hash.inputs {
                    inputs.push(TaskInputInfo {
                        task_id: id.to_string(),
                        inputs: task_inputs,
                    });
                }
                Ok(HashedTask {
                    task_id: id.to_string(),
                    // `createHashDetails`
                    value: hash_array(vec![Some(hash.value), Some(command.clone())]),
                    command,
                    details: hash.details,
                })
            })
            .collect::<anyhow::Result<Vec<_>>>()?;
        self.calls().set_task_hashes(&hashed).await?;
        for info in inputs {
            self.host.task_inputs(info).await?;
        }
        let mut st = self.st();
        for (&t, hashed) in to_hash.iter().zip(hashed) {
            st.hashes[t] = Some(hashed.value);
        }
        Ok(())
    }

    pub fn process_all_scheduled_tasks(self: &Rc<Self>) {
        let scheduled = self.schedule.borrow().scheduled_tasks().to_vec();
        self.process_tasks(&scheduled);
    }

    pub fn process_tasks(self: &Rc<Self>, tasks: &[TaskIdx]) {
        let pending: Vec<TaskIdx> = {
            let st = self.st.borrow();
            let mut seen = HashSet::new();
            tasks
                .iter()
                .copied()
                .filter(|t| !st.processed.contains_key(t) && seen.insert(*t))
                .collect()
        };
        if pending.is_empty() {
            return;
        }
        let this = Rc::clone(self);
        let tasks = pending.clone();
        // `Shared` clones its output for each awaiter, so the map goes in an Rc
        let batch = self.shared(async move {
            this.load_task_envs(&tasks).await;
            // JS's `processTask` would expand a failed env forever
            let ids: Vec<String> = tasks
                .iter()
                .filter(|&&t| this.task_env(t).is_ok())
                .map(|&t| this.id(t))
                .collect();
            if ids.is_empty() {
                return Ok(Rc::default());
            }
            let processed = this.calls().process_tasks(&ids).await;
            processed.map(Rc::new).map_err(|e| e.to_string())
        });
        for idx in pending {
            let this = Rc::clone(self);
            let batch = batch.clone();
            let processed = self.shared(async move {
                let processed = batch
                    .await?
                    .get(this.graph.id(idx))
                    .cloned()
                    .unwrap_or_default();
                // `processTask` reads the env before it hashes
                this.task_env(idx)?;
                if let Some(error) = processed.error {
                    return Err(error);
                }
                this.set_hash(idx, processed.hash.clone());
                Ok(processed.hash)
            });
            self.st().processed.insert(idx, processed);
        }
    }

    /// What picks the task's dotenv files
    fn dotenv_target(&self, task: TaskIdx) -> DotEnvTarget {
        let t = &self.graph.tasks[task];
        let (target, non_atomized_target) = self.statics[task]
            .env_owner_target
            .clone()
            .unwrap_or_else(|| (t.target.clone(), None));
        DotEnvTarget {
            project_root: t.project_root.clone(),
            target,
            non_atomized_target,
            configuration: t.configuration.clone(),
        }
    }

    /// Reads the env of each task that has none yet, off this thread
    async fn load_task_envs(&self, tasks: &[TaskIdx]) {
        let missing: Vec<(TaskIdx, DotEnvTarget)> = {
            let st = self.st.borrow();
            tasks
                .iter()
                .filter(|t| !st.task_envs.contains_key(t))
                .map(|&t| (t, self.dotenv_target(t)))
                .collect()
        };
        if missing.is_empty() {
            return;
        }
        let order: Vec<TaskIdx> = missing.iter().map(|(t, _)| *t).collect();
        let envs = Arc::clone(&self.task_envs);
        let read = blocking(move || {
            Ok(missing
                .into_iter()
                .map(|(_, target)| {
                    envs.task_env(&target)
                        .map(Arc::new)
                        .map_err(|e| e.to_string())
                })
                .collect::<Vec<_>>())
        })
        .await;
        let mut st = self.st();
        match read {
            Ok(read) => {
                for (t, env) in order.into_iter().zip(read) {
                    st.task_envs.entry(t).or_insert(env);
                }
            }
            Err(e) => {
                for t in order {
                    st.task_envs.entry(t).or_insert_with(|| Err(e.to_string()));
                }
            }
        }
    }

    /// A task's env, once `load_task_envs` read it
    fn task_env(&self, task: TaskIdx) -> Result<Arc<TaskEnv>, String> {
        self.st
            .borrow()
            .task_envs
            .get(&task)
            .cloned()
            .unwrap_or_else(|| Err(format!("No env was read for {}", self.graph.id(task))))
    }

    /// The task's plan, with `extra_env` added, and the command it logs first
    async fn plan_in_rust(
        self: &Rc<Self>,
        task: TaskIdx,
        extra_env: &HashMap<String, String>,
    ) -> (TaskPlan, Option<String>) {
        let executor = self.statics[task].executor_name.as_ref();
        if executor.is_ok_and(|e| e.as_deref() == Some("nx:noop")) {
            return (TaskPlan::Noop, None);
        }
        match self.plan_run_commands(task, extra_env) {
            Some(planned) => planned,
            None => self.plan_fork(task, extra_env).await,
        }
    }

    /// The fork `runTask` makes, or `forkProcessLegacy`'s under
    /// `NX_NATIVE_COMMAND_RUNNER=false`, and the command it logs first
    async fn plan_fork(
        self: &Rc<Self>,
        task: TaskIdx,
        extra_env: &HashMap<String, String>,
    ) -> (TaskPlan, Option<String>) {
        let id = self.id(task);
        let t = &self.graph.tasks[task];
        // `createTask` already threw for a task without an executor
        let Some(json) = self.statics[task].fork_message.as_deref() else {
            let reason = "JSON cannot carry its overrides to a forked process";
            return cannot_run(&id, reason);
        };
        let Some(message) = json.strip_suffix('}') else {
            return cannot_run(&id, "its fork message is not a JSON object");
        };
        let output_path = match self.direct_output_path(task) {
            Some(None) => return cannot_run(&id, "it has no hash to name its output file"),
            path => path.flatten(),
        };
        let output = output_path
            .as_deref()
            .map(|path| self.output_path(task, path));
        let mut env = match self.planned_env(task, extra_env, output.as_ref()) {
            Ok(env) => env,
            Err(e) => return thrown(e),
        };
        let stream_output = self.statics[task].stream_output;
        let tui = self.config.tui_enabled;
        // `forkProcess`'s pty choice, with `runTaskInForkedProcess`'
        // `disablePseudoTerminal`
        let pty = self.config.pty_supported
            && (tui || (self.config.initiating_project.is_some() && !t.continuous))
            && (tui || (stream_output && self.prefixed_project(task).is_none()));
        let printed = match pty || stream_output {
            true => match printable_command(t, json) {
                Some(command) => Some(command),
                None => return cannot_run(&id, UNPARSED_NOT_SPREAD),
            },
            false => None,
        };
        let graph = match self.fork_task_graph().await {
            Ok(graph) => graph,
            Err(e) => return thrown(e),
        };
        env.insert("NX_FORKED_TASK_EXECUTOR".into(), "true".into());
        let (command_label, logged) = match pty {
            true => (printed.map(|c| format!("nx {c}")), None),
            false => (None, printed),
        };
        let plan = TaskPlan::Fork(ForkPlan {
            argv: self.config.fork_argv.clone(),
            cwd: self.config.fork_cwd.clone(),
            env,
            message: format!("{message},\"taskGraph\":{graph}}}"),
            stream_output,
            pty,
            command_label,
            prefix: self.prefixed_project(task),
            output_path,
        });
        (plan, logged)
    }

    /// `temporaryOutputPath`, where a fork `forkProcessLegacy` gives no pipes
    /// writes its output; `Some(None)` when it has no hash to name it by
    fn direct_output_path(&self, task: TaskIdx) -> Option<Option<String>> {
        let direct = self.statics[task].direct_output
            && self.process_env_is("NX_NATIVE_COMMAND_RUNNER", "false");
        direct.then(|| {
            let hash = self.st.borrow().hashes[task].clone()?;
            Some(self.cache.task_outputs_path(&hash))
        })
    }

    fn output_path<'a>(&self, task: TaskIdx, path: &'a str) -> OutputPath<'a> {
        OutputPath {
            path,
            stream_output: self.statics[task].stream_output,
            capture_stderr: self.config.capture_stderr,
        }
    }

    /// `prefixedProject`: the project `NX_PREFIX_OUTPUT` starts streamed lines with
    fn prefixed_project(&self, task: TaskIdx) -> Option<String> {
        (self.statics[task].stream_output
            && self.process_env_is("NX_PREFIX_OUTPUT", "true")
            && !self.config.tui_enabled)
            .then(|| self.graph.tasks[task].project.clone())
    }

    /// `forkTaskGraph`, asked once
    fn fork_task_graph(self: &Rc<Self>) -> SharedJson {
        if let Some(graph) = self.fork_task_graph.borrow().clone() {
            return graph;
        }
        let this = Rc::clone(self);
        let graph = self.shared(async move {
            this.calls()
                .fork_task_graph()
                .await
                .map(Rc::new)
                .map_err(|e| e.to_string())
        });
        *self.fork_task_graph.borrow_mut() = Some(graph.clone());
        graph
    }

    fn process_env_is(&self, key: &str, value: &str) -> bool {
        read_env(&self.config.process_env.0, key, cfg!(windows))
            .ok()
            .flatten()
            .is_some_and(|v| v == value)
    }

    /// The env `runTask` starts a task with, which pipes its output while
    /// the native command runner is on
    fn planned_env(
        &self,
        task: TaskIdx,
        extra_env: &HashMap<String, String>,
        output: Option<&OutputPath>,
    ) -> Result<HashMap<String, String>, String> {
        let hash = self.st.borrow().hashes[task].clone();
        let task_env = self.task_env(task)?;
        let root = self.config.workspace_root.to_string_lossy();
        let mut env = child_env(
            &task_env,
            &self.graph.tasks[task],
            hash.as_deref(),
            &root,
            !self.config.do_not_skip_cache,
            &self.config.process_env,
            output,
        );
        env.extend(extra_env.clone());
        Ok(env)
    }

    /// What `runTask` runs or throws for a run-commands task, and the
    /// command it logs first. None for any other task, or one forked through
    /// run-executor under `NX_RUN_COMMANDS_DIRECTLY=false`, as `runTask`
    /// forks it.
    fn plan_run_commands(
        &self,
        task: TaskIdx,
        extra_env: &HashMap<String, String>,
    ) -> Option<(TaskPlan, Option<String>)> {
        if self.process_env_is("NX_RUN_COMMANDS_DIRECTLY", "false") {
            return None;
        }
        let id = self.id(task);
        let Some(input) = self.statics[task].run_commands_options.as_deref() else {
            let run_commands = &self.statics[task].executor_name;
            return (run_commands
                .as_ref()
                .is_ok_and(|e| e.as_deref() == Some("nx:run-commands")))
            .then(|| cannot_run(&id, "JSON cannot carry its options exactly"));
        };
        let base_env = match self.planned_env(task, extra_env, None) {
            Ok(env) => env,
            Err(e) => return Some(thrown(e)),
        };
        let verbose = self.process_env_is("NX_VERBOSE_LOGGING", "true");
        let options = match run_commands_options(input, verbose) {
            Ok(options) => options,
            // Before the command is logged
            Err(PlanError::Thrown { error, warnings }) => {
                let plan = TaskPlan::Thrown {
                    error,
                    warnings,
                    cause: None,
                };
                return Some((plan, None));
            }
            Err(PlanError::Unread(reason)) => return Some(cannot_run(&id, &reason)),
        };
        let logged = match self.statics[task].stream_output {
            true => match printable_command(&self.graph.tasks[task], input) {
                Some(command) => Some(command),
                None => return Some(cannot_run(&id, UNPARSED_NOT_SPREAD)),
            },
            false => None,
        };
        let mut dotenv = self.env_files.borrow_mut();
        let planned = plan_plain_commands(
            &options,
            &mut PlanContext {
                task_id: &id,
                root: &self.config.workspace_root.to_string_lossy(),
                base_env,
                exec_path: &self.config.exec_path,
                color_supported: self.config.color_supported,
                dotenv: &mut dotenv,
                windows: cfg!(windows),
            },
        );
        let mut plan = match planned {
            Ok(plan) => plan,
            Err(PlanError::Thrown { error, warnings }) => {
                let plan = TaskPlan::Thrown {
                    error,
                    warnings,
                    cause: None,
                };
                return Some((plan, logged));
            }
            Err(PlanError::Unread(reason)) => return Some(cannot_run(&id, &reason)),
        };
        plan.stream_output = self.statics[task].stream_output;
        plan.prefix = self.prefixed_project(task);
        Some((TaskPlan::Commands(plan), logged))
    }

    /// Run-commands' warnings, which `runTask` logs without the TUI
    fn logged_warnings(&self, plan: &TaskPlan) -> Vec<String> {
        match plan {
            TaskPlan::Commands(CommandsPlan { warnings, .. })
            | TaskPlan::Thrown { warnings, .. }
                if !self.config.tui_enabled =>
            {
                warnings.clone()
            }
            _ => vec![],
        }
    }

    /// Awaits a task's `processTask`, if it was processed
    async fn processed(&self, idx: TaskIdx) -> anyhow::Result<()> {
        let processed = self.st.borrow().processed.get(&idx).cloned();
        if let Some(processed) = processed {
            processed.await.map_err(|e| anyhow!(e))?;
        }
        Ok(())
    }

    fn detect_task_invocation_loop(&self, idx: TaskIdx) -> Option<Vec<String>> {
        let tracker = self.tracker.as_ref()?;
        if self.st.borrow().registered_invocations.contains(&idx) {
            return None;
        }
        // Loop detection is diagnostic only; a DB failure must not fail the run
        let chain = tracker
            .register_task(
                self.pid,
                self.id(idx),
                self.statics[idx].overrides_hash.clone(),
            )
            .ok()?;
        match chain {
            None => {
                self.st().registered_invocations.insert(idx);
                None
            }
            Some(chain) => Some(chain.into_iter().map(|r| r.task_id).collect()),
        }
    }

    async fn check_task_invocation_loop(&self, idx: TaskIdx) -> anyhow::Result<()> {
        if let Some(chain) = self.detect_task_invocation_loop(idx) {
            self.calls()
                .report_invocation_loop(&chain, &self.graph.tasks[idx])
                .await?;
        }
        Ok(())
    }

    fn release_task_invocation(&self, idx: TaskIdx) {
        if !self.st().registered_invocations.remove(&idx) {
            return;
        }
        if let Some(tracker) = &self.tracker {
            // Diagnostic only, like registration. A leftover row is swept as stale.
            let _ = tracker.unregister_task(self.pid, self.id(idx));
        }
    }

    // endregion

    // region cache

    fn should_cache_task_result(&self, idx: TaskIdx, code: i32) -> bool {
        self.graph.tasks[idx].cache && (self.config.cache_failures || code == 0)
    }

    async fn fetch_cache_hits(
        &self,
        tasks: &[TaskIdx],
    ) -> anyhow::Result<Vec<(TaskIdx, CacheHit)>> {
        let to_query: Vec<TaskIdx> = {
            let st = self.st.borrow();
            tasks
                .iter()
                .copied()
                .filter(|&t| {
                    st.hashes[t]
                        .as_ref()
                        .is_some_and(|h| !st.cache_missed_hashes.contains(h))
                })
                .collect()
        };
        if to_query.is_empty() {
            return Ok(vec![]);
        }
        let hashes: Vec<String> = to_query
            .iter()
            .map(|&t| self.hash(t).expect("queried tasks have hashes"))
            .collect();
        let cache = Arc::clone(&self.cache);
        let entries = blocking(move || cache.get_batch(hashes)).await?;
        let mut found: HashMap<TaskIdx, CacheHit> = HashMap::new();
        let mut misses = vec![];
        for (&t, entry) in to_query.iter().zip(entries) {
            match entry {
                Some(mut entry) => {
                    let hit = CacheHit {
                        code: entry.code.into(),
                        terminal_output: entry.terminal_output.take().unwrap_or_default(),
                        local: Some(entry),
                    };
                    found.insert(t, hit);
                }
                None => misses.push(t),
            }
        }
        let remote = self.st.borrow().remote.clone();
        match remote {
            _ if misses.is_empty() => {}
            Some(Remote::Http(http)) => found.extend(self.http_cache_hits(&*http, &misses).await?),
            Some(Remote::Js) => {
                for hit in self
                    .calls()
                    .remote_cache_get_batch(&self.ids(&misses))
                    .await?
                {
                    let t = self.graph.idx(&hit.task_id).ok_or_else(|| {
                        anyhow!("Unknown task {} from the remote cache", hit.task_id)
                    })?;
                    let hit = CacheHit {
                        code: hit.code,
                        terminal_output: hit.terminal_output,
                        local: None,
                    };
                    found.insert(t, hit);
                }
            }
            None => {}
        }
        let mut hits = vec![];
        for t in to_query {
            match found.remove(&t) {
                // Replay a cached result only under the condition it was cached under
                Some(hit) if self.should_cache_task_result(t, hit.code) => hits.push((t, hit)),
                _ => {
                    let hash = self.hash(t).expect("queried tasks have hashes");
                    self.st().cache_missed_hashes.insert(hash);
                }
            }
        }
        Ok(hits)
    }

    /// Restores the hits' outputs. `start`: the group to fire `scheduleTask`
    /// (for `schedule`) and `startTasks` in first, in the same round trip
    async fn finalize_cache_hits(
        &self,
        mut hits: Vec<(TaskIdx, CacheHit)>,
        start: Option<(usize, &[TaskIdx])>,
    ) -> anyhow::Result<Vec<TaskResult>> {
        let daemon = self.st.borrow().daemon;
        let checks: Vec<usize> = (0..hits.len())
            .filter(|&i| hits[i].1.local.is_some() && self.statics[hits[i].0].has_outputs)
            .collect();
        let matches = if start.is_some() || (daemon && !checks.is_empty()) {
            let check: Vec<String> = if daemon {
                checks.iter().map(|&i| self.id(hits[i].0)).collect()
            } else {
                vec![]
            };
            let hit_ids: Vec<String> = hits.iter().map(|(t, _)| self.id(*t)).collect();
            let start = start.map(|(group_id, schedule)| {
                let hit_idxs: Vec<TaskIdx> = hits.iter().map(|(t, _)| *t).collect();
                let now = self.start_life_cycle_tasks(&hit_idxs, group_id);
                (group_id, self.ids(schedule), now)
            });
            self.calls()
                .start_cache_hits(
                    &hit_ids,
                    start.as_ref().map(|(g, s, now)| (*g, s.as_slice(), *now)),
                    &check,
                )
                .await?
        } else {
            None
        };
        // Copied unless the daemon says they are on disk already
        let copies: Vec<usize> = checks
            .iter()
            .enumerate()
            .filter(|(j, _)| !matches.as_ref().is_some_and(|m| m.get(*j) == Some(&true)))
            .map(|(_, &i)| i)
            .collect();
        if !copies.is_empty() {
            let entries: Vec<CacheRestore> = copies
                .iter()
                .map(|&i| CacheRestore {
                    cached_result: hits[i].1.local.take().expect("checked hits are local"),
                    outputs: self.graph.tasks[hits[i].0].outputs.clone(),
                })
                .collect();
            let files = restore_outputs(&self.cache, entries).await?;
            if daemon {
                let mut st = self.st();
                for (&i, files) in copies.iter().zip(files) {
                    if let Some(files) = files {
                        st.output_files.insert(hits[i].0, files);
                    }
                }
            }
        }
        let copied: HashSet<usize> = copies.into_iter().collect();
        Ok(hits
            .into_iter()
            .enumerate()
            .map(|(i, (t, hit))| TaskResult {
                task_id: self.id(t),
                // A replayed failure reports as a failure, so it counts as a failed run
                status: if hit.code != 0 {
                    TaskStatus::Failure
                } else if copied.contains(&i) {
                    TaskStatus::LocalCache
                } else if hit.local.is_none() {
                    TaskStatus::RemoteCache
                } else {
                    TaskStatus::LocalCacheKeptExisting
                },
                code: hit.code,
                terminal_output: Some(hit.terminal_output),
            })
            .collect())
    }

    /// Peeks at the scheduled tasks and resolves the cacheable ones that hit
    async fn resolve_cached_tasks_bulk(self: &Rc<Self>) -> anyhow::Result<bool> {
        let candidates: Vec<TaskIdx> = {
            let schedule = self.schedule.borrow();
            let st = self.st.borrow();
            schedule
                .scheduled_tasks()
                .iter()
                .copied()
                .filter(|&t| {
                    let task = &self.graph.tasks[t];
                    st.hashes[t]
                        .as_ref()
                        .is_some_and(|h| !st.cache_missed_hashes.contains(h))
                        && !task.continuous
                        && task.cache
                })
                .collect()
        };
        if candidates.is_empty() {
            return Ok(false);
        }
        let group_id = self.close_group();
        let results = self.resolve_cached_tasks(true, &candidates, group_id).await;
        self.open_group(group_id);
        Ok(!results?.is_empty())
    }

    /// Resolves the tasks that hit the cache and returns their results; the
    /// misses are left for the caller to run
    pub async fn resolve_cached_tasks(
        self: &Rc<Self>,
        do_not_skip_cache: bool,
        tasks: &[TaskIdx],
        group_id: usize,
    ) -> anyhow::Result<Vec<TaskResult>> {
        if !do_not_skip_cache || tasks.is_empty() {
            return Ok(vec![]);
        }
        let cacheable: Vec<TaskIdx> = tasks
            .iter()
            .copied()
            .filter(|&t| self.graph.tasks[t].cache)
            .collect();
        if cacheable.is_empty() {
            return Ok(vec![]);
        }
        for result in join_all(cacheable.iter().map(|&t| self.processed(t))).await {
            result?;
        }

        let hits = self.fetch_cache_hits(&cacheable).await?;
        if hits.is_empty() {
            return Ok(vec![]);
        }

        // scheduleTask for hits resolved before processing could fire it
        let unprocessed: Vec<TaskIdx> = {
            let st = self.st.borrow();
            hits.iter()
                .map(|(t, _)| *t)
                .filter(|t| !st.processed.contains_key(t))
                .collect()
        };
        let results = self
            .finalize_cache_hits(hits, Some((group_id, &unprocessed)))
            .await?;
        // Replayed from the cache, so not written back
        self.post_run_steps_after(&results, None, false, true, group_id)
            .await?;
        Ok(results)
    }

    pub(super) async fn schedule_tasks(&self, idxs: &[TaskIdx]) -> anyhow::Result<()> {
        if idxs.is_empty() {
            return Ok(());
        }
        self.calls().schedule_tasks(&self.ids(idxs)).await
    }

    // endregion

    // region discrete tasks

    fn dispatch_discrete_worker(
        self: &Rc<Self>,
        do_not_skip_cache: bool,
        task: TaskIdx,
        group_id: usize,
        may_free_early: bool,
        is_last_task: bool,
    ) {
        let worker_id = {
            let mut st = self.st();
            st.next_worker_id += 1;
            if may_free_early {
                st.worker_slots.insert(task, group_id);
            }
            st.next_worker_id
        };
        let this = Rc::clone(self);
        let worker = self.shared(async move {
            if let Err(e) = this
                .run_task_directly(do_not_skip_cache, task, group_id, is_last_task)
                .await
            {
                let _ = this
                    .handle_discrete_worker_failure(
                        do_not_skip_cache,
                        task,
                        group_id,
                        &e.to_string(),
                    )
                    .await;
            }
            let held_slot = !may_free_early || this.st().worker_slots.remove(&task).is_some();
            if held_slot {
                this.open_group(group_id);
            } else {
                this.st().finishing_workers -= 1;
            }
            this.st().pending_workers.remove(&worker_id);
            // The removal may satisfy the coordinator's exit condition
            this.release_threads();
        });
        self.st().pending_workers.insert(worker_id, worker);
    }

    /// Routes a worker failure through the normal failure path, once
    async fn handle_discrete_worker_failure(
        self: &Rc<Self>,
        do_not_skip_cache: bool,
        task: TaskIdx,
        group_id: usize,
        message: &str,
    ) -> anyhow::Result<()> {
        if self.is_completed(task) {
            return Ok(());
        }
        let id = self.id(task);
        self.calls().forget_persisted_output(&id).await?;
        self.calls()
            .print_task_terminal_output(&id, TaskStatus::Failure, message)
            .await?;
        self.post_run_steps(
            &[TaskResult {
                task_id: id,
                status: TaskStatus::Failure,
                code: 1,
                terminal_output: Some(message.to_string()),
            }],
            do_not_skip_cache,
            group_id,
        )
        .await
    }

    /// Spawns and waits on a task's process, with no cache lookup
    pub async fn run_task_directly(
        self: &Rc<Self>,
        do_not_skip_cache: bool,
        task: TaskIdx,
        group_id: usize,
        is_last_task: bool,
    ) -> anyhow::Result<TaskResult> {
        self.processed(task).await?;
        let id = self.id(task);

        let wait = self.wait_for_ready_dependencies(task).await;
        // Skipped by a failed dependency's propagation while waiting
        let completed = self.st.borrow().completed.get(&task).copied();
        if let Some(status) = completed {
            return Ok(TaskResult {
                task_id: id,
                status,
                code: 1,
                terminal_output: Some(String::new()),
            });
        }
        match wait {
            Ok(()) => {}
            Err(ReadinessError::ProducerFailed(_)) => {
                self.skip_waiter(task, group_id).await?;
                return Ok(TaskResult {
                    task_id: id,
                    status: TaskStatus::Skipped,
                    code: 1,
                    terminal_output: Some(String::new()),
                });
            }
            Err(e) => {
                self.fail_task_before_start(task, group_id, e.message(), do_not_skip_cache)
                    .await?;
                return Ok(TaskResult {
                    task_id: id,
                    status: TaskStatus::Failure,
                    code: 1,
                    terminal_output: Some(e.message().to_string()),
                });
            }
        }

        let (exit_tx, exit_rx) = tokio::sync::oneshot::channel::<()>();
        let exit_handled = async move {
            let _ = exit_rx.await;
        }
        .boxed_local()
        .shared();
        self.st().discrete_exit_handled.insert(task, exit_handled);

        let result = self
            .run_discrete(do_not_skip_cache, task, group_id, is_last_task)
            .await;
        self.st().discrete_exit_handled.remove(&task);
        let _ = exit_tx.send(());
        result
    }

    /// Whether `runTask` gives run-commands the pty when the TUI is off
    pub(super) fn is_last_task(&self) -> bool {
        !self.schedule.borrow().has_tasks() && self.st.borrow().running_continuous.is_empty()
    }

    async fn run_discrete(
        self: &Rc<Self>,
        do_not_skip_cache: bool,
        task: TaskIdx,
        group_id: usize,
        is_last_task: bool,
    ) -> anyhow::Result<TaskResult> {
        let id = self.id(task);
        let invocation_loop = self.detect_task_invocation_loop(task);
        let url_env = self.ready_url_env(task);
        let (plan, logged) = self.plan_in_rust(task, &url_env).await;
        let (outcome, planned) = {
            let plan = self.throw_env_error(task, plan, is_last_task);
            let printed = plan.printed_by_host();
            let warnings = self.logged_warnings(&plan);
            self.st().running_discrete.insert(task, false);
            let starting = [task];
            if invocation_loop.is_some() || logged.is_some() || !warnings.is_empty() {
                // After `startTasks`, as `TaskOrchestrator` does these; a loop exits the host
                self.pre_run_steps(&starting, group_id).await?;
                if let Some(chain) = &invocation_loop {
                    self.calls()
                        .report_invocation_loop(chain, &self.graph.tasks[task])
                        .await?;
                }
                if let Some(command) = logged {
                    let line = logged_command(&command, self.config.color_supported);
                    self.calls().write_task_output(&line, false).await?;
                }
                for warning in &warnings {
                    self.calls().log_warning(warning).await?;
                }
                (self.run_planned(task, plan, is_last_task).await?, printed)
            } else {
                // Spawns without awaiting `startTasks`; the host queue still runs it first
                let (started, outcome) = futures::join!(
                    self.pre_run_steps(&starting, group_id),
                    self.run_planned(task, plan, is_last_task)
                );
                (started.and(outcome)?, printed)
            }
        };
        let stopping = self.st().running_discrete.remove(&task).unwrap_or(false);
        let result = TaskResult {
            task_id: id,
            code: outcome.code,
            status: if stopping {
                TaskStatus::Stopped
            } else if outcome.code == 0 {
                TaskStatus::Success
            } else {
                TaskStatus::Failure
            },
            terminal_output: Some(outcome.terminal_output),
        };
        self.release_worker_slot(task);
        self.post_run_steps_after(
            std::slice::from_ref(&result),
            planned.then_some(result.task_id.as_str()),
            do_not_skip_cache,
            false,
            group_id,
        )
        .await?;
        Ok(result)
    }

    /// Lets the coordinator start another task while this one's post-run steps
    /// finish. JS starts handling them before the next task's calls, but they overlap.
    fn release_worker_slot(&self, task: TaskIdx) {
        let group_id = {
            let mut st = self.st();
            let Some(group_id) = st.worker_slots.remove(&task) else {
                return;
            };
            st.finishing_workers += 1;
            group_id
        };
        self.open_group(group_id);
        self.release_threads();
    }

    // endregion

    // region life cycle

    async fn pre_run_steps(&self, tasks: &[TaskIdx], group_id: usize) -> anyhow::Result<()> {
        let now = self.start_life_cycle_tasks(tasks, group_id);
        self.calls()
            .start_tasks(&self.ids(tasks), group_id, now)
            .await
    }

    /// Stamps each task's start, as the host's `startTasks` does, and tells
    /// the Rust life cycles; returns the stamp
    fn start_life_cycle_tasks(&self, tasks: &[TaskIdx], group_id: usize) -> f64 {
        let now = now_ms();
        {
            let mut st = self.st();
            for &t in tasks {
                st.times.entry(t).or_default().0 = Some(now);
            }
        }
        if let Some(life_cycles) = &self.config.life_cycles {
            let started: Vec<&OrchestratorTask> =
                tasks.iter().map(|&t| &self.graph.tasks[t]).collect();
            life_cycles.start_tasks(&started, group_id, now);
        }
        now
    }

    /// Stamps a task's end, as `task.endTime = Date.now()` does; returns the stamp
    pub(super) fn stamp_end_time(&self, task: TaskIdx) -> f64 {
        let now = now_ms();
        self.st().times.entry(task).or_default().1 = Some(now);
        now
    }

    /// The times JS set on a task from what it was told
    pub(super) fn set_times(&self, task: TaskIdx, start: Option<f64>, end: Option<f64>) {
        self.st().times.insert(task, (start, end));
    }

    /// `outputs`: where each result's terminal output is, as JS's `endTasks` gets it
    fn end_life_cycle_tasks(
        &self,
        results: &[TaskResult],
        outputs: &[TaskResult],
        group_id: usize,
    ) {
        let Some(life_cycles) = &self.config.life_cycles else {
            return;
        };
        let outputs: HashMap<&str, &str> = outputs
            .iter()
            .filter_map(|r| Some((r.task_id.as_str(), r.terminal_output.as_deref()?)))
            .collect();
        let hashes: Vec<(TaskIdx, Option<String>)> = results
            .iter()
            .map(|r| {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                (t, self.hash(t))
            })
            .collect();
        let st = self.st.borrow();
        let ended: Vec<EndedTask> = results
            .iter()
            .zip(&hashes)
            .map(|(r, (t, hash))| {
                let (start_time, end_time) = st.times.get(t).copied().unwrap_or_default();
                EndedTask {
                    task: &self.graph.tasks[*t],
                    status: r.status,
                    code: r.code,
                    hash: hash.as_deref(),
                    start_time,
                    end_time,
                    terminal_output: outputs.get(r.task_id.as_str()).copied(),
                }
            })
            .collect();
        life_cycles.end_tasks(&ended, group_id, now_ms());
    }

    async fn post_run_steps(
        self: &Rc<Self>,
        results: &[TaskResult],
        should_cache: bool,
        group_id: usize,
    ) -> anyhow::Result<()> {
        self.post_run_steps_after(results, None, should_cache, false, group_id)
            .await
    }

    /// `exited`: a planned task whose output the host prints first.
    /// `replayed`: the results are cache hits, whose output it prints first.
    async fn post_run_steps_after(
        self: &Rc<Self>,
        results: &[TaskResult],
        exited: Option<&str>,
        should_cache: bool,
        replayed: bool,
        group_id: usize,
    ) -> anyhow::Result<()> {
        let ended_at = now_ms();
        {
            let mut st = self.st();
            for r in results {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                st.times.entry(t).or_default().1.get_or_insert(ended_at);
            }
        }
        let stop = self.stop_requested();
        let to_cache = if should_cache && !stop {
            self.results_to_cache(results)
        } else {
            vec![]
        };
        // Printed as the task exits, as TaskOrchestrator does, not after its cache write
        let print_first = exited.filter(|_| !to_cache.is_empty());
        let print = async {
            let Some(id) = print_first else {
                return Ok(());
            };
            let result = results.iter().find(|r| r.task_id == id);
            self.calls()
                .print_planned_output(result.expect("the exited task's result"))
                .await
        };
        let (printed, cached) = futures::join!(print, self.cache_results(&to_cache));
        printed?;
        let cached = cached?;
        let exited = exited.filter(|_| print_first.is_none());

        let record: Vec<RecordedOutputs> = {
            let mut st = self.st();
            let mut record = vec![];
            for r in results {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                let files = st.output_files.remove(&t);
                if st.daemon
                    && !stop
                    && self.statics[t].has_outputs
                    && r.status != TaskStatus::LocalCacheKeptExisting
                {
                    record.push(RecordedOutputs {
                        task_id: r.task_id.clone(),
                        files,
                    });
                }
            }
            record
        };
        let mut end = self.results_to_report(results.iter());
        // `results` already carries the output
        for r in &mut end {
            r.terminal_output = None;
        }
        let ending: Vec<TaskIdx> = end
            .iter()
            .map(|r| self.graph.idx(&r.task_id).expect("result of a graph task"))
            .collect();
        self.st().ending.extend(ending.iter().copied());
        let with_display: Vec<_> = results.iter().map(|r| (r.clone(), None)).collect();
        let statuses = self.status_updates(&with_display);
        let posted = self
            .calls()
            .post_run_steps(&PostRun {
                results,
                exited,
                replayed,
                ended_at,
                cached: &cached,
                record: &record,
                end: &end,
                statuses: &statuses,
                group_id,
            })
            .await;
        if posted.is_ok() {
            self.end_life_cycle_tasks(&end, results, group_id);
        }
        let completed = match posted {
            Ok(()) => self.complete_tasks(with_display, group_id, true).await,
            Err(e) => Err(e),
        };
        {
            let mut st = self.st();
            for t in &ending {
                st.ending.remove(t);
            }
        }
        completed?;
        self.clean_up_unneeded_continuous_tasks();
        self.schedule_next_tasks_and_release_threads().await
    }

    /// Writes each result to the local cache, in parallel
    async fn cache_results(&self, results: &[TaskResult]) -> anyhow::Result<Vec<CachedTask>> {
        let remote = self.st.borrow().remote.clone();
        let http = match remote {
            Some(Remote::Http(http)) => Some(http),
            _ => None,
        };
        let upload_in_js = http.is_none();
        let puts = futures::stream::iter(results).map(|r| async move {
            let t = self.graph.idx(&r.task_id).expect("result of a graph task");
            let terminal_output = r
                .terminal_output
                .clone()
                .ok_or_else(|| anyhow!("Task {} has no terminal output to cache.", r.task_id))?;
            let hash = self
                .hash(t)
                .ok_or_else(|| anyhow!("Task {} has no hash to cache under.", r.task_id))?;
            let cache = Arc::clone(&self.cache);
            let outputs = self.graph.tasks[t].outputs.clone();
            let code = r.code as i16;
            let written = with_retries({
                let (hash, terminal_output) = (hash.clone(), terminal_output.clone());
                move || cache.put(hash.clone(), terminal_output.clone(), outputs.clone(), code)
            })
            .await?;
            {
                let mut st = self.st();
                if st.daemon {
                    st.output_files.insert(t, written.files);
                }
            }
            let upload = written
                .outputs_below_a_link
                .is_empty()
                .then_some((hash, terminal_output));
            let cached = CachedTask {
                task_id: r.task_id.clone(),
                code: r.code,
                expanded_outputs: written.expanded_outputs,
                outputs_below_a_link: written.outputs_below_a_link,
                upload: upload_in_js,
            };
            Ok((cached, upload))
        });
        let written: Vec<(CachedTask, Option<(String, String)>)> = puts
            .buffer_unordered(self.cache_concurrency())
            .collect::<Vec<_>>()
            .await
            .into_iter()
            .collect::<anyhow::Result<_>>()?;
        if let Some(http) = &http {
            // Uncapped, as JS's Promise.all over finishPut
            let cache_directory = self.cache.cache_directory();
            let uploads = written.iter().filter_map(|(cached, upload)| {
                let (hash, terminal_output) = upload.as_ref()?;
                let cache_directory = &cache_directory;
                Some(async move {
                    let stored = retrying(|| {
                        http.store(
                            hash.clone(),
                            cache_directory.clone(),
                            terminal_output.clone(),
                            cached.code as u32,
                        )
                    })
                    .await;
                    match stored {
                        Ok(_) => Ok(()),
                        Err(e) => {
                            self.remote_cache_failed(e, "write to", &cached.task_id)
                                .await
                        }
                    }
                })
            });
            join_all(uploads)
                .await
                .into_iter()
                .collect::<anyhow::Result<Vec<()>>>()?;
        }
        Ok(written.into_iter().map(|(cached, _)| cached).collect())
    }

    /// `remoteCacheRetrieveConcurrency`: `--parallel`, 10 when unset, at most 16
    fn cache_concurrency(&self) -> usize {
        match self.config.parallel {
            0 => 10,
            n => n.min(16),
        }
    }

    /// `getRemoteBatch` against the HTTP cache
    async fn http_cache_hits(
        &self,
        http: &dyn RemoteCache,
        misses: &[TaskIdx],
    ) -> anyhow::Result<Vec<(TaskIdx, CacheHit)>> {
        let cache_directory = self.cache.cache_directory();
        // One at a time, as JS's sync applyRemoteCacheResults: outputs may nest
        let applying = &tokio::sync::Mutex::new(());
        let lookups = futures::stream::iter(misses).map(|&t| {
            let cache_directory = cache_directory.clone();
            async move {
                let id = &self.graph.tasks[t].id;
                let hash = self.hash(t).expect("queried tasks have hashes");
                let result = match http.retrieve(hash.clone(), cache_directory).await {
                    Ok(Some(result)) => result,
                    Ok(None) => return Ok(None),
                    Err(e) => return self.remote_cache_failed(e, "read from", id).await.map(|_| None),
                };
                let code = result.code.into();
                let cache = Arc::clone(&self.cache);
                let outputs = self.graph.tasks[t].outputs.clone();
                let applied = {
                    let _one = applying.lock().await;
                    blocking(move || cache.apply_remote(hash, result, outputs)).await?
                };
                match applied {
                    Some(terminal_output) => Ok(Some((
                        t,
                        CacheHit {
                            code,
                            terminal_output,
                            local: None,
                        },
                    ))),
                    None => {
                        let why = "One of its outputs is a symlink, or contains a symlink that points outside the workspace.";
                        self.calls()
                            .warn(
                                &format!("Ignoring the remote cache result for {id}"),
                                &[why.to_string()],
                            )
                            .await?;
                        Ok(None)
                    }
                }
            }
        });
        // Stops at the first fatal error, where mapWithConcurrency's promise rejects
        let found: Vec<_> = lookups
            .buffer_unordered(self.cache_concurrency())
            .try_collect()
            .await?;
        Ok(found.into_iter().flatten().collect())
    }

    /// `handleRemoteCacheError`: a fatal error stops the run, the rest warn
    async fn remote_cache_failed(
        &self,
        e: napi::Error,
        operation: &str,
        task_id: &str,
    ) -> anyhow::Result<()> {
        if e.status == napi::Status::InvalidArg {
            return Err(anyhow!(e.reason.clone()));
        }
        let consequence = if operation == "read from" {
            "The task will be run locally instead."
        } else {
            "The task is cached locally, but other machines will not get a cache hit for it."
        };
        self.calls()
            .warn(
                &format!("Failed to {operation} the remote cache for {task_id}"),
                &[e.reason.clone(), String::new(), consequence.to_string()],
            )
            .await
    }

    fn results_to_cache(&self, results: &[TaskResult]) -> Vec<TaskResult> {
        results
            .iter()
            .filter(|r| {
                !r.status.is_cache_hit()
                    && r.status != TaskStatus::Skipped
                    && r.status != TaskStatus::Stopped
            })
            .map(|r| TaskResult {
                code: if r.status == TaskStatus::Success {
                    0
                } else {
                    1
                },
                ..r.clone()
            })
            .filter(|r| {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                self.should_cache_task_result(t, r.code)
            })
            .collect()
    }

    async fn schedule_next_tasks_and_release_threads(&self) -> anyhow::Result<()> {
        if !self.stop_requested() {
            self.schedule_next_tasks().await?;
        }
        self.release_threads();
        Ok(())
    }

    fn record_completed(&self, idx: TaskIdx, status: TaskStatus) {
        let mut st = self.st();
        if st.completed.insert(idx, status).is_none() {
            st.completed_order.push(idx);
        }
    }

    async fn complete(
        self: &Rc<Self>,
        results: &[TaskResult],
        group_id: usize,
    ) -> anyhow::Result<()> {
        let with_display: Vec<(TaskResult, Option<DisplayStatus>)> =
            results.iter().map(|r| (r.clone(), None)).collect();
        self.complete_with_display(with_display, group_id).await
    }

    async fn complete_with_display(
        self: &Rc<Self>,
        results: Vec<(TaskResult, Option<DisplayStatus>)>,
        group_id: usize,
    ) -> anyhow::Result<()> {
        self.complete_tasks(results, group_id, false).await?;
        self.clean_up_unneeded_continuous_tasks();
        Ok(())
    }

    /// Results `endTasks` reports: not yet completed and not skipped
    fn results_to_report<'a>(
        &self,
        results: impl Iterator<Item = &'a TaskResult>,
    ) -> Vec<TaskResult> {
        results
            .filter(|r| {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                !self.is_completed(t) && r.status != TaskStatus::Skipped
            })
            .map(|r| TaskResult {
                code: r.status.code(),
                ..r.clone()
            })
            .collect()
    }

    /// `endTasks` first, then the schedule, then statuses, then skipping the
    /// dependents of what failed. `reported`: `postRunSteps` already ended `results`.
    /// The TUI statuses `complete_tasks` sets: one per task not yet completed
    fn status_updates(&self, results: &[(TaskResult, Option<DisplayStatus>)]) -> Vec<StatusUpdate> {
        if !self.config.tui_enabled {
            return vec![];
        }
        let mut seen = HashSet::new();
        results
            .iter()
            .filter(|(r, _)| {
                let t = self.graph.idx(&r.task_id).expect("result of a graph task");
                !self.is_completed(t) && seen.insert(t)
            })
            .map(|(r, display)| StatusUpdate {
                task_id: r.task_id.clone(),
                status: r.status,
                display: *display,
            })
            .collect()
    }

    /// `reported`: the caller already ended these and set their statuses
    async fn complete_tasks(
        self: &Rc<Self>,
        mut results: Vec<(TaskResult, Option<DisplayStatus>)>,
        group_id: usize,
        mut reported: bool,
    ) -> anyhow::Result<()> {
        loop {
            if !std::mem::take(&mut reported) {
                let statuses = self.status_updates(&results);
                let to_report = self.results_to_report(results.iter().map(|(r, _)| r));
                if !to_report.is_empty() {
                    self.calls()
                        .end_tasks(&to_report, &statuses, group_id)
                        .await?;
                    self.end_life_cycle_tasks(&to_report, &to_report, group_id);
                } else if !statuses.is_empty() {
                    self.calls().set_task_statuses(&statuses).await?;
                }
            }

            let idxs: Vec<TaskIdx> = results
                .iter()
                .map(|(r, _)| self.graph.idx(&r.task_id).expect("result of a graph task"))
                .collect();
            self.schedule.borrow_mut().complete(&idxs);

            let mut skip: Vec<(TaskResult, Option<DisplayStatus>)> = vec![];
            for ((result, _), &t) in results.iter().zip(&idxs) {
                if self.is_completed(t) {
                    continue;
                }
                self.record_completed(t, result.status);
                self.release_task_invocation(t);
                if result.status.is_failure_like() {
                    if self.config.bail {
                        // Only the tasks already running finish
                        self.st().bailed = true;
                        self.abort_all_readiness();
                    } else {
                        for &dependent in &self.graph.reverse_deps[t] {
                            let st = self.st.borrow();
                            // A running task's own exit sets its status
                            if st.running_discrete.contains_key(&dependent)
                                || st.ending.contains(&dependent)
                                || st.running_continuous.contains_key(&dependent)
                            {
                                continue;
                            }
                            drop(st);
                            skip.push((
                                TaskResult {
                                    task_id: self.id(dependent),
                                    status: TaskStatus::Skipped,
                                    code: 1,
                                    terminal_output: None,
                                },
                                None,
                            ));
                        }
                    }
                }
            }
            if skip.is_empty() {
                return Ok(());
            }
            results = skip;
        }
    }

    // endregion

    // region groups

    fn close_group(&self) -> usize {
        let mut st = self.st();
        for i in 0..self.config.parallel {
            if !st.groups.get(i).copied().unwrap_or(false) {
                set_group(&mut st.groups, i, true);
                return i;
            }
        }
        // Cache hits can resolve while every slot runs a worker; their ids
        // start past the continuous range
        let mut i = st.overflow_group_start;
        loop {
            if !st.groups.get(i).copied().unwrap_or(false) {
                set_group(&mut st.groups, i, true);
                return i;
            }
            i += 1;
        }
    }

    fn open_group(&self, id: usize) {
        set_group(&mut self.st().groups, id, false);
    }

    // endregion

    // region stop

    /// Marks the run stopped; running tasks are killed by `cleanup`
    pub fn request_stop(&self) -> bool {
        let mut st = self.st();
        if st.stop_requested {
            return false;
        }
        st.stop_requested = true;
        drop(st);
        self.stop.notify_waiters();
        self.release_threads();
        true
    }

    /// Resolves once a stop is requested
    pub async fn stopped(&self) {
        while !self.stop_requested() {
            self.stop.notified().await;
        }
    }

    /// Once per run, whether a signal or the end of `run()` asks first
    pub async fn cleanup(self: &Rc<Self>) -> anyhow::Result<()> {
        let existing = self.st.borrow().cleanup.clone();
        let cleanup = match existing {
            Some(cleanup) => cleanup,
            None => {
                let this = Rc::clone(self);
                let cleanup = self.shared(async move {
                    this.perform_cleanup().await.map_err(|e| format!("{:#}", e))
                });
                self.st().cleanup = Some(cleanup.clone());
                cleanup
            }
        };
        cleanup.await.map_err(|e| anyhow!(e))
    }

    async fn perform_cleanup(self: &Rc<Self>) -> anyhow::Result<()> {
        // Waiters must not sit out a probe once the run is stopping
        self.abort_all_readiness();
        let probes_stopped = self.stop_readiness_probes();

        let reason = if self.stop_requested() {
            StopReason::Interrupted
        } else {
            StopReason::Fulfilled
        };
        // Taken first: completing them stops unneeded continuous tasks, which
        // would kill these again
        let continuous: Vec<(TaskIdx, ContinuousEntry)> = {
            let mut st = self.st();
            for stopping in st.running_discrete.values_mut() {
                *stopping = true;
            }
            let mut continuous: Vec<(TaskIdx, ContinuousEntry)> =
                st.running_continuous.drain().collect();
            continuous.sort_unstable_by_key(|(_, entry)| entry.seq);
            continuous
        };
        let running: Vec<TaskIdx> = {
            let st = self.st.borrow();
            // A planned server is running before its entry exists
            let planned = st
                .continuous_runs
                .keys()
                .filter(|t| !continuous.iter().any(|(c, _)| c == *t));
            st.running_discrete.keys().chain(planned).copied().collect()
        };

        // Completed here: an exit may never come while a grandchild holds the pty
        for (task, entry) in &continuous {
            self.complete_continuous_task(
                *task,
                entry.group_id,
                entry.owns_running_tasks_service,
                reason,
            )
            .await?;
        }

        futures::join!(
            probes_stopped,
            join_all(
                continuous
                    .iter()
                    .map(|(t, _)| *t)
                    .chain(running.iter().copied())
                    .map(|t| self.kill(t))
            ),
            self.kill_batch_workers()
        );
        // Killed above; their exits leave their output, unless a grandchild
        // holds the pty open
        let runs: Vec<SharedUnit> = self.st.borrow().continuous_runs.values().cloned().collect();
        let _ = tokio::time::timeout(run_commands::CLOSE_AFTER_KILL, join_all(runs)).await;
        // Lets endTasks finish before run() returns
        let exits: Vec<SharedUnit> = self
            .st
            .borrow()
            .discrete_exit_handled
            .values()
            .cloned()
            .collect();
        join_all(exits).await;
        Ok(())
    }

    /// `BatchProcess.kill` for every worker, as `ForkedProcessTaskRunner.cleanup`
    async fn kill_batch_workers(&self) {
        let pids: Vec<u32> = self.batch_pids.lock().unwrap().iter().copied().collect();
        join_all(pids.into_iter().map(|pid| {
            crate::native::pseudo_terminal::process_killer::kill_process_tree_graceful(
                pid as i32, None, None,
            )
        }))
        .await;
    }

    async fn kill(self: &Rc<Self>, idx: TaskIdx) {
        if !self.kill_spawned(idx, None).await {
            self.detach_shared_task(idx);
        }
    }

    // endregion
}

fn set_group(groups: &mut Vec<bool>, i: usize, value: bool) {
    if groups.len() <= i {
        groups.resize(i + 1, false);
    }
    groups[i] = value;
}

/// Why a task fails where Rust cannot run it as JS would: under the
/// experiment there is no JS fallback
pub(super) fn cannot_run_message(task_id: &str, reason: &str) -> String {
    format!(
        "Nx's native task orchestrator cannot run \"{task_id}\" as the JS one would: {reason}. \
         Unset NX_NATIVE_EXPERIMENT to run it."
    )
}

fn cannot_run(task_id: &str, reason: &str) -> (TaskPlan, Option<String>) {
    thrown(cannot_run_message(task_id, reason))
}

/// A plan that fails the task with `message`, as a throw in `runTask` does
fn thrown(message: String) -> (TaskPlan, Option<String>) {
    let plan = TaskPlan::Thrown {
        error: JsError::error(message),
        warnings: vec![],
        cause: None,
    };
    (plan, None)
}

/// Why [`printable_command`] gives nothing
const UNPARSED_NOT_SPREAD: &str =
    "JS spreads an __overrides_unparsed__ that is neither a string nor an array";

/// `getPrintableCommandArgsForTask(task).join(' ')`, from the `overrides` in
/// `json`; None where JS would throw
fn printable_command(task: &OrchestratorTask, json: &str) -> Option<String> {
    use crate::native::tasks::js_value::JsValue;
    #[derive(serde::Deserialize)]
    struct WithOverrides {
        overrides: Overrides,
    }
    #[derive(serde::Deserialize)]
    struct Overrides {
        #[serde(rename = "__overrides_unparsed__")]
        unparsed: JsValue,
    }
    let WithOverrides { overrides } = serde_json::from_str(json).ok()?;
    // As JS spreads it, and `join` writes each item
    let unparsed: Vec<String> = match overrides.unparsed {
        JsValue::String(s) => s.chars().map(String::from).collect(),
        JsValue::Array(items) => items
            .iter()
            .map(|item| match item {
                JsValue::Null => String::new(),
                item => item.template(),
            })
            .collect(),
        _ => return None,
    };
    let target = match task.target.contains(':') {
        true => format!("\"{}\"", task.target),
        false => task.target.clone(),
    };
    let configuration = match task.configuration.as_deref() {
        Some(c) if !c.is_empty() => format!(":{c}"),
        _ => String::new(),
    };
    let mut args = vec![
        "run".to_string(),
        format!("{}:{target}{configuration}", task.project),
    ];
    args.extend(unparsed);
    Some(args.join(" "))
}

/// What `output.logCommand(command)` writes
pub(super) fn logged_command(command: &str, colors: bool) -> String {
    let command = command.strip_prefix("run ").unwrap_or(command);
    let (arrow, nx_run) = (paint("dim", "> ", colors), paint("dim", "nx run", colors));
    format!("\n{arrow}{nx_run} {command}\n\n")
}
