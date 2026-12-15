//! Port of `TaskOrchestrator`'s run loop. Method names follow the JS ones so
//! the two can be read side by side.
//!
//! Runs on one thread, cooperatively: state only changes between awaits, as in
//! the JS event loop, so the JS invariants about what can interleave hold here.

use crate::native::metrics::collector::TaskProcessRegistrar;
use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::Arc;
use std::time::Instant;

use anyhow::anyhow;
use futures::future::{LocalBoxFuture, Shared, join_all};
use futures::{FutureExt, StreamExt, TryStreamExt};
use tokio::sync::Notify;

use crate::native::cache::cache::{
    CacheRestore, CachedOutputs, CachedResult, NxCache, TerminalOutputRecord,
};
use crate::native::cache::http_remote_cache::HttpRemoteCache;
use crate::native::daemon::client::DaemonClient;
use crate::native::daemon::error::DaemonClientError;
use crate::native::daemon::messages::DaemonRequest;
use crate::native::hasher::hash_array;
use crate::native::tasks::running_tasks_service::{RunningTasksService, TaskReadiness};
use crate::native::tasks::task_history::NxTaskHistory;
use crate::native::tasks::task_invocation_tracker::TaskInvocationTracker;
use crate::native::tasks::task_io::{TaskInputInfo, TaskOutputsUpdate};
use crate::native::workspace::outputs_tracking::{OutputFile, TaskOutputs};

use super::graph::{EdgeKind, IndexedTaskGraph, PerTask, TaskIdx};
use super::hashing::TaskHashing;
use super::host::{
    CachedTask, ForkJson, HashedTask, Host, HostCalls, JsHandle, PostRun, PrintedTask,
    RemoteCacheKind, StatusUpdate, TaskResult, TaskStatus, TaskTimes, TuiTaskStatus,
};
use super::life_cycles::{CommandEnd, EndedTask, now_ms};
use super::schedule::{BatchExecutorInfo, BatchMode, ScheduleOracle, TasksSchedule};
use crate::native::project_graph::types::ProjectGraph;
use crate::native::project_graph::utils::count_dependents;
use crate::native::tasks::types::Task;

use super::batch;
use super::continuous::{self, ready_signal};
use super::launcher::{self, LaunchConfig, TaskLauncher};
use super::process::plan_commands;
pub(super) mod caching;
mod cleanup;
mod completion;
mod hash_tasks;
mod planning;
mod schedule_oracle;
pub(super) mod task_env;
mod task_rows;
#[cfg(all(test, unix))]
mod tests;
use super::output::paint;
pub use batch::BatchGraph;
use caching::*;
pub use caching::{
    LocalCache, OutputsDaemon, RemoteCache, RemoteCacheSource, db_cache_enabled, logger_warn,
};
use continuous::{ContinuousEntry, Readiness, ReadinessError, StopReason, gate};
pub use continuous::{
    LaunchCheck, ProbeVerdict, ProducerReadyWhen, ProducerWait, ReadyWait, ReadyWhenInputs,
    SharedCheck, StartOutcome,
};
pub use launcher::{CommandsPlan, ForkPlan, LivePids, TaskPlan, kill_live_pids};
use nx_dotenv::DotEnvFiles;
pub(crate) use plan_commands::{JsError, PlanError};
use plan_commands::{PlanContext, plan_plain_commands, run_commands_options};
pub use schedule_oracle::StaticOracle;
use task_env::{DotEnvTarget, OutputPath, TaskEnvs, child_env};
pub use task_env::{ProcessEnv, batch_env};
pub use task_rows::TaskRows;

/// What the host knows about a task up front, so the schedule never waits on JS
#[derive(Clone)]
pub struct TaskStatic {
    /// `getExecutorForTask`, or why it threw
    pub batch_info: Result<(bool, bool), String>,
    pub has_ready_when_config: bool,
    /// `hashTaskOverrides`
    pub overrides_hash: String,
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
    /// What `getReadyWhenInputs` reads, unless its overrides failed to stringify
    pub ready_when: Option<Arc<ReadyWhenInputs>>,
}

/// What a batch's worker is forked with, given where anything may batch
#[derive(Clone)]
pub struct BatchWorker {
    /// `forkedNodeArgv(workerPath)`
    pub argv: Vec<String>,
    /// `getEnvVariablesForBatchProcess`
    pub env: HashMap<String, String>,
}

// The env's values may be secrets
impl std::fmt::Debug for BatchWorker {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BatchWorker")
            .field("argv", &self.argv)
            .field("env", &format_args!("{} vars", self.env.len()))
            .finish()
    }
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
    /// `isCI()`
    pub ci: bool,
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
    /// `initiatingTasks` as given, not expanded through noops
    pub initiating_tasks: HashSet<String>,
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
    /// The readyWhen of producers outside this graph that tasks here wait on
    pub producer_ready_whens: HashMap<String, ProducerReadyWhen>,
    /// Producers anything in the full graph waits on (`hasReadyWaiter`)
    pub waited_producers: HashSet<String>,
    /// Producers in `ready_producers` whose check may report a URL
    pub ready_url_producers: HashSet<String>,
    /// Children this thread spawned, shared with the JS thread's exit hook
    pub live_pids: LivePids,
    /// The TUI, for pty tasks spawned here
    pub tui: Option<crate::native::tui::lifecycle::AppLifeCycle>,
    /// The Rust life cycles; they start after JS's `startCommand` and end after
    /// its `endCommand`
    pub life_cycles: Option<super::life_cycles::LifeCycleSet>,
    /// `process.execPath`
    pub exec_path: String,
    /// `forkedNodeArgv(cli)`, through `fork.js` on Windows, which forked
    /// executors run
    pub fork_argv: Vec<String>,
    /// Where forked executors run
    pub fork_cwd: String,
    pub batch_worker: Option<BatchWorker>,
}

type SharedHash = Shared<LocalBoxFuture<'static, Result<Option<String>, String>>>;
pub(super) type SharedUnit = Shared<LocalBoxFuture<'static, ()>>;
type SharedJson = Shared<LocalBoxFuture<'static, Result<Rc<String>, String>>>;

#[derive(Default)]
pub(super) struct State {
    hashes: PerTask<Option<String>>,
    pub(super) processed: HashMap<TaskIdx, SharedHash>,
    /// Sent to step 1's `hashTasks`, so it asks once per task
    hash_requested: HashSet<TaskIdx>,
    /// Hashes confirmed absent from the cache this run; see `cacheMissedHashes`
    cache_missed_hashes: HashSet<String>,
    pub(super) completed: HashMap<TaskIdx, TaskStatus>,
    completed_order: Vec<TaskIdx>,
    /// Each task's start and end, as its JS `Task` carries them
    times: HashMap<TaskIdx, (Option<f64>, Option<f64>)>,
    /// Tasks a batch worker reported times for, until `endTasks` hands JS `times`
    reported_times: HashSet<TaskIdx>,
    /// Tasks Rust stopped, until `endTasks` hands JS their `times`' end
    stopped_at: HashSet<TaskIdx>,
    /// `batchOutputAvailable`'s calls, made once the run ends
    pub(super) batch_logs: Vec<(String, String)>,
    pending_workers: HashMap<u64, SharedUnit>,
    /// Group of each worker that may give its slot back early, until it does
    worker_slots: HashMap<TaskIdx, usize>,
    /// Pending workers that gave their slot back and only finish post-run steps
    finishing_workers: usize,
    next_worker_id: u64,
    groups: Vec<bool>,
    overflow_group_start: usize,
    /// Tasks whose terminal output file this run wrote
    pub(super) persisted_outputs: HashSet<TaskIdx>,
    /// When the loops started and finished, for JS's `task-execution` measure
    execution: (Option<Instant>, Option<Instant>),
    pub(super) bailed: bool,
    stop_requested: bool,
    pub(super) readiness_settled: bool,
    /// Running discrete tasks and whether they are being stopped
    running_discrete: HashMap<TaskIdx, bool>,
    /// Finished tasks whose `endTasks` is in flight with `postRunSteps`
    ending: HashSet<TaskIdx>,
    discrete_exit_handled: HashMap<TaskIdx, SharedUnit>,
    registered_invocations: HashSet<TaskIdx>,
    readiness_holds: Vec<String>,
    pub(super) cleanup: Option<Shared<LocalBoxFuture<'static, Result<(), String>>>>,
    pub(super) readiness: HashMap<TaskIdx, Readiness>,
    /// The probes this thread runs, which a stop waits for
    pub(super) probe_runs: Vec<SharedUnit>,
    pub(super) ready_signal: Option<Rc<ready_signal::ReadySignalServer>>,
    /// A readiness failure's completion, awaited by the producer's exit
    pub(super) readiness_failures: HashMap<TaskIdx, SharedUnit>,
    /// Why a producer failed its check, appended to its kept output
    pub(super) readiness_failure_reasons: HashMap<TaskIdx, String>,
    /// Producers whose hold was logged; each is logged once
    pub(super) waiting_logged: HashSet<String>,
    pub(super) ready_urls: HashMap<String, String>,
    pub(super) running_continuous: HashMap<TaskIdx, ContinuousEntry>,
    /// Group and claim of each continuous task started, kept past its entry
    pub(super) continuous_groups: HashMap<TaskIdx, (usize, bool)>,
    pub(super) continuous_exit_handled: HashMap<TaskIdx, SharedUnit>,
    pub(super) continuous_exit_senders: HashMap<TaskIdx, tokio::sync::oneshot::Sender<()>>,
    /// The JS handles to the continuous tasks this thread runs, until they exit
    pub(super) js_handles: HashMap<TaskIdx, Rc<dyn JsHandle>>,
    /// Open while commands a continuous task's exit left run
    pub(super) continuous_commands_left: HashMap<TaskIdx, SharedUnit>,
    /// Open until a starting task's entry exists
    pub(super) continuous_start_gates: HashMap<TaskIdx, SharedUnit>,
    /// Continuous tasks this thread runs, until their exit is handled
    pub(super) continuous_runs: HashMap<TaskIdx, SharedUnit>,
    /// Servers another process runs that this thread watches; setting the flag
    /// stops the watch
    pub(super) shared_tasks: HashMap<TaskIdx, Rc<Cell<bool>>>,
    pub(super) continuous_tasks_started: usize,
    pub(super) continuous_seq: usize,
    /// Resolves once the batch the coordinator is running has reported
    running_batch: Option<SharedUnit>,
    /// From `init`: the remote cache, if any
    remote: Option<Remote>,
    /// Files the cache wrote for each task, until the daemon records them
    output_files: HashMap<TaskIdx, Vec<OutputFile>>,
    /// Folds rendered for each batch id, which labels a re-run's fold
    pub(super) batch_fold_renders: HashMap<String, usize>,
}

pub struct Orchestrator {
    host: Rc<dyn Host>,
    pub(super) graph: Arc<IndexedTaskGraph>,
    pub(super) config: OrchestratorConfig,
    project_graph: Arc<ProjectGraph>,
    pub(super) statics: PerTask<TaskStatic>,
    tracker: Option<TaskInvocationTracker>,
    /// None where JS has no `RunningTasksService`
    pub(super) rows: Option<Box<dyn TaskRows>>,
    pub(super) cache: Arc<dyn LocalCache>,
    /// Without one, the HTTP cache is reached through the host
    http_cache_source: Option<RemoteCacheSource>,
    /// Without one, every task hashes through the host
    hashing: Option<Arc<dyn TaskHashing>>,
    /// Checks and records outputs, where the daemon is on
    daemon: Option<Rc<dyn OutputsDaemon>>,
    task_envs: Arc<TaskEnvs>,
    /// run-commands' `envFile`s, for plans made here
    pub(super) env_files: RefCell<DotEnvFiles>,
    /// What `forkJson` returned for each key, asked once per run
    fork_json: RefCell<HashMap<ForkJson, SharedJson>>,
    pid: u32,
    /// Batch workers not yet reaped, which cleanup kills
    pub(super) batch_pids: LivePids,
    pub(super) schedule: RefCell<TasksSchedule>,
    pub(super) launcher: Rc<TaskLauncher>,
    pub(super) state: RefCell<State>,
    wake: Notify,
    stop: Notify,
    /// Everything `spawn_task` started, which `watch_tasks` drains
    tasks: RefCell<tokio::task::JoinSet<()>>,
    /// Wakes `watch_tasks` when the set gains a task
    spawned: Rc<Notify>,
    watching: Cell<bool>,
    /// The first panic among the spawned tasks
    panic: RefCell<Option<String>>,
}

const AWAITED_PANIC: &str = "a task it awaited panicked";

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
        project_graph: Arc<ProjectGraph>,
        statics: PerTask<TaskStatic>,
        tracker: Option<TaskInvocationTracker>,
        rows: Option<Box<dyn TaskRows>>,
        task_history: NxTaskHistory,
        cache: Arc<dyn LocalCache>,
        http_cache_source: Option<RemoteCacheSource>,
        hashing: Option<Arc<dyn TaskHashing>>,
        daemon: Option<Rc<dyn OutputsDaemon>>,
    ) -> Rc<Self> {
        let schedule = TasksSchedule::new(
            Arc::clone(&graph),
            config.probed_producers.clone(),
            task_history,
        );
        let task_envs = TaskEnvs::new(config.workspace_root.clone(), config.process_env.clone());
        let env_files = RefCell::new(DotEnvFiles::new(&config.process_env.0));
        let launch_config = LaunchConfig {
            pty_supported: config.pty_supported,
            tui_enabled: config.tui_enabled,
            color_supported: config.color_supported,
            notify_task_pids: config.notify_task_pids,
            process_env: config.process_env.clone(),
            tui: config.tui.clone(),
            task_processes: config.task_processes.clone(),
            live_pids: Arc::clone(&config.live_pids),
        };
        Rc::new_cyclic(|this| Self {
            launcher: Rc::new(TaskLauncher::new(
                Rc::clone(&host),
                Arc::clone(&graph),
                launch_config,
                Self::spawner(this.clone()),
            )),
            host,
            state: RefCell::new(State {
                hashes: graph.tasks().map(|t| t.hash.clone()).collect(),
                ..Default::default()
            }),
            schedule: RefCell::new(schedule),
            graph,
            config,
            project_graph,
            statics,
            tracker,
            rows,
            cache,
            http_cache_source,
            hashing,
            daemon,
            task_envs: Arc::new(task_envs),
            env_files,
            fork_json: RefCell::default(),
            pid: std::process::id(),
            batch_pids: LivePids::default(),
            wake: Notify::new(),
            stop: Notify::new(),
            tasks: RefCell::default(),
            spawned: Rc::default(),
            watching: Cell::new(false),
            panic: RefCell::default(),
        })
    }

    pub(super) fn live_pids(&self) -> &LivePids {
        &self.config.live_pids
    }

    pub(super) fn calls(&self) -> HostCalls<'_> {
        HostCalls(&*self.host)
    }

    pub(super) fn id(&self, idx: TaskIdx) -> String {
        self.graph.id(idx).to_string()
    }

    pub(super) fn ids(&self, idxs: &[TaskIdx]) -> Vec<String> {
        idxs.iter().map(|&i| self.id(i)).collect()
    }

    pub fn task_idx(&self, id: &str) -> anyhow::Result<TaskIdx> {
        self.graph
            .idx(id)
            .ok_or_else(|| anyhow!("Task \"{}\" is not in the task graph", id))
    }

    pub fn set_hash(&self, idx: TaskIdx, hash: Option<String>) {
        self.state.borrow_mut().hashes[idx] = hash;
    }

    pub(super) fn hash(&self, idx: TaskIdx) -> Option<String> {
        self.state.borrow().hashes[idx].clone()
    }

    pub(super) fn is_completed(&self, idx: TaskIdx) -> bool {
        self.state.borrow().completed.contains_key(&idx)
    }

    /// Runs `f` on the orchestrator thread whether or not anything awaits it,
    /// like a promise. A panic stops the run, and `run()` rejects with it.
    pub(crate) fn spawn_task<T: 'static>(
        self: &Rc<Self>,
        f: impl std::future::Future<Output = T> + 'static,
    ) -> tokio::sync::oneshot::Receiver<T> {
        if !self.watching.replace(true) {
            tokio::task::spawn_local(Self::watch_tasks(
                Rc::downgrade(self),
                Rc::clone(&self.spawned),
            ));
        }
        let (tx, rx) = tokio::sync::oneshot::channel();
        // Boxed, so tokio's task code is compiled once and not per future
        let task = async move {
            let _ = tx.send(f.await);
        }
        .boxed_local();
        self.tasks.borrow_mut().spawn_local(task);
        self.spawned.notify_one();
        rx
    }

    /// `spawn_task`, for a part that holds no orchestrator
    fn spawner(this: std::rc::Weak<Self>) -> launcher::Spawn {
        Box::new(move |task| {
            if let Some(this) = this.upgrade() {
                drop(this.spawn_task(task));
            }
        })
    }

    /// `spawn_task`, awaitable many times. Awaiters panic too, after the task,
    /// so `run()` sees the task's own message first.
    pub(super) fn shared<T: Clone + 'static>(
        self: &Rc<Self>,
        f: impl std::future::Future<Output = T> + 'static,
    ) -> Shared<LocalBoxFuture<'static, T>> {
        let rx = self.spawn_task(f);
        async move { rx.await.unwrap_or_else(|_| panic!("{AWAITED_PANIC}")) }
            .boxed_local()
            .shared()
    }

    /// Reaps spawned tasks, in or out of a run; a panic stops the run. The
    /// set yields tasks in the order they end. Weak, so it ends with the
    /// orchestrator.
    async fn watch_tasks(this: std::rc::Weak<Self>, spawned: Rc<Notify>) {
        loop {
            let ended = std::future::poll_fn(|cx| match this.upgrade() {
                None => std::task::Poll::Ready(None),
                Some(o) => {
                    let ended = o.tasks.borrow_mut().poll_join_next(cx);
                    ended.map(Some)
                }
            })
            .await;
            match ended {
                None => return,
                Some(Some(ended)) => match this.upgrade() {
                    Some(o) => o.reaped(ended),
                    None => return,
                },
                Some(None) => spawned.notified().await,
            }
        }
    }

    /// Reaps the tasks that already ended
    fn reap_tasks(&self) {
        while let Some(ended) = self.tasks.borrow_mut().try_join_next() {
            self.reaped(ended);
        }
    }

    fn reaped(&self, ended: Result<(), tokio::task::JoinError>) {
        if let Err(e) = ended
            && e.is_panic()
        {
            let message = panic_message(&*e.into_panic());
            self.panic.borrow_mut().get_or_insert(message);
            self.request_stop();
        }
    }

    /// A job's panic, which stops the run. An awaiter's message gives way to
    /// the spawned task's, and is not recorded, so `run()` still sees the task's.
    pub(crate) fn job_panicked(&self, message: String) -> String {
        self.reap_tasks();
        self.request_stop();
        if message == AWAITED_PANIC {
            return self.panic.borrow().clone().unwrap_or(message);
        }
        self.panic.borrow_mut().get_or_insert(message.clone());
        message
    }

    /// Resolves once an in-flight batch has reported its results
    pub async fn running_batch_done(&self) {
        let batch = self.state.borrow().running_batch.clone();
        if let Some(batch) = batch {
            batch.await;
        }
    }

    pub fn stop_requested(&self) -> bool {
        self.state.borrow().stop_requested
    }

    /// Milliseconds since the loops started and since they finished
    pub fn execution_times(&self) -> Option<(f64, f64)> {
        let (Some(start), Some(end)) = self.state.borrow().execution else {
            return None;
        };
        let ms = |at: Instant| at.elapsed().as_secs_f64() * 1000.0;
        Some((ms(start), ms(end)))
    }

    /// Each batch log `batchOutputAvailable` hears of: its batch and path
    pub fn take_batch_logs(&self) -> Vec<(String, String)> {
        std::mem::take(&mut self.state.borrow_mut().batch_logs)
    }

    /// JS's `startCommand`, init, the loops until done or stopped, cleanup,
    /// then `end_command`. An end that throws wins over the run's error, as
    /// in JS's `finally`
    pub async fn run(self: &Rc<Self>) -> anyhow::Result<Option<CommandEnd>> {
        // `getThreadPoolSize`
        let discrete = self.config.parallel;
        let continuous = self.graph.tasks().filter(|t| t.is_continuous()).count();
        self.start_command(discrete + continuous, discrete).await?;
        let this = Rc::clone(self);
        let ran = self
            .spawn_task(async move { this.run_to_end(discrete, continuous).await })
            .await;
        // A panic the watcher has not reaped yet, `run_to_end`'s own included
        self.reap_tasks();
        let panic = self.panic.borrow().clone();
        let ran = match panic {
            Some(message) => Err(anyhow::anyhow!("The task orchestrator panicked: {message}")),
            None => ran.expect("run_to_end ended"),
        };
        let ended = self.end_command().await?;
        match ran {
            Ok(()) => Ok(ended),
            Err(e) => Err(ended
                .and_then(|end| end.error)
                .map_or(e, anyhow::Error::msg)),
        }
    }

    async fn run_to_end(self: &Rc<Self>, discrete: usize, continuous: usize) -> anyhow::Result<()> {
        self.init().await?;
        let this = Rc::clone(self);
        // Spawned: a stop must not cancel a batch the coordinator awaits
        let mut loops = self.spawn_task(async move { this.run_loops(discrete, continuous).await });
        let stopped = tokio::select! {
            r = &mut loops => {
                match r {
                    // The loops left running must start nothing more
                    Ok(Err(e)) => {
                        self.request_stop();
                        return Err(e);
                    }
                    // A panic, which `run()` reports
                    Err(_) => {
                        self.request_stop();
                    }
                    Ok(Ok(())) => {}
                }
                false
            }
            _ = self.stopped() => true,
        };
        self.finish().await?;
        self.cleanup().await?;
        if stopped {
            // A batch reports its stopped tasks; the rest of the loops
            // are left behind, as JS's Promise.race leaves them
            self.running_batch_done().await;
        }
        Ok(())
    }

    /// JS's `startCommand`, then the Rust life cycles'
    pub async fn start_command(&self, total: usize, discrete: usize) -> anyhow::Result<()> {
        self.calls().start_command(total, discrete).await?;
        if let Some(life_cycles) = &self.config.life_cycles {
            life_cycles.start_command();
        }
        Ok(())
    }

    /// JS's `endCommand`, then the Rust life cycles', which it skips if JS's
    /// throws, as JS's composite does
    pub async fn end_command(&self) -> anyhow::Result<Option<CommandEnd>> {
        self.calls().end_command(&self.take_batch_logs()).await?;
        Ok(self.config.life_cycles.as_ref().map(|l| l.end_command()))
    }

    /// The statuses `run()` resolves to, in completion order
    pub fn completed_tasks(&self) -> Vec<(String, TaskStatus)> {
        let st = self.state.borrow();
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
            let mut holds = std::mem::take(&mut self.state.borrow_mut().readiness_holds);
            let rows = self.rows.as_deref();
            let readiness_elsewhere =
                |id: &str| rows.and_then(|rows| rows.readiness(id).ok().flatten());
            let mut oracle = StaticOracle {
                graph: &self.graph,
                project_graph: &self.project_graph,
                statics: &self.statics,
                readiness_elsewhere: &readiness_elsewhere,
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
        let (data, schedule) = futures::join!(calls.init(), async {
            self.schedule.borrow_mut().init(self.project_dependents())
        });
        let data = data?;
        schedule?;
        let remote = data
            .remote_cache
            .map(|kind| match (kind, &self.http_cache_source) {
                (RemoteCacheKind::Http, Some(source)) => source(),
                _ => Rc::new(JsRemoteCache(Rc::clone(&self.host))) as Remote,
            });
        if remote.is_none() && self.config.ci {
            let cache = Arc::clone(&self.cache);
            if !blocking(move || cache.files_in_sync()).await? {
                tracing::warn!(
                    "Unrecognized Cache Artifacts\n\nNx found unrecognized artifacts in the cache directory and will not be able to use them.\nNx can only restore artifacts it has metadata about.\nRead about this warning and how to address it here: https://nx.dev/troubleshooting/unknown-local-cache"
                );
            }
        }
        self.state.borrow_mut().remote = remote;
        self.schedule_next_tasks().await?;
        if self.config.tui_enabled {
            let timings = self.schedule.borrow().estimated_task_timings().clone();
            self.calls().show_estimated_timings(&timings).await?;
        }
        Ok(())
    }

    /// `run()` after `init()`, up to cleanup. The caller races it with a stop.
    pub async fn run_loops(
        self: &Rc<Self>,
        discrete: usize,
        continuous: usize,
    ) -> anyhow::Result<()> {
        self.state.borrow_mut().overflow_group_start = discrete + continuous;
        if let Some(life_cycles) = &self.config.life_cycles {
            life_cycles.start_run(&self.graph, discrete);
        }
        self.state.borrow_mut().execution.0 = Some(Instant::now());
        let this = Rc::clone(self);
        let coordinator = self.spawn_task(async move {
            this.execute_coordinator_loop(this.config.do_not_skip_cache, discrete)
                .await
        });
        let continuous_loops = (0..continuous).map(|_| {
            let this = Rc::clone(self);
            self.spawn_task(async move { this.execute_continuous_task_loop(continuous).await })
        });
        // As `Promise.all`, the first error ends the wait and the rest run on
        let loops = std::iter::once(coordinator)
            .chain(continuous_loops)
            .map(|rx| async move { rx.await.unwrap_or_else(|_| panic!("{AWAITED_PANIC}")) });
        futures::future::try_join_all(loops).await?;
        Ok(())
    }

    pub async fn finish(self: &Rc<Self>) -> anyhow::Result<()> {
        self.state.borrow_mut().execution.1 = Some(Instant::now());
        if !self.stop_requested() {
            let cache = Arc::clone(&self.cache);
            blocking(move || cache.finish_run()).await?;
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
            if self.state.borrow().bailed {
                let pending: Vec<SharedUnit> = self
                    .state
                    .borrow()
                    .pending_workers
                    .values()
                    .cloned()
                    .collect();
                join_all(pending).await;
                if self.stop_requested() {
                    break;
                }
                for idx in self.graph.indices() {
                    if !self.graph[idx].is_continuous() && !self.is_completed(idx) {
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
                self.state
                    .borrow_mut()
                    .hash_requested
                    .extend(unhashed.iter().copied());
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
                self.state.borrow_mut().running_batch = Some(running_batch);
                let result = self
                    .apply_from_cache_or_run_batch(do_not_skip_cache, batch, group_id)
                    .await;
                self.state.borrow_mut().running_batch = None;
                drop(batch_done);
                self.open_group(group_id);
                result?;
                continue;
            }

            if self.state.borrow().bailed {
                continue;
            }

            // 5. Dispatch cache misses as individual workers
            while {
                let st = self.state.borrow();
                st.pending_workers.len() - st.finishing_workers < parallelism
            } {
                let next = {
                    let graph = &self.graph;
                    let discrete = |t: TaskIdx| !graph[t].is_continuous();
                    self.schedule.borrow_mut().next_task(Some(&discrete))
                };
                let Some(task) = next else { break };
                let group_id = self.close_group();
                // Its slot frees at exit only if completing it can't change what
                // starts next (no dependents, no bail) and tasks overlap anyway
                let may_free_early =
                    parallelism > 1 && !self.config.bail && !self.graph.has_dependents(task);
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
            if !self.schedule.borrow().has_tasks() && self.state.borrow().pending_workers.is_empty()
            {
                break;
            }

            // 7. Wait for a worker to finish
            if self.state.borrow().readiness_settled {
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

    pub fn to_native_batch(&self, batch: &BatchGraph) -> super::napi::ScheduledBatch {
        let by_task = |edges: &[Vec<_>]| {
            let ids = batch.tasks.iter().map(|&i| self.id(i));
            ids.zip(edges.iter().cloned()).collect()
        };
        super::napi::ScheduledBatch {
            id: batch.id.clone(),
            executor_name: batch.executor_name.clone(),
            dependencies: by_task(&batch.dependencies),
            continuous_dependencies: by_task(&batch.continuous_dependencies),
            roots: batch.roots.iter().map(|&i| self.id(i)).collect(),
        }
    }

    pub(super) async fn wait_for_tasks(&self) {
        self.wake.notified().await;
    }

    pub(super) fn release_threads(&self) {
        self.wake.notify_waiters();
    }

    /// A verdict releases tasks the schedule has not admitted yet
    pub(super) async fn schedule_after_readiness(&self) -> anyhow::Result<()> {
        let settled = std::mem::take(&mut self.state.borrow_mut().readiness_settled);
        if settled {
            self.schedule_next_tasks_and_release_threads().await?;
        }
        Ok(())
    }

    // endregion

    // region processing

    /// `setTaskReadiness`, for the Rust life cycles and the TUI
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

    fn project_dependents(&self) -> HashMap<String, f64> {
        let projects = self.graph.tasks().map(|t| t.target.project.as_str());
        count_dependents(&self.project_graph, projects)
    }

    pub fn process_all_scheduled_tasks(self: &Rc<Self>) {
        let scheduled = self.schedule.borrow().scheduled_tasks().to_vec();
        self.process_tasks(&scheduled);
    }

    /// Reads the env of each task that has none yet, off this thread
    pub(super) async fn load_task_envs(&self, tasks: &[TaskIdx]) {
        let missing: Vec<(TaskIdx, DotEnvTarget)> = (self.task_envs.missing(tasks).into_iter())
            .map(|t| {
                let owner = self.statics[t].env_owner_target.as_ref();
                (t, DotEnvTarget::new(&self.graph[t], owner))
            })
            .collect();
        if missing.is_empty() {
            return;
        }
        let order: Vec<TaskIdx> = missing.iter().map(|(t, _)| *t).collect();
        let envs = Arc::clone(&self.task_envs);
        if let Err(e) = blocking(move || Ok(envs.load(missing))).await {
            for t in order {
                self.task_envs.record(t, Err(e.to_string()));
            }
        }
    }

    pub fn process_tasks(self: &Rc<Self>, tasks: &[TaskIdx]) {
        let pending: Vec<TaskIdx> = {
            let st = self.state.borrow();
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
        // `processTask`: hashes a task that has no hash yet, then fires
        // `scheduleTask`. Each task's error, if any; `Shared` clones it per awaiter
        let batch = self.shared(async move {
            this.load_task_envs(&tasks).await;
            // JS's `processTask` would expand a failed env forever
            let ready: Vec<TaskIdx> = tasks
                .iter()
                .copied()
                .filter(|&t| this.task_env(t).is_ok())
                .collect();
            let unhashed: Vec<TaskIdx> = {
                let st = this.state.borrow();
                ready
                    .iter()
                    .copied()
                    .filter(|&t| st.hashes[t].is_none())
                    .collect()
            };
            let mut failed: HashMap<TaskIdx, String> = HashMap::new();
            if !unhashed.is_empty()
                && let Err(e) = this.hash_tasks(&unhashed, false).await
            {
                // As JS's `processTask`, each task hashes alone once the group fails
                let retry: Vec<TaskIdx> = {
                    let st = this.state.borrow();
                    unhashed
                        .iter()
                        .copied()
                        .filter(|&t| st.hashes[t].is_none())
                        .collect()
                };
                if let [t] = retry[..] {
                    failed.insert(t, e.to_string());
                } else {
                    let alone = retry.iter().map(|&t| {
                        let this = &this;
                        async move { (t, this.hash_tasks(&[t], false).await) }
                    });
                    for (t, hashed) in join_all(alone).await {
                        if let Err(e) = hashed {
                            failed.insert(t, e.to_string());
                        }
                    }
                }
            }
            let scheduled = ready.into_iter().filter(|t| !failed.contains_key(t));
            let scheduled = join_all(scheduled.map(|t| {
                let this = &this;
                async move { (t, this.schedule_tasks(&[t]).await) }
            }))
            .await;
            for (t, result) in scheduled {
                if let Err(e) = result {
                    failed.insert(t, e.to_string());
                }
            }
            Rc::new(failed)
        });
        for idx in pending {
            let this = Rc::clone(self);
            let batch = batch.clone();
            let processed = self.shared(async move {
                let failed = batch.await;
                // `processTask` reads the env before it hashes
                this.task_env(idx)?;
                if let Some(error) = failed.get(&idx) {
                    return Err(error.clone());
                }
                Ok(this.hash(idx))
            });
            self.state.borrow_mut().processed.insert(idx, processed);
        }
    }

    /// Awaits a task's `processTask`, if it was processed
    pub(super) async fn processed(&self, idx: TaskIdx) -> anyhow::Result<()> {
        let processed = self.state.borrow().processed.get(&idx).cloned();
        if let Some(processed) = processed {
            processed.await.map_err(|e| anyhow!(e))?;
        }
        Ok(())
    }

    fn detect_task_invocation_loop(&self, idx: TaskIdx) -> Option<Vec<String>> {
        let tracker = self.tracker.as_ref()?;
        if self.state.borrow().registered_invocations.contains(&idx) {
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
                self.state.borrow_mut().registered_invocations.insert(idx);
                None
            }
            Some(chain) => Some(chain.into_iter().map(|r| r.task_id).collect()),
        }
    }

    pub(super) async fn check_task_invocation_loop(&self, idx: TaskIdx) -> anyhow::Result<()> {
        if let Some(chain) = self.detect_task_invocation_loop(idx) {
            self.calls()
                .report_invocation_loop(&chain, &self.graph[idx])
                .await?;
        }
        Ok(())
    }

    fn release_task_invocation(&self, idx: TaskIdx) {
        if !self.state.borrow_mut().registered_invocations.remove(&idx) {
            return;
        }
        if let Some(tracker) = &self.tracker {
            // Diagnostic only, like registration. A leftover row is swept as stale.
            let _ = tracker.unregister_task(self.pid, self.id(idx));
        }
    }

    // endregion

    // region cache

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
            let mut st = self.state.borrow_mut();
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
            let held_slot =
                !may_free_early || this.state.borrow_mut().worker_slots.remove(&task).is_some();
            if held_slot {
                this.open_group(group_id);
            } else {
                this.state.borrow_mut().finishing_workers -= 1;
            }
            this.state.borrow_mut().pending_workers.remove(&worker_id);
            // The removal may satisfy the coordinator's exit condition
            this.release_threads();
        });
        self.state
            .borrow_mut()
            .pending_workers
            .insert(worker_id, worker);
    }

    /// Routes a worker failure through the normal failure path, once
    pub(super) async fn handle_discrete_worker_failure(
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
        self.state.borrow_mut().persisted_outputs.remove(&task);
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
        let completed = self.state.borrow().completed.get(&task).copied();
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
        self.state
            .borrow_mut()
            .discrete_exit_handled
            .insert(task, exit_handled);

        let result = self
            .run_discrete(do_not_skip_cache, task, group_id, is_last_task)
            .await;
        self.state.borrow_mut().discrete_exit_handled.remove(&task);
        let _ = exit_tx.send(());
        result
    }

    /// Whether `runTask` gives run-commands the pty when the TUI is off
    pub(super) fn is_last_task(&self) -> bool {
        !self.schedule.borrow().has_tasks() && self.state.borrow().running_continuous.is_empty()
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
            let plan = self.launcher.throw_env_error(task, plan, is_last_task);
            let printed = plan.printed_by_host();
            let warnings = self.logged_warnings(&plan);
            self.state.borrow_mut().running_discrete.insert(task, false);
            let starting = [task];
            if invocation_loop.is_some() || logged.is_some() || !warnings.is_empty() {
                // After `startTasks`, as `TaskOrchestrator` does these; a loop exits the host
                self.pre_run_steps(&starting, group_id).await?;
                if let Some(chain) = &invocation_loop {
                    self.calls()
                        .report_invocation_loop(chain, &self.graph[task])
                        .await?;
                }
                if let Some(command) = logged {
                    let line = logged_command(&command, self.config.color_supported);
                    self.calls().write_task_output(&line, false).await?;
                }
                for warning in &warnings {
                    logger_warn(warning, self.config.color_supported);
                }
                (
                    self.launcher.run_planned(task, plan, is_last_task).await?,
                    printed,
                )
            } else {
                // Spawns without awaiting `startTasks`; the host queue still runs it first
                let (started, outcome) = futures::join!(
                    self.pre_run_steps(&starting, group_id),
                    self.launcher.run_planned(task, plan, is_last_task)
                );
                (started.and(outcome)?, printed)
            }
        };
        let stopping = self
            .state
            .borrow_mut()
            .running_discrete
            .remove(&task)
            .unwrap_or(false);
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
            let mut st = self.state.borrow_mut();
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

    /// Stamps the end of a task Rust stopped, which JS hears with `endTasks`
    pub(super) fn stamp_stopped_at(&self, task: TaskIdx) {
        let mut st = self.state.borrow_mut();
        st.times.entry(task).or_default().1 = Some(now_ms());
        st.stopped_at.insert(task);
    }

    /// `getPrintableCommandArgsForTask(task).join(' ')`, without the overrides
    /// where JS could not read them
    pub(super) fn printed_command(&self, task: TaskIdx) -> String {
        let t = &self.graph[task];
        let json = self.statics[task].fork_message.as_deref();
        json.and_then(|json| printable_command(t, json))
            .unwrap_or_else(|| format!("run {}:{}", t.target.project, t.target.target))
    }

    /// A batch worker's times for a task, which JS's `Task` gets at `endTasks`
    pub(super) fn set_times(&self, task: TaskIdx, start: Option<f64>, end: Option<f64>) {
        let mut st = self.state.borrow_mut();
        st.times.insert(task, (start, end));
        st.reported_times.insert(task);
    }

    // endregion

    // region groups

    // endregion

    // region stop

    pub(super) async fn kill(self: &Rc<Self>, idx: TaskIdx) {
        if !self.launcher.kill_spawned(idx, None).await {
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
fn printable_command(task: &Task, json: &str) -> Option<String> {
    use nx_js_value::JsValue;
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
    let target = match task.target.target.contains(':') {
        true => format!("\"{}\"", task.target.target),
        false => task.target.target.clone(),
    };
    let configuration = match task.target.configuration.as_deref() {
        Some(c) if !c.is_empty() => format!(":{c}"),
        _ => String::new(),
    };
    let mut args = vec![
        "run".to_string(),
        format!("{}:{target}{configuration}", task.target.project),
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
