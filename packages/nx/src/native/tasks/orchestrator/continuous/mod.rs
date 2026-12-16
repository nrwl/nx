//! Port of the continuous-task and readiness regions of `TaskOrchestrator`.
//! This thread plans, runs and probes every server.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::ffi::OsString;
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures::FutureExt;
use tokio::sync::{oneshot, watch};
use tokio_util::sync::CancellationToken;

use crate::native::tasks::executor_options::{
    CombineError, ExecutorOptions, combine_options_for_executor,
};
use crate::native::tasks::readiness::ReadinessProbe;
use crate::native::tasks::running_tasks_service::TaskReadiness;
use nx_js_value::JsValue;

use super::host::{JsHandle, TaskResult, TaskStatus, TuiTaskStatus};
use super::launcher::{Forwarded, PlannedLaunch, PreparedLaunch, SpawnedTask};
use crate::native::tasks::graph::{EdgeKind, TaskIdx};
use crate::native::tasks::readiness::ready_when::{
    self, DEFAULT_READY_TIMEOUT, NormalizeError, NormalizedReadyWhen, ReadyCheck, ReadyWhenConfig,
    ReadyWhenData,
};
use napi::Either;
use ready_signal::{ReadySignal, ReadySignalServer};

use super::command_planning;
use super::launcher::{cannot_run_message, logged_command};
use super::{Orchestrator, ProcessEnv, SharedUnit, logger_warn};

/// Exit codes of a task ended by SIGHUP, SIGINT, SIGQUIT or SIGTERM
mod launch;
mod readiness;
pub(super) mod ready_signal;

const EXPECTED_TERMINATION_SIGNALS: [i32; 4] = [129, 130, 131, 143];

/// `ReadyWhenWait`, as the host reads it from config
#[derive(Debug, Clone)]
pub struct ReadyWait {
    pub timeout: Duration,
    /// `readinessTimeoutError`'s message
    pub timeout_message: String,
}

/// What `getReadyWhenWait` says about a producer
#[derive(Debug, Clone)]
pub enum ProducerWait {
    Wait(ReadyWait),
    /// No `readyWhen`: waiters run once it has started
    None,
    /// It threw. `invalid_ready_when`: an `InvalidReadyWhenError`, which a
    /// producer owned elsewhere survives
    Invalid {
        message: String,
        invalid_ready_when: bool,
        /// The wait for a row an owner elsewhere settles
        row_wait: ReadyWait,
    },
}

/// What a waiter reads of a producer's readyWhen: `TaskStatic`'s fields, or
/// for a producer outside this graph what JS sends
#[derive(Debug, Clone, Default)]
pub struct ProducerReadyWhen {
    pub has_config: bool,
    pub inputs: Option<Arc<ReadyWhenInputs>>,
    /// What reading its executor threw
    pub error: Option<String>,
}

impl ProducerReadyWhen {
    /// Why a producer with a readyWhen but no inputs Rust reads fails: the
    /// error `getReadyWhenInputs` throws first, as it reads the executor's schema
    fn unread(&self, id: &str) -> Option<String> {
        if !self.has_config || self.inputs.is_some() {
            return None;
        }
        Some(self.error.clone().unwrap_or_else(|| {
            cannot_run_message(id, "Rust cannot read what its readyWhen reads exactly")
        }))
    }
}

/// Why a readiness wait ended without the producer being ready
#[derive(Debug, Clone)]
pub enum ReadinessError {
    /// `ProducerFailedError`: the row says it failed
    ProducerFailed(String),
    /// `NotReadyError`: it exited or was stopped first
    NotReady(String),
    Other(String),
}

impl ReadinessError {
    pub fn message(&self) -> &str {
        match self {
            Self::ProducerFailed(m) | Self::NotReady(m) | Self::Other(m) => m,
        }
    }

    fn not_ready(task_id: &str, reason: &str) -> Self {
        Self::NotReady(format!(
            "Task \"{task_id}\" {reason} before it became ready."
        ))
    }
}

type Verdict = Option<Result<(), ReadinessError>>;

/// `ReadinessState`: settles once, then a restart arms a new one
struct Readiness {
    settled: bool,
    verdict: watch::Sender<Verdict>,
    /// Aborts this process's row polls; JS aborts its own probe
    aborted: Rc<Cell<bool>>,
    /// Cancels the probe this thread runs
    probe: Option<CancellationToken>,
}

/// What `ContinuousTasks` reads of the run's options
pub(super) struct ContinuousConfig {
    pub tui_enabled: bool,
    pub prints_task_output: bool,
    pub tui: Option<crate::native::tui::lifecycle::AppLifeCycle>,
    pub workspace_root: std::path::PathBuf,
    pub process_env: ProcessEnv,
    pub ready_signal_socket: Option<Result<String, String>>,
}

#[derive(Default)]
struct ContinuousState {
    running_continuous: HashMap<TaskIdx, ContinuousEntry>,
    /// Group and claim of each continuous task started, kept past its entry
    continuous_groups: HashMap<TaskIdx, (usize, bool)>,
    continuous_exit_handled: HashMap<TaskIdx, SharedUnit>,
    continuous_exit_senders: HashMap<TaskIdx, tokio::sync::oneshot::Sender<()>>,
    /// The JS handles to the continuous tasks this thread runs, until they exit
    js_handles: HashMap<TaskIdx, Rc<dyn JsHandle>>,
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
}

/// Owns the readiness of the continuous tasks this thread runs or waits on
pub(super) struct ContinuousTasks {
    config: ContinuousConfig,
    readiness: RefCell<HashMap<TaskIdx, Readiness>>,
    /// The probes this thread runs, which a stop waits for
    probe_runs: RefCell<Vec<SharedUnit>>,
    ready_signal: RefCell<Option<Rc<ReadySignalServer>>>,
    /// A readiness failure's completion, awaited by the producer's exit
    readiness_failures: RefCell<HashMap<TaskIdx, SharedUnit>>,
    /// Why a producer failed its check, appended to its kept output
    readiness_failure_reasons: RefCell<HashMap<TaskIdx, String>>,
    /// Producers whose hold was logged; each is logged once
    waiting_logged: RefCell<HashSet<String>>,
    pub(super) ready_urls: RefCell<HashMap<String, String>>,
    state: RefCell<ContinuousState>,
}

impl ContinuousTasks {
    pub(super) fn new(config: ContinuousConfig) -> Self {
        Self {
            config,
            readiness: RefCell::default(),
            probe_runs: RefCell::default(),
            ready_signal: RefCell::default(),
            readiness_failures: RefCell::default(),
            readiness_failure_reasons: RefCell::default(),
            waiting_logged: RefCell::default(),
            ready_urls: RefCell::default(),
            state: RefCell::default(),
        }
    }

    /// The next continuous group: past the discrete ones, so they never share one
    pub(super) fn next_group_id(&self, parallel: usize) -> usize {
        let mut st = self.state.borrow_mut();
        let id = parallel + st.continuous_tasks_started;
        st.continuous_tasks_started += 1;
        id
    }

    pub(super) fn tasks_started(&self) -> usize {
        self.state.borrow().continuous_tasks_started
    }

    pub(super) fn any_running(&self) -> bool {
        !self.state.borrow().running_continuous.is_empty()
    }

    pub(super) fn is_running(&self, task: TaskIdx) -> bool {
        self.state.borrow().running_continuous.contains_key(&task)
    }

    fn running_group(&self, task: TaskIdx) -> Option<usize> {
        let st = self.state.borrow();
        st.running_continuous.get(&task).map(|entry| entry.group_id)
    }

    fn stopping_reason(&self, task: TaskIdx) -> Option<StopReason> {
        let st = self.state.borrow();
        st.running_continuous
            .get(&task)
            .and_then(|e| e.stopping_reason)
    }

    /// Whether it was still running
    fn remove_running(&self, task: TaskIdx) -> bool {
        self.state
            .borrow_mut()
            .running_continuous
            .remove(&task)
            .is_some()
    }

    fn insert_running(&self, task: TaskIdx, group_id: usize, owns: bool) {
        let (exit_tx, exit) = gate();
        let mut st = self.state.borrow_mut();
        let seq = st.continuous_seq;
        st.continuous_seq += 1;
        st.running_continuous.insert(
            task,
            ContinuousEntry {
                seq,
                group_id,
                owns_running_tasks_service: owns,
                stopping_reason: None,
            },
        );
        st.continuous_groups.insert(task, (group_id, owns));
        st.continuous_exit_handled.insert(task, exit);
        st.continuous_exit_senders.insert(task, exit_tx);
    }

    pub(super) fn drain_running(&self) -> Vec<(TaskIdx, ContinuousEntry)> {
        let mut continuous: Vec<(TaskIdx, ContinuousEntry)> =
            self.state.borrow_mut().running_continuous.drain().collect();
        continuous.sort_unstable_by_key(|(_, entry)| entry.seq);
        continuous
    }

    fn mark_unneeded(&self, needed: &HashSet<TaskIdx>) -> Vec<TaskIdx> {
        let mut st = self.state.borrow_mut();
        let mut unneeded: Vec<(usize, TaskIdx)> = st
            .running_continuous
            .iter_mut()
            .filter(|(t, _)| !needed.contains(t))
            .map(|(t, entry)| {
                // Its exit reads this and completes it as stopped, not failed
                entry.stopping_reason = Some(StopReason::Fulfilled);
                (entry.seq, *t)
            })
            .collect();
        unneeded.sort_unstable();
        unneeded.into_iter().map(|(_, t)| t).collect()
    }

    fn group_of(&self, task: TaskIdx) -> Option<(usize, bool)> {
        self.state.borrow().continuous_groups.get(&task).copied()
    }

    fn exit_handled(&self, task: TaskIdx) -> Option<SharedUnit> {
        self.state
            .borrow()
            .continuous_exit_handled
            .get(&task)
            .cloned()
    }

    fn exit_sender(&self, task: TaskIdx) -> Option<oneshot::Sender<()>> {
        self.state
            .borrow_mut()
            .continuous_exit_senders
            .remove(&task)
    }

    async fn exit_and_commands_handled(&self, task: TaskIdx) {
        let exit = self.exit_handled(task);
        if let Some(exit) = exit {
            exit.await;
        }
        let left = self
            .state
            .borrow()
            .continuous_commands_left
            .get(&task)
            .cloned();
        if let Some(left) = left {
            left.await;
        }
    }

    fn open_start_gate(&self, task: TaskIdx) -> oneshot::Sender<()> {
        let (gate_tx, gate) = gate();
        self.state
            .borrow_mut()
            .continuous_start_gates
            .insert(task, gate);
        gate_tx
    }

    fn close_start_gate(&self, task: TaskIdx, gate_tx: oneshot::Sender<()>) {
        self.state.borrow_mut().continuous_start_gates.remove(&task);
        let _ = gate_tx.send(());
    }

    fn start_gate(&self, task: TaskIdx) -> Option<SharedUnit> {
        self.state
            .borrow()
            .continuous_start_gates
            .get(&task)
            .cloned()
    }

    fn add_run(&self, task: TaskIdx, run: SharedUnit) {
        self.state.borrow_mut().continuous_runs.insert(task, run);
    }

    fn has_run(&self, task: TaskIdx) -> bool {
        self.state.borrow().continuous_runs.contains_key(&task)
    }

    fn remove_run(&self, task: TaskIdx) {
        self.state.borrow_mut().continuous_runs.remove(&task);
    }

    pub(super) fn run_tasks(&self) -> Vec<TaskIdx> {
        self.state
            .borrow()
            .continuous_runs
            .keys()
            .copied()
            .collect()
    }

    pub(super) fn runs(&self) -> Vec<SharedUnit> {
        self.state
            .borrow()
            .continuous_runs
            .values()
            .cloned()
            .collect()
    }

    fn add_js_handle(&self, task: TaskIdx, js_handle: Rc<dyn JsHandle>) {
        self.state.borrow_mut().js_handles.insert(task, js_handle);
    }

    fn take_js_handle(&self, task: TaskIdx) -> Option<Rc<dyn JsHandle>> {
        self.state.borrow_mut().js_handles.remove(&task)
    }

    fn open_commands_left(&self, task: TaskIdx) -> oneshot::Sender<()> {
        let (gone_tx, gone) = gate();
        self.state
            .borrow_mut()
            .continuous_commands_left
            .insert(task, gone);
        gone_tx
    }

    fn close_commands_left(&self, task: TaskIdx, gone_tx: oneshot::Sender<()>) {
        self.state
            .borrow_mut()
            .continuous_commands_left
            .remove(&task);
        let _ = gone_tx.send(());
    }

    fn add_shared(&self, task: TaskIdx, detached: Rc<Cell<bool>>) {
        self.state.borrow_mut().shared_tasks.insert(task, detached);
    }

    fn remove_shared(&self, task: TaskIdx) -> Option<Rc<Cell<bool>>> {
        self.state.borrow_mut().shared_tasks.remove(&task)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum StopReason {
    Fulfilled,
    Interrupted,
    Crashed,
}

#[derive(Debug, Clone)]
pub(super) struct ContinuousEntry {
    /// Start order: JS walks these in insertion order
    pub seq: usize,
    pub group_id: usize,
    pub owns_running_tasks_service: bool,
    pub stopping_reason: Option<StopReason>,
}

/// What `startContinuousTask` hands back
pub enum StartOutcome {
    /// A `NativeRunningTask` stands for it
    Started,
    /// Another Nx process runs it, which this thread watches: a
    /// `SharedRunningTask` stands for it
    Shared,
    /// It did not start: a `NoopChildProcess` with this output
    Noop(String),
}

/// What `getReadinessCheck` resolved about a server's own check
#[derive(Debug, Clone, Default)]
pub struct LaunchCheck {
    /// A probe was resolved
    pub probe: bool,
    pub unchecked_reason: Option<String>,
    pub ready_on_start: bool,
}

/// What `getReadyWhenInputs` reads, as JS sends it
#[derive(Debug)]
pub struct ReadyWhenInputs {
    pub(super) config: ReadyWhenConfig,
    run_commands: bool,
    /// Holds `overrides`, `configuration`, `options` and `configurations`
    task: JsValue,
    schema: Arc<JsValue>,
    project_root: String,
    project_name: String,
    relative_cwd: String,
}

impl ReadyWhenInputs {
    pub fn parse(
        json: &str,
        schemas: &[Option<Arc<JsValue>>],
        config: ReadyWhenConfig,
    ) -> Option<Self> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Fields {
            run_commands: bool,
            schema: usize,
            project_root: String,
            project_name: String,
            relative_cwd: String,
        }
        let fields: Fields = serde_json::from_str(json).ok()?;
        if ready_when::nests_too_deep(&config) {
            return None;
        }
        Some(Self {
            config,
            run_commands: fields.run_commands,
            task: serde_json::from_str(json).ok()?,
            schema: Arc::clone(schemas.get(fields.schema)?.as_ref()?),
            project_root: fields.project_root,
            project_name: fields.project_name,
            relative_cwd: fields.relative_cwd,
        })
    }
}

/// A server this thread plans, with what its `readyWhen` reads
struct RustLaunch {
    ready_when: Option<(Arc<ReadyWhenInputs>, ReadyWhenData)>,
}

/// `getReadinessCheck` for a task another process runs
#[derive(Debug, Clone, Default)]
pub struct SharedCheck {
    pub wait_timeout_ms: Option<u64>,
    pub wait_timeout_message: Option<String>,
    pub unchecked_reason: Option<String>,
}

/// A server's check, its probe here, and its plan here with the command it logs
type Prepared = (LaunchCheck, Option<RustProbe>, PlannedLaunch);

/// JS reads a number past `f64`'s range in a token, where JSON writes null
fn is_finite(value: &JsValue) -> bool {
    match value {
        JsValue::Number(n) => n.is_finite(),
        JsValue::Array(items) => items.iter().all(is_finite),
        JsValue::Object(object) => object.entries().all(|(_, value)| is_finite(value)),
        JsValue::Null | JsValue::Bool(_) | JsValue::String(_) => true,
    }
}

/// A probe this thread runs, and the env its server starts with
struct RustProbe {
    ready_when: NormalizedReadyWhen,
    env: HashMap<String, String>,
}

/// A probe's outcome, as JS reports it
#[derive(Debug, Clone)]
pub enum ProbeVerdict {
    Ready { url: Option<String> },
    Failed { message: String, not_ready: bool },
}

fn verbose() -> bool {
    std::env::var("NX_VERBOSE_LOGGING").as_deref() == Ok("true")
}

impl Orchestrator {
    // region loop

    pub(super) async fn execute_continuous_task_loop(
        self: &Rc<Self>,
        continuous_task_count: usize,
    ) -> anyhow::Result<()> {
        loop {
            if !self.schedule.borrow().has_tasks()
                || self.state.borrow().bailed
                || self.stop_requested()
            {
                return Ok(());
            }

            self.schedule_after_readiness().await?;
            self.process_all_scheduled_tasks();

            let next = {
                let graph = &self.graph;
                let continuous = |t: TaskIdx| graph[t].is_continuous();
                self.schedule.borrow_mut().next_task(Some(&continuous))
            };
            if let Some(task) = next {
                let group_id = self.continuous.next_group_id(self.config.parallel);
                self.start_continuous_task(task, group_id, None).await?;

                if self
                    .config
                    .initiating_task_ids
                    .contains(self.graph.id(task))
                {
                    let exit = self.continuous.exit_handled(task);
                    if let Some(exit) = exit {
                        exit.await;
                    }
                }
                if self.continuous.tasks_started() >= continuous_task_count {
                    return Ok(());
                }
                continue;
            }

            if self.continuous.tasks_started() >= continuous_task_count {
                return Ok(());
            }
            if self.state.borrow().readiness_settled {
                continue;
            }
            self.wait_for_tasks().await;
        }
    }

    // endregion

    // region start

    /// `js_handle`: the `RunningTask` a caller of `startContinuousTask` keeps
    pub async fn start_continuous_task(
        self: &Rc<Self>,
        task: TaskIdx,
        group_id: usize,
        js_handle: Option<Rc<dyn JsHandle>>,
    ) -> anyhow::Result<StartOutcome> {
        let id = self.id(task);
        if self.running_elsewhere(&id)? {
            return self.start_shared_task(task, group_id).await;
        }

        // Claimed before the work below, so a sibling process does not start
        // a duplicate while this one prepares
        self.claim_row(&id)?;

        let prepared: Result<Prepared, ReadinessError> = async {
            let other = |e: anyhow::Error| ReadinessError::Other(format!("{e:#}"));
            self.processed(task).await.map_err(other)?;
            let launch = self.prepare_launch(task).await?;
            self.wait_for_ready_dependencies(task).await?;
            let url_env = self
                .continuous
                .ready_url_env(self.config.ready_producers.get(self.graph.id(task)));
            self.resolve_launch(task, launch, url_env).await
        }
        .await;
        let (check, probe, planned) = match prepared {
            Ok(prepared) => prepared,
            Err(e) => {
                self.release_row(&id)?;
                if let ReadinessError::ProducerFailed(_) = e {
                    self.skip_waiter(task, group_id).await?;
                    return Ok(StartOutcome::Noop(String::new()));
                }
                return self
                    .fail_task_before_start(task, group_id, e.message(), false)
                    .await;
            }
        };
        // Skipped by a failed dependency's propagation while waiting
        if self.is_completed(task) {
            self.release_row(&id)?;
            return Ok(StartOutcome::Noop(String::new()));
        }

        // An exit reported before the entry below exists waits for it
        let gate_tx = self.continuous.open_start_gate(task);
        let started: anyhow::Result<()> = async {
            self.pre_run_steps(&[task], group_id).await?;
            self.check_task_invocation_loop(task).await?;
            let is_last_task =
                !self.schedule.borrow().has_tasks() && !self.continuous.any_running();
            if check.probe {
                self.arm_readiness(task);
            }
            if let Some(command) = planned.logged_command() {
                let line = logged_command(command, self.config.color_supported);
                self.calls().write_task_output(&line, false).await?;
            }
            for warning in self.launcher.planned_warnings(&planned) {
                logger_warn(&warning, self.config.color_supported);
            }
            let launch = self.launcher.prepare_run(task, planned, is_last_task);
            let handle = Rc::clone(launch.handle());
            // From its first header: JS keeps what comes before a caller subscribes
            if let Some(js_handle) = js_handle {
                self.watch_continuous_output(task, js_handle);
            }
            if let Some(probe) = probe {
                self.spawn_probe(task, probe.ready_when, &handle);
            }
            // A stop during the calls above found nothing to kill: it never starts
            if self.stop_requested() || self.state.borrow().cleanup.is_some() {
                handle.mark_killed(None);
            }
            let this = Rc::clone(self);
            let warning = check.unchecked_reason.clone();
            let started = handle;
            let run = self.shared(async move {
                this.run_continuous(task, launch, warning).await;
            });
            self.continuous.add_run(task, run);
            // As `runTask` is awaited: its command prints before a hold on it
            started.wait_started().await;
            self.schedule
                .borrow_mut()
                .mark_continuous_task_started(task);
            if check.unchecked_reason.is_some() {
                // Its run warns once its pane exists. No probe settles the
                // row, and a waiter elsewhere polls it
                self.publish_readiness(&id, TaskReadiness::Failed, None)
                    .await;
            }
            if check.ready_on_start {
                self.record_readiness(task, TaskReadiness::Ready, None)
                    .await?;
                self.arm_readiness(task);
                self.settle_readiness(task, Ok(()));
            }
            Ok(())
        }
        .await;
        if let Err(e) = started {
            self.continuous.close_start_gate(task, gate_tx);
            if self.continuous.has_run(task) {
                // Its run releases the claim as it ends
                self.launcher.kill_spawned(task, None).await;
            } else {
                // Nothing releases the claim until the entry below exists
                self.release_row(&id)?;
            }
            return Err(e);
        }
        self.continuous.insert_running(task, group_id, true);
        self.continuous.close_start_gate(task, gate_tx);

        self.schedule_next_tasks_and_release_threads().await?;
        Ok(StartOutcome::Started)
    }

    async fn start_shared_task(
        self: &Rc<Self>,
        task: TaskIdx,
        group_id: usize,
    ) -> anyhow::Result<StartOutcome> {
        let id = self.id(task);
        // This branch never reads the hash, so a failure to compute it is dropped
        if let Some(processed) = self.state.borrow().processed.get(&task).cloned() {
            self.spawn_task(async move {
                let _ = processed.await;
            });
        }
        let check = match self.shared_readiness_check(task).await {
            Ok(check) => check,
            Err(e) => {
                return self
                    .fail_task_before_start(task, group_id, &format!("{e:#}"), false)
                    .await;
            }
        };
        self.pre_run_steps(&[task], group_id).await?;
        if self.config.tui_enabled {
            self.calls()
                .set_task_status(&id, TaskStatus::Success, Some(TuiTaskStatus::Shared))
                .await?;
        }

        let gate_tx = self.continuous.open_start_gate(task);
        self.watch_shared_task(task).await?;
        if let Some(reason) = &check.unchecked_reason {
            self.continuous
                .warn_unchecked_readiness(&id, reason)
                .await?;
        }
        if let (Some(timeout_ms), Some(timeout_message)) =
            (check.wait_timeout_ms, check.wait_timeout_message)
        {
            let aborted = self.arm_readiness(task);
            // JS settles an already-ready row before any other task runs
            if let Ok(Some(TaskReadiness::Ready)) = self.row_readiness(&id) {
                if let Some(url) = self.row_ready_url(&id).await {
                    self.continuous
                        .ready_urls
                        .borrow_mut()
                        .insert(id.clone(), url);
                }
                self.settle_readiness(task, Ok(()));
                self.set_task_readiness(&id, TaskReadiness::Ready).await?;
            } else {
                let wait = ReadyWait {
                    timeout: Duration::from_millis(timeout_ms),
                    timeout_message,
                };
                let this = Rc::clone(self);
                let producer = id.clone();
                // A row already settled settles before the next schedule pass, as
                // the first poll does in JS
                let (first_tx, first_pass) = tokio::sync::oneshot::channel::<()>();
                self.spawn_task(async move {
                    let first_tx = RefCell::new(Some(first_tx));
                    let polled = this
                        .poll_readiness_row(
                            &producer,
                            &wait,
                            Some(&aborted),
                            true,
                            false,
                            Some(&first_tx),
                        )
                        .await;
                    let first_pass_done = || {
                        if let Some(tx) = first_tx.borrow_mut().take() {
                            let _ = tx.send(());
                        }
                    };
                    if aborted.get() {
                        first_pass_done();
                        return;
                    }
                    match polled {
                        Ok(_) => {
                            this.settle_readiness(task, Ok(()));
                            first_pass_done();
                        }
                        Err(e) => {
                            first_pass_done();
                            let _ = this.fail_readiness(task, e).await;
                        }
                    }
                });
                let _ = first_pass.await;
            }
        }
        self.continuous.insert_running(task, group_id, false);
        self.continuous.close_start_gate(task, gate_tx);

        // Already running in another process, so the next tasks can go
        self.schedule
            .borrow_mut()
            .mark_continuous_task_started(task);
        self.schedule_next_tasks_and_release_threads().await?;
        Ok(StartOutcome::Shared)
    }

    /// Runs a planned continuous task, then hands its exit on as the host's
    /// exit handlers do. `unchecked`: the reason to warn it has no readiness
    /// check, once the TUI has its pane, which would drop an earlier warning.
    async fn run_continuous(
        self: &Rc<Self>,
        task: TaskIdx,
        launch: PreparedLaunch,
        unchecked: Option<String>,
    ) {
        let id = self.id(task);
        let printed = launch.printed_by_host();
        let written = launch.writes_own_output();
        let handle = Rc::clone(launch.handle());
        let warn = async {
            if let Some(reason) = &unchecked {
                handle.wait_started().await;
                self.continuous
                    .warn_unchecked_readiness(&id, reason)
                    .await?;
            }
            anyhow::Ok(())
        };
        let (ran, warned) = futures::join!(self.launcher.run_prepared(launch), warn);
        let (code, output) = match ran {
            Ok(outcome) => (outcome.code, outcome.terminal_output),
            Err(e) => (1, format!("{e:#}")),
        };
        // A `readyWhen` match ends the run with commands still running
        let commands_left = handle.commands_left();
        // Read before the drain below drops its watch
        let js_handle = handle.has_js_handle();
        let handled: anyhow::Result<()> = async {
            // Each failure is logged, so its exit is still handled
            if let Err(e) = warned {
                tracing::debug!("Failed to warn about {id}: {e:#}");
            }
            // Released first, so a failed output call cannot strand its row
            if let Err(e) = self.release_row(&id) {
                tracing::debug!("Failed to release {id}: {e:#}");
            }
            // The reason it failed is appended to the output
            self.continuous.readiness_failure_settled(task).await;
            // A JS handle hears all of its output before the exit
            if commands_left {
                handle.output_flushed().await;
                self.outlive_exit(task, &handle);
            } else {
                handle.output_drained().await;
                // Its commands may have ended since its run did
                self.launcher.forget(task, &handle);
            }
            let failure = self.continuous.readiness_failure_reason(task);
            if let Err(e) = self
                .keep_continuous_output(task, code, &output, failure, printed, written)
                .await
            {
                tracing::debug!("Failed to keep the output of {id}: {e:#}");
            }
            let js_handle = self.continuous.take_js_handle(task).filter(|_| js_handle);
            if let Some(js_handle) = js_handle {
                js_handle.exit(code, &output).await;
            }
            self.handle_continuous_task_exit(task, code).await
        }
        .await;
        self.continuous.remove_run(task);
        if let Err(e) = handled {
            tracing::debug!("Failed to handle the exit of {id}: {e:#}");
        }
    }

    /// As `runTask` does when a continuous task exits: prints output that was
    /// not streamed and leaves it at the terminal output path, with why it
    /// failed its check
    async fn keep_continuous_output(
        &self,
        task: TaskIdx,
        code: i32,
        output: &str,
        readiness_failure: Option<String>,
        print: bool,
        written_by_child: bool,
    ) -> anyhow::Result<()> {
        if print && !self.statics[task].stream_output {
            self.print_planned_output(&self.id(task), code, output)
                .await?;
        }
        let Some(hash) = self.hash(task) else {
            return Ok(());
        };
        let cache = Arc::clone(&self.cache);
        let output = output.to_string();
        super::caching::blocking(move || {
            // A fork that writes its own output leaves its file
            if !written_by_child {
                cache.write_terminal_output(&hash, &output)?;
            }
            let kept = || -> std::io::Result<()> {
                if let Some(reason) = readiness_failure {
                    cache.append_terminal_output(&hash, &format!("\n{reason}\n"))?;
                }
                let size = cache.terminal_output_size(&hash)?;
                cache
                    .record_terminal_outputs(vec![(hash, size)])
                    .map_err(std::io::Error::other)
            };
            // As JS's exit handler, which could not throw here
            let _ = kept();
            anyhow::Ok(())
        })
        .await?;
        if !written_by_child {
            self.state.borrow_mut().persisted_outputs.insert(task);
        }
        Ok(())
    }

    /// Commands left past the exit, as `ParallelRunningTasks` leaves them: a
    /// JS handle still hears their output, and a kill still reaches them.
    /// `waitForContinuousTaskExit` waits for them, so `runContinuousTasks`'
    /// dispose waits for them too.
    fn outlive_exit(self: &Rc<Self>, task: TaskIdx, handle: &Rc<SpawnedTask>) {
        let gone_tx = self.continuous.open_commands_left(task);
        let (this, handle) = (Rc::clone(self), Rc::clone(handle));
        self.spawn_task(async move {
            handle.commands_gone().await;
            handle.output_drained().await;
            this.launcher.forget(task, &handle);
            this.continuous.close_commands_left(task, gone_tx);
        });
    }

    // endregion

    // region exit

    /// `handleContinuousTaskExit`, for a planned run's exit, or a shared
    /// task's detach or vanished row
    pub async fn handle_continuous_task_exit(
        self: &Rc<Self>,
        task: TaskIdx,
        code: i32,
    ) -> anyhow::Result<()> {
        let gate = self.continuous.start_gate(task);
        if let Some(gate) = gate {
            gate.await;
        }
        let result = self.handle_exit(task, code).await;
        if let Some(tx) = self.continuous.exit_sender(task) {
            let _ = tx.send(());
        }
        result
    }

    async fn handle_exit(self: &Rc<Self>, task: TaskIdx, code: i32) -> anyhow::Result<()> {
        let Some((group_id, owns)) = self.continuous.group_of(task) else {
            return Ok(());
        };
        self.continuous.readiness_failure_settled(task).await;
        let id = self.id(task);
        // Completed by cleanup, or failed its readiness check while running
        if self.is_completed(task) {
            if self.continuous.remove_running(task) && owns {
                self.release_row(&id)?;
            }
            return Ok(());
        }

        let stopping_reason = self.continuous.stopping_reason(task);
        let reason = if stopping_reason.is_some() || EXPECTED_TERMINATION_SIGNALS.contains(&code) {
            if stopping_reason == Some(StopReason::Fulfilled) {
                StopReason::Fulfilled
            } else {
                StopReason::Interrupted
            }
        } else if !self.is_continuous_task_needed(task)
            && !self.is_initiating_task_failure(task, code)
        {
            // Nothing left depends on it, or an initiating task exited cleanly
            StopReason::Fulfilled
        } else {
            tracing::error!("Task \"{id}\" is continuous but exited with code {code}");
            StopReason::Crashed
        };
        self.complete_continuous_task(task, group_id, owns, reason)
            .await
    }

    fn is_continuous_task_needed(&self, task: TaskIdx) -> bool {
        self.schedule
            .borrow()
            .incomplete_tasks()
            .any(|t| self.graph.deps(t, EdgeKind::Continuous).any(|d| d == task))
    }

    // Nothing kills a task the user asked for, so a non-zero exit before the
    // run stops is the task failing on its own
    fn is_initiating_task_failure(&self, task: TaskIdx, code: i32) -> bool {
        code != 0
            && self
                .config
                .initiating_task_ids
                .contains(self.graph.id(task))
            && !self.stop_requested()
            && self.state.borrow().cleanup.is_none()
    }

    pub(super) async fn complete_continuous_task(
        self: &Rc<Self>,
        task: TaskIdx,
        group_id: usize,
        owns: bool,
        reason: StopReason,
    ) -> anyhow::Result<()> {
        self.continuous.readiness_failure_settled(task).await;
        let id = self.id(task);
        self.continuous.remove_running(task);
        if owns {
            self.release_row(&id)?;
        }
        // A probe that does not need the child could still pass and release
        // dependents of an exited producer
        self.continuous.abort_readiness_probe(task);
        if self.is_completed(task) {
            return Ok(());
        }

        self.stamp_stopped_at(task);
        let (status, display) = match reason {
            StopReason::Fulfilled => (TaskStatus::Success, Some(TuiTaskStatus::Stopped)),
            StopReason::Crashed => (TaskStatus::Failure, None),
            StopReason::Interrupted => (TaskStatus::Stopped, None),
        };
        self.complete_with_display(
            vec![(
                TaskResult {
                    task_id: id.clone(),
                    status,
                    code: status.code(),
                    terminal_output: None,
                },
                display,
            )],
            group_id,
        )
        .await?;
        // After the skip propagation, so a waiter reads as skipped, not failed
        self.abort_readiness(task, "exited");
        // Skipped dependents leave nothing in flight to wake the loops
        self.release_threads();
        Ok(())
    }

    /// `cleanUpUnneededContinuousTasks`
    pub(super) fn clean_up_unneeded_continuous_tasks(self: &Rc<Self>) {
        if !self.continuous.any_running() {
            return;
        }
        let mut needed: HashSet<TaskIdx> = HashSet::new();
        for t in self.schedule.borrow().incomplete_tasks() {
            if self.graph[t].is_continuous()
                && self.config.initiating_task_ids.contains(self.graph.id(t))
            {
                needed.insert(t);
            }
            needed.extend(self.graph.deps(t, EdgeKind::Continuous));
        }
        let unneeded = self.continuous.mark_unneeded(&needed);
        for t in unneeded {
            let this = Rc::clone(self);
            // Not awaited, as `runningTask.kill()` is not
            self.spawn_task(async move {
                let _ = this.kill(t).await;
            });
        }
    }

    // endregion

    // region output and shared tasks

    /// The output of a task a JS handle stands for, in order, while JS wants it
    pub(super) fn watch_continuous_output(
        self: &Rc<Self>,
        task: TaskIdx,
        js_handle: Rc<dyn JsHandle>,
    ) {
        let watch = self.launcher.spawned(task).and_then(|h| h.watch_output());
        let Some((mut chunks, drained_tx)) = watch else {
            return;
        };
        self.continuous.add_js_handle(task, Rc::clone(&js_handle));
        self.spawn_task(async move {
            while let Some(forwarded) = chunks.recv().await {
                match forwarded {
                    Forwarded::Chunk(output, header) => {
                        js_handle.output(&output, header).await;
                    }
                    Forwarded::Flush(flushed) => {
                        let _ = flushed.send(());
                    }
                }
            }
            let _ = drained_tx.send(());
        });
    }

    /// Whether a JS handle reads its task's output: JS stops it once nothing
    /// subscribed in the turn the handle was returned
    pub fn want_continuous_output(&self, task: TaskIdx, wanted: bool) {
        if let Some(handle) = self.launcher.spawned(task) {
            handle.output_wanted.set(wanted);
        }
    }

    /// A JS handle's `kill`, for a continuous task this thread runs or watches
    pub async fn kill_continuous_task(
        self: &Rc<Self>,
        task: TaskIdx,
        signal: Option<&Either<String, i32>>,
    ) {
        if !self.launcher.kill_spawned(task, signal).await {
            self.detach_shared_task(task);
        }
    }

    /// Resolves once the exit of a continuous task this thread started or
    /// watches is handled, and no command it left runs
    pub async fn continuous_task_exit_handled(&self, task: TaskIdx) {
        self.continuous.exit_and_commands_handled(task).await;
    }

    /// `SharedRunningTask`: it exits once its row is gone, or once detached
    async fn watch_shared_task(self: &Rc<Self>, task: TaskIdx) -> anyhow::Result<()> {
        let id = self.id(task);
        tracing::info!("Waiting for {id} in another nx process");
        let detached = Rc::new(Cell::new(false));
        self.continuous.add_shared(task, Rc::clone(&detached));
        let this = Rc::clone(self);
        self.spawn_task(async move {
            let mut warned = false;
            loop {
                tokio::time::sleep(Duration::from_millis(100)).await;
                if detached.get() {
                    return;
                }
                match this.running_elsewhere(&id) {
                    Ok(true) => {}
                    Ok(false) => break,
                    // Kept polling, so a busy database recovers
                    Err(e) if !warned => {
                        warned = true;
                        tracing::debug!("Failed to watch {id}: {e:#}");
                    }
                    Err(_) => {}
                }
            }
            this.continuous.remove_shared(task);
            this.shared_task_exited(task).await;
        });
        Ok(())
    }

    /// `SharedRunningTask.kill`: the owner keeps running it. Its exit is
    /// handled after this returns, as JS's exit callbacks are.
    pub(super) fn detach_shared_task(self: &Rc<Self>, task: TaskIdx) -> bool {
        let Some(detached) = self.continuous.remove_shared(task) else {
            return false;
        };
        detached.set(true);
        let this = Rc::clone(self);
        self.spawn_task(async move { this.shared_task_exited(task).await });
        true
    }

    async fn shared_task_exited(self: &Rc<Self>, task: TaskIdx) {
        if let Err(e) = self.handle_continuous_task_exit(task, 0).await {
            tracing::debug!("Failed to handle the exit of {}: {e:#}", self.id(task));
        }
    }

    // endregion

    // region running tasks rows, untouched without a service

    fn running_elsewhere(&self, id: &str) -> anyhow::Result<bool> {
        let Some(rows) = &self.rows else {
            return Ok(false);
        };
        Ok(!rows.running(&[id.to_string()])?.is_empty())
    }

    fn claim_row(&self, id: &str) -> anyhow::Result<()> {
        self.rows.as_ref().map_or(Ok(()), |rows| rows.claim(id))
    }

    fn release_row(&self, id: &str) -> anyhow::Result<()> {
        self.rows.as_ref().map_or(Ok(()), |rows| rows.release(id))
    }

    fn row_readiness(&self, id: &str) -> anyhow::Result<Option<TaskReadiness>> {
        self.rows
            .as_ref()
            .map_or(Ok(None), |rows| rows.readiness(id))
    }

    /// Only other processes read the row, so a failed write must not fail this one
    async fn publish_readiness(&self, id: &str, status: TaskReadiness, url: Option<&str>) {
        let Some(Err(e)) = self.rows.as_ref().map(|rows| rows.publish(id, status, url)) else {
            return;
        };
        tracing::debug!("Failed to record readiness of \"{id}\": {e:#}");
    }

    async fn row_ready_url(&self, id: &str) -> Option<String> {
        match self.rows.as_ref()?.ready_url(id) {
            Ok(url) => url,
            Err(e) => {
                tracing::debug!("Failed to read the url of \"{id}\": {e:#}");
                None
            }
        }
    }

    // endregion
}

/// A future that resolves once the sender sends or drops
pub(super) fn gate() -> (tokio::sync::oneshot::Sender<()>, SharedUnit) {
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    (
        tx,
        async move {
            let _ = rx.await;
        }
        .boxed_local()
        .shared(),
    )
}
