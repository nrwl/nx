use super::*;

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
    pub life_cycles: Option<super::super::life_cycles::LifeCycleSet>,
    /// `process.execPath`
    pub exec_path: String,
    /// `forkedNodeArgv(cli)`, through `fork.js` on Windows, which forked
    /// executors run
    pub fork_argv: Vec<String>,
    /// Where forked executors run
    pub fork_cwd: String,
    pub batch_worker: Option<BatchWorker>,
}

pub(super) type SharedHash = Shared<LocalBoxFuture<'static, Result<Option<String>, String>>>;
pub(super) type SharedUnit = Shared<LocalBoxFuture<'static, ()>>;

#[derive(Default)]
pub(super) struct State {
    pub(super) hashes: PerTask<Option<String>>,
    pub(super) processed: HashMap<TaskIdx, SharedHash>,
    /// Sent to step 1's `hashTasks`, so it asks once per task
    pub(super) hash_requested: HashSet<TaskIdx>,
    /// Hashes confirmed absent from the cache this run; see `cacheMissedHashes`
    pub(super) cache_missed_hashes: HashSet<String>,
    pub(super) completed: HashMap<TaskIdx, TaskStatus>,
    pub(super) completed_order: Vec<TaskIdx>,
    /// Each task's start and end, as its JS `Task` carries them
    pub(super) times: HashMap<TaskIdx, (Option<f64>, Option<f64>)>,
    /// Tasks a batch worker reported times for, until `endTasks` hands JS `times`
    pub(super) reported_times: HashSet<TaskIdx>,
    /// Tasks Rust stopped, until `endTasks` hands JS their `times`' end
    pub(super) stopped_at: HashSet<TaskIdx>,
    pub(super) batches: BatchState,
    pub(super) workers: WorkerState,
    pub(super) groups: Vec<bool>,
    pub(super) overflow_group_start: usize,
    /// Tasks whose terminal output file this run wrote
    pub(super) persisted_outputs: HashSet<TaskIdx>,
    /// When the loops started and finished, for JS's `task-execution` measure
    pub(super) execution: (Option<Instant>, Option<Instant>),
    pub(super) bailed: bool,
    pub(super) stop_requested: bool,
    pub(super) readiness_settled: bool,
    /// Finished tasks whose `endTasks` is in flight with `postRunSteps`
    pub(super) ending: HashSet<TaskIdx>,
    pub(super) registered_invocations: HashSet<TaskIdx>,
    pub(super) readiness_holds: Vec<String>,
    pub(super) cleanup: Option<Shared<LocalBoxFuture<'static, Result<(), String>>>>,
    pub(super) continuous: ContinuousState,
    /// From `init`: the remote cache, if any
    pub(super) remote: Option<Remote>,
    /// Files the cache wrote for each task, until the daemon records them
    pub(super) output_files: HashMap<TaskIdx, Vec<OutputFile>>,
}

#[derive(Default)]
pub(super) struct ContinuousState {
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
}

#[derive(Default)]
pub(super) struct WorkerState {
    pub(super) pending_workers: HashMap<u64, SharedUnit>,
    /// Group of each worker that may give its slot back early, until it does
    pub(super) worker_slots: HashMap<TaskIdx, usize>,
    /// Pending workers that gave their slot back and only finish post-run steps
    pub(super) finishing_workers: usize,
    pub(super) next_worker_id: u64,
    /// Running discrete tasks and whether they are being stopped
    pub(super) running_discrete: HashMap<TaskIdx, bool>,
    pub(super) discrete_exit_handled: HashMap<TaskIdx, SharedUnit>,
}

#[derive(Default)]
pub(super) struct BatchState {
    /// `batchOutputAvailable`'s calls, made once the run ends
    pub(super) batch_logs: Vec<(String, String)>,
    /// Resolves once the batch the coordinator is running has reported
    pub(super) running_batch: Option<SharedUnit>,
    /// Folds rendered for each batch id, which labels a re-run's fold
    pub(super) batch_fold_renders: HashMap<String, usize>,
}
