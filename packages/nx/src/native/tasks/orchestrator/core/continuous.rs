//! Port of the continuous-task and readiness regions of `TaskOrchestrator`.
//! JS probes a signal it gave no socket for, as on Windows, and the log check
//! of a server it starts; its verdicts come back as `readiness_verdict`, and
//! this thread probes the rest. A server planned here runs here; the host
//! reports the exit of one it starts to `handle_continuous_task_exit`.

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
use crate::native::tasks::js_value::JsValue;
use crate::native::tasks::readiness::ReadinessProbe;
use crate::native::tasks::running_tasks_service::TaskReadiness;

use super::super::graph::TaskIdx;
use super::super::host::ContinuousStart;
use super::super::host::{DisplayStatus, TaskResult, TaskStatus};
use super::super::ready_when::{
    self, NormalizeError, NormalizedReadyWhen, ReadyCheck, ReadyWhenData,
};
use super::ready_signal::{ReadySignal, ReadySignalServer};
use super::run_commands::{Forwarded, SpawnedTask};
use napi::Either;

use super::plan_commands::{self, PlanContext, PlanError};
use super::{Orchestrator, SharedUnit, TaskPlan, cannot_run_message, logged_command};

/// Exit codes of a task ended by SIGHUP, SIGINT, SIGQUIT or SIGTERM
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
pub(super) struct Readiness {
    settled: bool,
    verdict: watch::Sender<Verdict>,
    /// Aborts this process's row polls; JS aborts its own probe
    aborted: Rc<Cell<bool>>,
    /// Cancels the probe this thread runs
    probe: Option<CancellationToken>,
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
    /// `runningTasks` has its handle if JS started it; otherwise a
    /// `NativeRunningTask` stands for it
    Started,
    /// Another Nx process runs it, which this thread watches: a
    /// `SharedRunningTask` stands for it
    Shared,
    /// It did not start: a `NoopChildProcess` with this output
    Noop(String),
}

/// What the host resolved about a continuous task's own readiness check
#[derive(Debug, Clone, Default, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LaunchCheck {
    /// A probe was resolved
    #[serde(default)]
    pub probe: bool,
    pub unchecked_reason: Option<String>,
    #[serde(default)]
    pub ready_on_start: bool,
    /// The probe `getReadyWhen` resolved
    #[serde(default)]
    pub ready_when: Option<JsReadyWhen>,
}

/// `NormalizedReadyWhen` as JSON carries it
#[derive(Debug, Clone, serde::Deserialize)]
pub struct JsReadyWhen {
    timeout: u32,
    interval: Option<u32>,
    #[serde(flatten)]
    check: JsReadyCheck,
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum JsReadyCheck {
    Url {
        url: String,
    },
    Port {
        port: u16,
        host: Option<String>,
    },
    Command {
        command: String,
        #[serde(default)]
        env: HashMap<String, String>,
    },
    #[serde(rename_all = "camelCase")]
    LogMatches {
        log_matches: Vec<String>,
    },
    Signal,
}

impl From<JsReadyWhen> for NormalizedReadyWhen {
    fn from(js: JsReadyWhen) -> Self {
        let check = match js.check {
            JsReadyCheck::Url { url } => ReadyCheck::Url(url),
            JsReadyCheck::Port { port, host } => ReadyCheck::Port { port, host },
            JsReadyCheck::Command { command, env } => ReadyCheck::Command { command, env },
            JsReadyCheck::LogMatches { log_matches } => ReadyCheck::LogMatches(log_matches),
            JsReadyCheck::Signal => ReadyCheck::Signal,
        };
        Self {
            timeout_ms: js.timeout,
            interval_ms: js.interval,
            check,
        }
    }
}

/// What `getReadyWhenInputs` reads, as JS sends it
pub struct ReadyWhenInputs {
    pub(super) config: serde_json::Value,
    run_commands: bool,
    /// Holds `overrides`, `configuration`, `options` and `configurations`
    task: JsValue,
    schema: Arc<JsValue>,
    project_root: String,
    project_name: String,
    relative_cwd: String,
}

impl ReadyWhenInputs {
    pub fn parse(json: &str, schemas: &[Option<Arc<JsValue>>]) -> Option<Self> {
        #[derive(serde::Deserialize)]
        #[serde(rename_all = "camelCase")]
        struct Fields {
            ready_when: serde_json::Value,
            run_commands: bool,
            schema: usize,
            project_root: String,
            project_name: String,
            relative_cwd: String,
        }
        let fields: Fields = serde_json::from_str(json).ok()?;
        if ready_when::nests_too_deep(&fields.ready_when) {
            return None;
        }
        Some(Self {
            config: fields.ready_when,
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
type Prepared = (
    LaunchCheck,
    Option<RustProbe>,
    Option<(TaskPlan, Option<String>)>,
);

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
                || self.st.borrow().bailed
                || self.stop_requested()
            {
                return Ok(());
            }

            self.schedule_after_readiness().await?;
            self.process_all_scheduled_tasks();

            let next = {
                let graph = &self.graph;
                let continuous = |t: TaskIdx| graph.tasks[t].continuous;
                self.schedule.borrow_mut().next_task(Some(&continuous))
            };
            if let Some(task) = next {
                // Past the discrete groups, so they never share one
                let group_id = {
                    let mut st = self.st();
                    let id = self.config.parallel + st.continuous_tasks_started;
                    st.continuous_tasks_started += 1;
                    id
                };
                self.start_continuous_task(task, group_id, false).await?;

                if self
                    .config
                    .initiating_task_ids
                    .contains(self.graph.id(task))
                {
                    let exit = self.st.borrow().continuous_exit_handled.get(&task).cloned();
                    if let Some(exit) = exit {
                        exit.await;
                    }
                }
                if self.st.borrow().continuous_tasks_started >= continuous_task_count {
                    return Ok(());
                }
                continue;
            }

            if self.st.borrow().continuous_tasks_started >= continuous_task_count {
                return Ok(());
            }
            if self.st.borrow().readiness_settled {
                continue;
            }
            self.wait_for_tasks().await;
        }
    }

    // endregion

    // region start

    /// `js_handle`: a caller of `startContinuousTask` keeps a `RunningTask`
    pub async fn start_continuous_task(
        self: &Rc<Self>,
        task: TaskIdx,
        group_id: usize,
        js_handle: bool,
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
            if let Some(launch) = self.prepare_launch(task).await? {
                self.wait_for_ready_dependencies(task).await?;
                let url_env = self.ready_url_env(task);
                return self.resolve_launch(task, launch, url_env).await;
            }
            self.calls()
                .prepare_continuous_task(&id)
                .await
                .map_err(other)?;
            self.wait_for_ready_dependencies(task).await?;
            let url_env = self.ready_url_env(task);
            let mut check = self
                .calls()
                .resolve_continuous_launch(&id, &url_env)
                .await
                .map_err(other)?;
            let probe = match check.ready_when.take() {
                Some(ready_when) => self
                    .rust_probe(&id, ready_when.into(), false)
                    .map_err(ReadinessError::Other)?,
                None => None,
            };
            Ok((check, probe, None))
        }
        .await;
        let (check, probe, planned_here) = match prepared {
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
        let (gate_tx, gate) = gate();
        self.st().continuous_start_gates.insert(task, gate);
        let started: anyhow::Result<()> = async {
            self.pre_run_steps(&[task], group_id).await?;
            self.check_task_invocation_loop(task).await?;
            let is_last_task = !self.schedule.borrow().has_tasks()
                && self.st.borrow().running_continuous.is_empty();
            // Armed first: a probe JS runs starts in this call, before or with
            // the process, and a verdict can come back before it returns
            if check.probe {
                self.arm_readiness(task);
            }
            let start = match planned_here {
                Some((plan, logged)) => {
                    if let Some(command) = logged {
                        let line = logged_command(&command, self.config.color_supported);
                        self.calls().write_task_output(&line, false).await?;
                    }
                    for warning in self.logged_warnings(&plan) {
                        self.calls().log_warning(&warning).await?;
                    }
                    ContinuousStart { plan: Some(plan) }
                }
                None => {
                    let (env, js_probes) = match &probe {
                        Some(probe) => (probe.env.clone(), false),
                        None => (HashMap::new(), check.probe),
                    };
                    self.calls()
                        .start_continuous(&id, is_last_task, &env, js_probes)
                        .await?
                }
            };
            let handle = start.plan.as_ref().map(|_| self.spawned_handle(task));
            // From its first header: JS keeps what comes before a caller subscribes
            if js_handle && handle.is_some() {
                self.watch_continuous_output(task);
            }
            if let Some(probe) = probe {
                self.spawn_probe(task, probe.ready_when, handle.as_ref());
            }
            let planned = start.plan.is_some();
            if let (Some(plan), Some(handle)) = (start.plan, handle) {
                // A stop during the call found nothing to kill: it never starts
                if self.stop_requested() || self.st.borrow().cleanup.is_some() {
                    handle.mark_killed(None);
                }
                let this = Rc::clone(self);
                let warning = check.unchecked_reason.clone();
                let started = Rc::clone(&handle);
                let run = self.shared(async move {
                    this.run_continuous(task, plan, is_last_task, handle, warning)
                        .await;
                });
                self.st().continuous_runs.insert(task, run);
                // As `launchTask` is awaited: its command prints before a hold on it
                started.wait_started().await;
            }
            self.schedule
                .borrow_mut()
                .mark_continuous_task_started(task);
            if let Some(reason) = &check.unchecked_reason {
                // A planned run warns once its pane exists
                if !planned {
                    self.warn_unchecked_readiness(&id, reason).await?;
                }
                // No probe settles the row, and a waiter elsewhere polls it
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
            self.st().continuous_start_gates.remove(&task);
            let _ = gate_tx.send(());
            if self.st.borrow().continuous_runs.contains_key(&task) {
                // Its run releases the claim as it ends
                self.kill_spawned(task, None).await;
            } else {
                // Nothing releases the claim until the entry below exists
                self.release_row(&id)?;
            }
            return Err(e);
        }
        self.insert_running_continuous(task, group_id, true);
        self.st().continuous_start_gates.remove(&task);
        let _ = gate_tx.send(());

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
        if let Some(processed) = self.st.borrow().processed.get(&task).cloned() {
            self.spawn(async move {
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
                .set_task_status(&id, TaskStatus::Success, Some(DisplayStatus::Shared))
                .await?;
        }

        let (gate_tx, gate) = gate();
        self.st().continuous_start_gates.insert(task, gate);
        self.watch_shared_task(task).await?;
        if let Some(reason) = &check.unchecked_reason {
            self.warn_unchecked_readiness(&id, reason).await?;
        }
        if let (Some(timeout_ms), Some(timeout_message)) =
            (check.wait_timeout_ms, check.wait_timeout_message)
        {
            let aborted = self.arm_readiness(task);
            // JS settles an already-ready row before any other task runs
            if let Ok(Some(TaskReadiness::Ready)) = self.row_readiness(&id) {
                if let Some(url) = self.row_ready_url(&id).await {
                    self.st().ready_urls.insert(id.clone(), url);
                }
                self.settle_readiness(task, Ok(()));
                self.calls()
                    .set_task_readiness(&id, TaskReadiness::Ready)
                    .await?;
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
                self.spawn(async move {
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
        self.insert_running_continuous(task, group_id, false);
        self.st().continuous_start_gates.remove(&task);
        let _ = gate_tx.send(());

        // Already running in another process, so the next tasks can go
        self.schedule
            .borrow_mut()
            .mark_continuous_task_started(task);
        self.schedule_next_tasks_and_release_threads().await?;
        Ok(StartOutcome::Shared)
    }

    fn insert_running_continuous(&self, task: TaskIdx, group_id: usize, owns: bool) {
        let (exit_tx, exit) = gate();
        let mut st = self.st();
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

    /// Runs a planned continuous task, then hands its exit on as the host's
    /// exit handlers do. `unchecked`: the reason to warn it has no readiness
    /// check, once the TUI has its pane, which would drop an earlier warning.
    async fn run_continuous(
        self: &Rc<Self>,
        task: TaskIdx,
        plan: TaskPlan,
        is_last_task: bool,
        handle: Rc<SpawnedTask>,
        unchecked: Option<String>,
    ) {
        let id = self.id(task);
        let plan = self.throw_env_error(task, plan, is_last_task);
        let printed = plan.printed_by_host();
        let written = matches!(&plan, TaskPlan::Fork(fork) if fork.output_path.is_some());
        let warn = async {
            if let Some(reason) = &unchecked {
                handle.wait_started().await;
                self.warn_unchecked_readiness(&id, reason).await?;
            }
            anyhow::Ok(())
        };
        let (ran, warned) = futures::join!(
            self.run_spawned(task, plan, is_last_task, Rc::clone(&handle)),
            warn
        );
        let (code, output) = match ran {
            Ok(outcome) => (outcome.code, outcome.terminal_output),
            Err(e) => (1, format!("{e:#}")),
        };
        // A `readyWhen` match ends the run with commands still running
        let commands_left = handle.commands_left();
        let handled: anyhow::Result<()> = async {
            // Each failure is logged, so its exit is still handled
            if let Err(e) = warned {
                let _ = self
                    .calls()
                    .log_error(&format!("Failed to warn about {id}: {e:#}"))
                    .await;
            }
            // Released first, so a failed output call cannot strand its row
            if let Err(e) = self.release_row(&id) {
                let _ = self
                    .calls()
                    .log_error(&format!("Failed to release {id}: {e:#}"))
                    .await;
            }
            // The reason it failed is appended to the output
            self.readiness_failure_settled(task).await;
            // A JS handle hears all of its output before the exit
            if commands_left {
                handle.output_flushed().await;
                self.outlive_exit(task, &handle);
            } else {
                handle.output_drained().await;
                // Its commands may have ended since its run did
                let mut st = self.st();
                if st
                    .spawned
                    .get(&task)
                    .is_some_and(|h| Rc::ptr_eq(h, &handle))
                {
                    st.spawned.remove(&task);
                }
            }
            let failure = self.readiness_failure_reason(task);
            if let Err(e) = self
                .calls()
                .continuous_task_output(&id, code, &output, failure.as_deref(), printed, written)
                .await
            {
                let _ = self
                    .calls()
                    .log_error(&format!("Failed to keep the output of {id}: {e:#}"))
                    .await;
            }
            self.handle_continuous_task_exit(task, code).await
        }
        .await;
        self.st().continuous_runs.remove(&task);
        if let Err(e) = handled {
            let _ = self
                .calls()
                .log_error(&format!("Failed to handle the exit of {id}: {e:#}"))
                .await;
        }
    }

    /// Commands left past the exit, as `ParallelRunningTasks` leaves them: a
    /// JS handle still hears their output, and a kill still reaches them.
    /// `waitForContinuousTaskExit` waits for them, so `runContinuousTasks`'
    /// dispose waits for them too.
    fn outlive_exit(self: &Rc<Self>, task: TaskIdx, handle: &Rc<SpawnedTask>) {
        let (gone_tx, gone) = gate();
        self.st().continuous_commands_left.insert(task, gone);
        let (this, handle) = (Rc::clone(self), Rc::clone(handle));
        self.spawn(async move {
            handle.commands_gone().await;
            handle.output_drained().await;
            let mut st = this.st();
            if st
                .spawned
                .get(&task)
                .is_some_and(|h| Rc::ptr_eq(h, &handle))
            {
                st.spawned.remove(&task);
            }
            st.continuous_commands_left.remove(&task);
            drop(st);
            let _ = gone_tx.send(());
        });
    }

    // endregion

    // region exit

    /// `handleContinuousTaskExit`, for an exit the host reports or a planned
    /// run's
    pub async fn handle_continuous_task_exit(
        self: &Rc<Self>,
        task: TaskIdx,
        code: i32,
    ) -> anyhow::Result<()> {
        let gate = self.st.borrow().continuous_start_gates.get(&task).cloned();
        if let Some(gate) = gate {
            gate.await;
        }
        let result = self.handle_exit(task, code).await;
        if let Some(tx) = self.st().continuous_exit_senders.remove(&task) {
            let _ = tx.send(());
        }
        result
    }

    async fn handle_exit(self: &Rc<Self>, task: TaskIdx, code: i32) -> anyhow::Result<()> {
        let Some((group_id, owns)) = self.st.borrow().continuous_groups.get(&task).copied() else {
            return Ok(());
        };
        self.readiness_failure_settled(task).await;
        let id = self.id(task);
        // Completed by cleanup, or failed its readiness check while running
        if self.is_completed(task) {
            if self.st().running_continuous.remove(&task).is_some() && owns {
                self.release_row(&id)?;
            }
            return Ok(());
        }

        let stopping_reason = self
            .st
            .borrow()
            .running_continuous
            .get(&task)
            .and_then(|e| e.stopping_reason);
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
            self.calls()
                .log_error(&format!(
                    "Task \"{id}\" is continuous but exited with code {code}"
                ))
                .await?;
            StopReason::Crashed
        };
        self.complete_continuous_task(task, group_id, owns, reason)
            .await
    }

    fn is_continuous_task_needed(&self, task: TaskIdx) -> bool {
        self.schedule
            .borrow()
            .incomplete_tasks()
            .any(|t| self.graph.continuous_dep_idx[t].contains(&task))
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
            && self.st.borrow().cleanup.is_none()
    }

    pub(super) async fn complete_continuous_task(
        self: &Rc<Self>,
        task: TaskIdx,
        group_id: usize,
        owns: bool,
        reason: StopReason,
    ) -> anyhow::Result<()> {
        self.readiness_failure_settled(task).await;
        let id = self.id(task);
        self.st().running_continuous.remove(&task);
        if owns {
            self.release_row(&id)?;
        }
        // A probe that does not need the child could still pass and release
        // dependents of an exited producer
        self.abort_readiness_probe(task).await?;
        if self.is_completed(task) {
            return Ok(());
        }

        self.calls().set_end_time(&id).await?;
        let (status, display) = match reason {
            StopReason::Fulfilled => (TaskStatus::Success, Some(DisplayStatus::Stopped)),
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
        self.abort_readiness(task, "exited").await?;
        // Skipped dependents leave nothing in flight to wake the loops
        self.release_threads();
        Ok(())
    }

    /// `cleanUpUnneededContinuousTasks`
    pub(super) fn clean_up_unneeded_continuous_tasks(self: &Rc<Self>) {
        if self.st.borrow().running_continuous.is_empty() {
            return;
        }
        let mut needed: HashSet<TaskIdx> = HashSet::new();
        for t in self.schedule.borrow().incomplete_tasks() {
            if self.graph.tasks[t].continuous
                && self.config.initiating_task_ids.contains(self.graph.id(t))
            {
                needed.insert(t);
            }
            needed.extend(self.graph.continuous_dep_idx[t].iter().copied());
        }
        let unneeded: Vec<TaskIdx> = {
            let mut st = self.st();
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
        };
        for t in unneeded {
            let this = Rc::clone(self);
            // Not awaited, as `runningTask.kill()` is not
            self.spawn(async move {
                let _ = this.kill(t).await;
            });
        }
    }

    // endregion

    // region readiness

    /// `waitForReadyDependencies`
    pub(super) async fn wait_for_ready_dependencies(
        self: &Rc<Self>,
        task: TaskIdx,
    ) -> Result<(), ReadinessError> {
        let id = self.id(task);
        let producers = self
            .config
            .ready_producers
            .get(&id)
            .cloned()
            .unwrap_or_default();
        for producer in producers {
            let other = |e: anyhow::Error| ReadinessError::Other(format!("{e:#}"));
            match self.config.producer_waits.get(&producer) {
                Some(ProducerWait::Invalid {
                    message,
                    invalid_ready_when,
                    row_wait,
                }) => {
                    // An owner elsewhere runs it unchecked and marks its row
                    // failed, or drops the row; without a row nothing settles it
                    if !invalid_ready_when || self.graph.idx(&producer).is_some() {
                        return Err(ReadinessError::Other(message.clone()));
                    }
                    let owned = self
                        .poll_readiness_row(&producer, row_wait, None, false, true, None)
                        .await?;
                    if !owned {
                        return Err(ReadinessError::Other(message.clone()));
                    }
                }
                Some(ProducerWait::Wait(wait)) => {
                    // A producer in this graph is settled by its probe or row
                    // poll; one outside it has only its row
                    if let Some(p) = self.graph.idx(&producer) {
                        self.readiness_of(p).await?;
                    } else {
                        self.poll_readiness_row(&producer, wait, None, false, true, None)
                            .await?;
                    }
                }
                Some(ProducerWait::None) | None => {
                    if verbose() {
                        self.calls()
                            .log(&format!(
                                "Task \"{producer}\" declares no \"readyWhen\", so \"{id}\" runs once it has started."
                            ))
                            .await
                            .map_err(other)?;
                    }
                }
            }
        }
        Ok(())
    }

    /// A waiter learns the url of the one ready producer that reported it
    pub(super) fn ready_url_env(&self, task: TaskIdx) -> HashMap<String, String> {
        let st = self.st.borrow();
        let urls: Vec<&String> = self
            .config
            .ready_producers
            .get(self.graph.id(task))
            .into_iter()
            .flatten()
            .filter_map(|p| st.ready_urls.get(p))
            .collect();
        match urls.as_slice() {
            [url] => HashMap::from([("NX_READY_URL".to_string(), (*url).clone())]),
            _ => HashMap::new(),
        }
    }

    /// A row absent from the start means no process this one can see owns
    /// the producer (`Ok(false)`), unless its owner was already seen. A row
    /// that disappears mid-wait means the producer exited.
    async fn poll_readiness_row(
        &self,
        producer: &str,
        wait: &ReadyWait,
        aborted: Option<&Rc<Cell<bool>>>,
        owner_observed: bool,
        report_holds: bool,
        first_pass: Option<&RefCell<Option<tokio::sync::oneshot::Sender<()>>>>,
    ) -> Result<bool, ReadinessError> {
        let other = |e: anyhow::Error| ReadinessError::Other(format!("{e:#}"));
        let deadline = Instant::now() + wait.timeout;
        let mut last: Option<TaskReadiness> = None;
        loop {
            if aborted.is_some_and(|a| a.get()) {
                return Err(ReadinessError::not_ready(producer, "exited"));
            }
            if self.stop_requested() || self.st.borrow().bailed {
                return Err(ReadinessError::not_ready(producer, "was stopped"));
            }
            let status = self.row_readiness(producer).map_err(other)?;
            let Some(status) = status else {
                if last.is_some() || owner_observed {
                    return Err(ReadinessError::not_ready(producer, "exited"));
                }
                return Ok(false);
            };
            if Some(status) != last {
                last = Some(status);
                self.calls()
                    .set_task_readiness(producer, status)
                    .await
                    .map_err(other)?;
            }
            match status {
                TaskReadiness::Ready => {
                    if let Some(url) = self.row_ready_url(producer).await {
                        self.st().ready_urls.insert(producer.to_string(), url);
                    }
                    return Ok(true);
                }
                TaskReadiness::Failed => {
                    return Err(ReadinessError::ProducerFailed(format!(
                        "Task \"{producer}\" failed its readiness check in the process that started it."
                    )));
                }
                TaskReadiness::Pending => {}
            }
            if Instant::now() >= deadline {
                return Err(ReadinessError::Other(wait.timeout_message.clone()));
            }
            if report_holds {
                self.log_readiness_holds(&[producer.to_string()])
                    .await
                    .map_err(other)?;
            }
            if let Some(tx) = first_pass.and_then(|f| f.borrow_mut().take()) {
                let _ = tx.send(());
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    }

    /// A probe's verdict, reported by the host
    pub async fn readiness_verdict(
        self: &Rc<Self>,
        task: TaskIdx,
        verdict: ProbeVerdict,
    ) -> anyhow::Result<()> {
        let aborted = match self.st.borrow().readiness.get(&task) {
            Some(r) => r.aborted.get() || r.settled,
            None => true,
        };
        if aborted {
            return Ok(());
        }
        let id = self.id(task);
        match verdict {
            ProbeVerdict::Ready { url } => {
                if let Some(url) = &url {
                    self.st().ready_urls.insert(id.clone(), url.clone());
                }
                self.record_readiness(task, TaskReadiness::Ready, url.as_deref())
                    .await?;
                self.settle_readiness(task, Ok(()));
            }
            ProbeVerdict::Failed { message, not_ready } => {
                self.record_readiness(task, TaskReadiness::Failed, None)
                    .await?;
                let e = if not_ready {
                    ReadinessError::NotReady(message)
                } else {
                    ReadinessError::Other(message)
                };
                self.fail_readiness(task, e).await?;
            }
        }
        Ok(())
    }

    /// A verdict against a producer something in this run waits for fails
    /// the producer, and the skip propagation covers the waiters
    async fn fail_readiness(
        self: &Rc<Self>,
        task: TaskIdx,
        e: ReadinessError,
    ) -> anyhow::Result<()> {
        let id = self.id(task);
        let group_id = self
            .st
            .borrow()
            .running_continuous
            .get(&task)
            .map(|entry| entry.group_id);
        let fails_producer =
            !matches!(e, ReadinessError::NotReady(_)) && self.config.waited_producers.contains(&id);
        match group_id {
            Some(group_id) if fails_producer => {
                self.print_readiness_message(&id, e.message()).await?;
                self.st()
                    .readiness_failure_reasons
                    .insert(task, e.message().to_string());
                let this = Rc::clone(self);
                let message = e.message().to_string();
                let task_id = id.clone();
                let completion = self.shared(async move {
                    let _ = this
                        .complete(
                            &[TaskResult {
                                task_id,
                                status: TaskStatus::Failure,
                                code: 1,
                                terminal_output: Some(message),
                            }],
                            group_id,
                        )
                        .await;
                });
                self.st()
                    .readiness_failures
                    .insert(task, completion.clone());
                completion.await;
                self.st().readiness_failures.remove(&task);
            }
            _ => {
                if verbose() {
                    self.calls().log_error(e.message()).await?;
                }
            }
        }
        self.settle_readiness(task, Err(e));
        Ok(())
    }

    /// Why `task` failed its check, if it did
    pub fn readiness_failure_reason(&self, task: TaskIdx) -> Option<String> {
        self.st
            .borrow()
            .readiness_failure_reasons
            .get(&task)
            .cloned()
    }

    /// `Waiting for "{producer}" to be ready...`, once per producer
    pub(super) async fn log_readiness_holds(&self, producer_ids: &[String]) -> anyhow::Result<()> {
        if self.config.tui_enabled || !self.config.prints_task_output {
            return Ok(());
        }
        for id in producer_ids {
            if self.st().waiting_logged.insert(id.clone()) {
                self.calls()
                    .log(&format!("Waiting for \"{id}\" to be ready..."))
                    .await?;
            }
        }
        Ok(())
    }

    async fn warn_unchecked_readiness(&self, id: &str, reason: &str) -> anyhow::Result<()> {
        let message = format!(
            "{reason} Nothing in this run waits for it to be ready, so it runs without a readiness check."
        );
        self.print_readiness_message(id, &message).await
    }

    /// In the task's pane under the TUI, otherwise on stderr
    pub(super) async fn print_readiness_message(
        &self,
        id: &str,
        message: &str,
    ) -> anyhow::Result<()> {
        if !self.config.tui_enabled {
            return self.calls().log_error(message).await;
        }
        // A run with no `AppLifeCycle` has no pane, here or in JS
        if let Some(tui) = &self.config.tui {
            tui.append_plain_task_output(id.to_string(), format!("\r\n{message}\r\n"));
        }
        Ok(())
    }

    async fn readiness_failure_settled(&self, task: TaskIdx) {
        let failure = self.st.borrow().readiness_failures.get(&task).cloned();
        if let Some(failure) = failure {
            failure.await;
        }
    }

    /// The producer is outside this graph, so no skip reaches the waiter
    pub(super) async fn skip_waiter(
        self: &Rc<Self>,
        task: TaskIdx,
        group_id: usize,
    ) -> anyhow::Result<()> {
        if !self.is_completed(task) {
            self.complete(
                &[TaskResult {
                    task_id: self.id(task),
                    status: TaskStatus::Skipped,
                    code: 1,
                    terminal_output: None,
                }],
                group_id,
            )
            .await?;
        }
        Ok(())
    }

    async fn record_readiness(
        &self,
        task: TaskIdx,
        status: TaskReadiness,
        url: Option<&str>,
    ) -> anyhow::Result<()> {
        let id = self.graph.id(task);
        self.calls().set_task_readiness(id, status).await?;
        self.publish_readiness(id, status, url).await;
        Ok(())
    }

    /// Resolves once the producer is ready
    async fn readiness_of(&self, task: TaskIdx) -> Result<(), ReadinessError> {
        if !self.st.borrow().readiness.contains_key(&task) {
            self.arm_readiness(task);
        }
        let mut rx = self.st.borrow().readiness[&task].verdict.subscribe();
        let verdict = rx
            .wait_for(Option::is_some)
            .await
            .map(|v| v.clone())
            .ok()
            .flatten();
        verdict.unwrap_or_else(|| {
            Err(ReadinessError::not_ready(
                self.graph.id(task),
                "was stopped",
            ))
        })
    }

    /// Replaces a state an earlier start settled, so a restart re-arms it.
    /// Returns its abort flag.
    fn arm_readiness(&self, task: TaskIdx) -> Rc<Cell<bool>> {
        let mut st = self.st();
        if let Some(r) = st.readiness.get(&task)
            && !r.settled
        {
            return Rc::clone(&r.aborted);
        }
        self.schedule
            .borrow_mut()
            .mark_readiness_pending(self.graph.id(task));
        let (verdict, _) = watch::channel(None);
        let aborted = Rc::new(Cell::new(false));
        st.readiness.insert(
            task,
            Readiness {
                settled: false,
                verdict,
                aborted: Rc::clone(&aborted),
                probe: None,
            },
        );
        aborted
    }

    /// The probe of a server, and the env its server needs; `None` for one JS
    /// probes: a log check reads output only the process's runner sees, and
    /// only a unix socket takes signals here
    fn rust_probe(
        &self,
        id: &str,
        ready_when: NormalizedReadyWhen,
        runs_here: bool,
    ) -> Result<Option<RustProbe>, String> {
        let env = match &ready_when.check {
            ReadyCheck::LogMatches(_) if runs_here => HashMap::new(),
            ReadyCheck::LogMatches(_) => return Ok(None),
            ReadyCheck::Signal => match self.ready_signal_env(id) {
                Some(env) => env?,
                None => return Ok(None),
            },
            ReadyCheck::Url(_) | ReadyCheck::Port { .. } | ReadyCheck::Command { .. } => {
                HashMap::new()
            }
        };
        Ok(Some(RustProbe { ready_when, env }))
    }

    /// Runs the probe until it settles or is cancelled. None starts once the
    /// readiness is aborted: a stop cancels only the probes it finds
    fn spawn_probe(
        self: &Rc<Self>,
        task: TaskIdx,
        ready_when: NormalizedReadyWhen,
        handle: Option<&Rc<SpawnedTask>>,
    ) {
        if self.stop_requested() || self.st.borrow().cleanup.is_some() {
            return;
        }
        let token = CancellationToken::new();
        match self.st().readiness.get_mut(&task) {
            Some(r) if !r.settled && !r.aborted.get() => r.probe = Some(token.clone()),
            _ => return,
        }
        // Before the run's first output
        let matched = match (&ready_when.check, handle) {
            (ReadyCheck::LogMatches(patterns), Some(handle)) => {
                Some(handle.watch_log(patterns.clone()))
            }
            _ => None,
        };
        let starting = handle.map(Rc::clone);
        let this = Rc::clone(self);
        let run = self.shared(async move {
            let id = this.id(task);
            // As JS probes once `launchTask` resolves, so its clock skips the start
            if let Some(handle) = starting {
                tokio::select! {
                    biased;
                    () = token.cancelled() => return,
                    () = handle.wait_started() => {}
                }
            }
            // As `startReadinessProbe`: a restart drops the last verdict's label
            let pending = this
                .calls()
                .set_task_readiness(&id, TaskReadiness::Pending)
                .await;
            let verdict = match pending {
                Ok(()) => this.probe(task, &ready_when, matched, &token).await,
                Err(e) => ProbeVerdict::Failed {
                    message: format!("{e:#}"),
                    not_ready: false,
                },
            };
            if token.is_cancelled() {
                return;
            }
            if let Err(e) = this.readiness_verdict(task, verdict).await {
                let message = format!("Failed to report the readiness of {id}: {e:#}");
                let _ = this.calls().log_error(&message).await;
            }
        });
        self.st().probe_runs.push(run);
    }

    /// `waitForReadiness`; `matched` settles once a log check's output matches
    async fn probe(
        &self,
        task: TaskIdx,
        ready_when: &NormalizedReadyWhen,
        matched: Option<oneshot::Receiver<()>>,
        token: &CancellationToken,
    ) -> ProbeVerdict {
        let id = self.id(task);
        let failed = |message: String| ProbeVerdict::Failed {
            message,
            not_ready: false,
        };
        let timeout = Duration::from_millis(ready_when.timeout_ms.into());
        if let ReadyCheck::LogMatches(_) = ready_when.check {
            // Dropped unmatched with its run, whose exit settles the check
            let matched = async {
                let matched = match matched {
                    Some(matched) => matched.await.is_ok(),
                    None => false,
                };
                if !matched {
                    std::future::pending::<()>().await;
                }
            };
            return tokio::select! {
                biased;
                matched = tokio::time::timeout(timeout, matched) => match matched {
                    Ok(()) => ProbeVerdict::Ready { url: None },
                    Err(_) => failed(ready_when.timeout_message(&id)),
                },
                _ = token.cancelled() => failed(String::new()),
            };
        }
        if let ReadyCheck::Signal = ready_when.check {
            let Some(signal) = self.subscribe_ready_signal(&id) else {
                return failed(ready_when.timeout_message(&id));
            };
            return tokio::select! {
                signal = tokio::time::timeout(timeout, signal) => match signal {
                    Ok(Ok(signal)) => ProbeVerdict::Ready { url: signal.url },
                    _ => failed(ready_when.timeout_message(&id)),
                },
                _ = token.cancelled() => failed(String::new()),
            };
        }
        let Some(config) = ready_when.to_probe_config() else {
            return failed(ready_when.timeout_message(&id));
        };
        let env = &self.config.process_env.0;
        let probe = match ReadinessProbe::with_env(
            config,
            self.config.workspace_root.to_string_lossy().into(),
            |name| env.get(name).map(OsString::from),
        ) {
            Ok(probe) => probe,
            // As napi formats the error it throws to JS
            Err(e) => return failed(format!("{e:?}")),
        };
        let waited = probe.wait();
        tokio::pin!(waited);
        // A command probe kills its process tree only when cancelled
        let ready = tokio::select! {
            ready = &mut waited => ready,
            _ = token.cancelled() => {
                probe.cancel();
                waited.await
            }
        };
        match ready {
            Ok(true) => ProbeVerdict::Ready { url: None },
            Ok(false) => failed(ready_when.timeout_message(&id)),
            Err(e) => failed(format!("{e:?}")),
        }
    }

    fn settle_readiness(&self, task: TaskIdx, verdict: Result<(), ReadinessError>) {
        let mut st = self.st();
        let Some(r) = st.readiness.get_mut(&task) else {
            return;
        };
        if r.settled {
            return;
        }
        r.settled = true;
        let ready = verdict.is_ok();
        r.verdict.send_replace(Some(verdict));
        st.readiness_settled = true;
        drop(st);
        let id = self.graph.id(task);
        if ready {
            self.schedule.borrow_mut().mark_ready(id);
        } else {
            self.schedule.borrow_mut().mark_readiness_failed(id);
        }
        self.release_threads();
    }

    async fn abort_readiness_probe(&self, task: TaskIdx) -> anyhow::Result<()> {
        let flag = self
            .st
            .borrow()
            .readiness
            .get(&task)
            .map(|r| Rc::clone(&r.aborted));
        if let Some(flag) = flag {
            flag.set(true);
            self.cancel_probe(task).await?;
        }
        Ok(())
    }

    /// Cancels the task's probe, here or in JS
    async fn cancel_probe(&self, task: TaskIdx) -> anyhow::Result<()> {
        let probe = self.st().readiness.get(&task).and_then(|r| r.probe.clone());
        match probe {
            Some(probe) => probe.cancel(),
            None => {
                self.calls()
                    .abort_readiness_probe(self.graph.id(task))
                    .await?
            }
        }
        Ok(())
    }

    pub(super) async fn abort_readiness(&self, task: TaskIdx, reason: &str) -> anyhow::Result<()> {
        let Some(flag) = self
            .st
            .borrow()
            .readiness
            .get(&task)
            .map(|r| Rc::clone(&r.aborted))
        else {
            return Ok(());
        };
        // Settled before the await, as JS rejects synchronously
        flag.set(true);
        self.settle_readiness(
            task,
            Err(ReadinessError::not_ready(self.graph.id(task), reason)),
        );
        self.cancel_probe(task).await
    }

    pub(super) async fn abort_all_readiness(&self) -> anyhow::Result<()> {
        let tasks: Vec<TaskIdx> = self.st.borrow().readiness.keys().copied().collect();
        for task in tasks {
            self.abort_readiness(task, "was stopped").await?;
        }
        Ok(())
    }

    /// `failTaskBeforeStart`
    pub(super) async fn fail_task_before_start(
        self: &Rc<Self>,
        task: TaskIdx,
        group_id: usize,
        message: &str,
        do_not_skip_cache: bool,
    ) -> anyhow::Result<StartOutcome> {
        self.abort_readiness(task, "failed").await?;
        // Already skipped by a failed dependency's propagation
        if !self.is_completed(task) {
            // Life cycles pair endTasks with startTasks
            self.pre_run_steps(&[task], group_id).await?;
            self.handle_discrete_worker_failure(do_not_skip_cache, task, group_id, message)
                .await?;
        }
        Ok(StartOutcome::Noop(message.to_string()))
    }

    // endregion

    // region servers planned here

    /// `prepareContinuousTask` for a server this thread plans; `None` leaves
    /// it to JS: a task not planned here, or a signal on Windows, which has
    /// no socket here
    async fn prepare_launch(
        self: &Rc<Self>,
        task: TaskIdx,
    ) -> Result<Option<RustLaunch>, ReadinessError> {
        let inputs = self.statics[task].ready_when.clone();
        // Without a socket here, JS takes the signal itself
        if let Some(inputs) = &inputs
            && ready_when::may_report_ready_url(Some(&inputs.config))
            && self.config.ready_signal_socket.is_none()
        {
            return Ok(None);
        }
        if self.plan_in_rust(task, &HashMap::new()).await.is_none() {
            return Ok(None);
        }
        let Some(inputs) = inputs else {
            return match self.unread_ready_when(task) {
                Some(error) => Err(ReadinessError::Other(error)),
                None => Ok(Some(RustLaunch { ready_when: None })),
            };
        };
        let data = match self.ready_when_data(task, &inputs).await {
            Ok(data) => data.map_err(ReadinessError::Other)?,
            Err(e) => return Err(ReadinessError::Other(format!("{e:#}"))),
        };
        let env = self
            .ready_when_env(task, &inputs, &data, &HashMap::new())
            .map_err(ReadinessError::Other)?;
        self.check_ready_when_before_wait(task, &inputs, &data, env)?;
        Ok(Some(RustLaunch {
            ready_when: Some((inputs, data)),
        }))
    }

    /// `resolveContinuousLaunch`, and the plan `startContinuous` returns
    async fn resolve_launch(
        self: &Rc<Self>,
        task: TaskIdx,
        launch: RustLaunch,
        url_env: HashMap<String, String>,
    ) -> Result<Prepared, ReadinessError> {
        let id = self.id(task);
        let unplanned = || ReadinessError::Other(format!("Nx could not plan \"{id}\" here"));
        let mut check = LaunchCheck::default();
        let mut probe = None;
        if let Some((inputs, data)) = &launch.ready_when {
            let env = self
                .ready_when_env(task, inputs, data, &url_env)
                .map_err(ReadinessError::Other)?;
            let env = env.as_ref().map_err(String::as_str);
            match ready_when::normalize(&inputs.config, &id, data, env) {
                Ok(Some(ready_when)) => {
                    check.probe = true;
                    let rust_probe = self
                        .rust_probe(&id, ready_when, true)
                        .map_err(ReadinessError::Other)?;
                    probe = Some(rust_probe.ok_or_else(unplanned)?);
                }
                Ok(None) => check.ready_on_start = true,
                Err(NormalizeError::Invalid(e)) if self.config.waited_producers.contains(&id) => {
                    return Err(ReadinessError::Other(e.0));
                }
                Err(NormalizeError::Invalid(e)) => check.unchecked_reason = Some(e.0),
                Err(NormalizeError::Env(e)) => return Err(ReadinessError::Other(e)),
            }
        }
        let mut env = url_env;
        if let Some(probe) = &probe {
            env.extend(probe.env.clone());
        }
        let planned = self.plan_in_rust(task, &env).await.ok_or_else(unplanned)?;
        Ok((check, probe, Some(planned)))
    }

    /// The env `getReadyWhen` reads: the task's, or for run-commands what
    /// `processEnv` builds from the options its check reads. The outer `Err`
    /// is the task's env failing. The inner one fails the task once a check
    /// reads the env: what building it throws, or why Rust cannot build it.
    fn ready_when_env(
        &self,
        task: TaskIdx,
        inputs: &ReadyWhenInputs,
        data: &ReadyWhenData,
        extra_env: &HashMap<String, String>,
    ) -> Result<Result<HashMap<String, String>, String>, String> {
        // As `startContinuousTask` reads the env it launches with
        let output_path = self.direct_output_path(task).flatten();
        let output = output_path
            .as_deref()
            .map(|path| self.output_path(task, path));
        let base_env = self.planned_env(task, extra_env, output.as_ref())?;
        if !inputs.run_commands {
            return Ok(Ok(base_env));
        }
        let id = self.id(task);
        let mut dotenv = self.env_files.borrow_mut();
        let built = plan_commands::ready_when_env(
            &data.options_json,
            &mut PlanContext {
                task_id: &id,
                root: &self.config.workspace_root.to_string_lossy(),
                base_env,
                exec_path: &self.config.exec_path,
                color_supported: self.config.color_supported,
                dotenv: &mut dotenv,
            },
        );
        Ok(built.map_err(|e| match e {
            PlanError::Thrown { error, .. } => error.message,
            PlanError::Unread(reason) => cannot_run_message(&id, &reason),
        }))
    }

    /// `getReadyWhenInputs`' data, having logged the warnings JS logs, or the
    /// error JS throws, or why Rust cannot read it as JS would
    pub(super) async fn ready_when_data(
        &self,
        task: TaskIdx,
        inputs: &ReadyWhenInputs,
    ) -> anyhow::Result<Result<ReadyWhenData, String>> {
        let cannot_run = |reason: &str| Ok(Err(cannot_run_message(&self.id(task), reason)));
        let combined = combine_options_for_executor(
            &inputs.task,
            &inputs.schema,
            Some(&inputs.project_name),
            Some(&inputs.relative_cwd),
            self.process_env_is("NX_VERBOSE_LOGGING", "true"),
        );
        let (data, warnings) = match combined {
            Ok(ExecutorOptions { options, warnings }) => {
                let options = JsValue::Object(options);
                if !is_finite(&options) {
                    return cannot_run("JSON cannot carry a number its options hold");
                }
                let options_json = options.stringify();
                let Ok(parsed) = serde_json::from_str(&options_json) else {
                    return cannot_run("its options nest deeper than Rust reads");
                };
                let data = ReadyWhenData {
                    workspace_root: self.config.workspace_root.to_string_lossy().into(),
                    project_root: inputs.project_root.clone(),
                    project_name: inputs.project_name.clone(),
                    options: parsed,
                    options_json,
                };
                (Ok(data), warnings)
            }
            Err(CombineError::Thrown { message, warnings }) => (Err(message), warnings),
            Err(CombineError::Unmirrored(reason)) => return cannot_run(&reason),
        };
        for warning in &warnings {
            self.calls().log_warning(warning).await?;
        }
        Ok(data)
    }

    /// `checkReadyWhenBeforeWait`: `NX_READY_URL` is known only after the
    /// wait, so this fails only when the check fails without it and, if a
    /// producer may report one, with a URL too
    fn check_ready_when_before_wait(
        &self,
        task: TaskIdx,
        inputs: &ReadyWhenInputs,
        data: &ReadyWhenData,
        env: Result<HashMap<String, String>, String>,
    ) -> Result<(), ReadinessError> {
        let id = self.id(task);
        let Some(producers) = self.config.ready_producers.get(&id) else {
            return Ok(());
        };
        let mut envs = vec![env];
        if producers
            .iter()
            .any(|p| self.config.ready_url_producers.contains(p))
        {
            let url =
                HashMap::from([("NX_READY_URL".to_string(), "http://localhost/".to_string())]);
            envs.push(
                self.ready_when_env(task, inputs, data, &url)
                    .map_err(ReadinessError::Other)?,
            );
        }
        let mut failure = None;
        for env in &envs {
            let env = env.as_ref().map_err(String::as_str);
            match ready_when::normalize(&inputs.config, &id, data, env) {
                Ok(_) => return Ok(()),
                Err(e) => failure = Some(e),
            }
        }
        // As `getReadinessCheck` rethrows the last
        match failure {
            Some(NormalizeError::Env(e)) => Err(ReadinessError::Other(e)),
            Some(NormalizeError::Invalid(e)) if self.config.waited_producers.contains(&id) => {
                Err(ReadinessError::Other(e.0))
            }
            _ => Ok(()),
        }
    }

    /// `getReadinessCheck` for a task another process runs, read here
    async fn shared_readiness_check(&self, task: TaskIdx) -> anyhow::Result<SharedCheck> {
        let id = self.id(task);
        let Some(inputs) = &self.statics[task].ready_when else {
            return match self.unread_ready_when(task) {
                Some(error) => Err(anyhow::Error::msg(error)),
                None => Ok(SharedCheck::default()),
            };
        };
        let data = self
            .ready_when_data(task, inputs)
            .await?
            .map_err(anyhow::Error::msg)?;
        match ready_when::check(&inputs.config, &id, &data) {
            Ok(wait) => Ok(SharedCheck {
                wait_timeout_ms: Some(wait.timeout_ms.into()),
                wait_timeout_message: Some(ready_when::timeout_message(
                    &id,
                    wait.timeout_ms,
                    &wait.description,
                )),
                unchecked_reason: None,
            }),
            Err(e) if self.config.waited_producers.contains(&id) => Err(anyhow::Error::msg(e.0)),
            Err(e) => Ok(SharedCheck {
                unchecked_reason: Some(e.0),
                ..SharedCheck::default()
            }),
        }
    }

    /// Why a task with a readyWhen but no inputs Rust reads fails: the error
    /// `getReadyWhenInputs` throws first, as it reads the executor's schema
    fn unread_ready_when(&self, task: TaskIdx) -> Option<String> {
        let statics = &self.statics[task];
        if !statics.has_ready_when_config {
            return None;
        }
        Some(match &statics.batch_info {
            Err(error) => error.clone(),
            Ok(_) => {
                let reason = "Rust cannot read what its readyWhen reads exactly";
                cannot_run_message(&self.id(task), reason)
            }
        })
    }

    /// The output of a task a JS handle stands for, in order, while JS wants it
    pub(super) fn watch_continuous_output(self: &Rc<Self>, task: TaskIdx) {
        let watch = self.st().spawned.get(&task).and_then(|h| h.watch_output());
        let Some((mut chunks, drained_tx)) = watch else {
            return;
        };
        let this = Rc::clone(self);
        let id = self.id(task);
        self.spawn(async move {
            while let Some(forwarded) = chunks.recv().await {
                match forwarded {
                    Forwarded::Chunk(output, header) => {
                        let _ = this.calls().continuous_output(&id, &output, header).await;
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
        if let Some(handle) = self.st().spawned.get(&task) {
            handle.output_wanted.set(wanted);
        }
    }

    /// A JS handle's `kill`, for a continuous task this thread runs or watches
    pub async fn kill_continuous_task(
        self: &Rc<Self>,
        task: TaskIdx,
        signal: Option<&Either<String, i32>>,
    ) {
        if !self.kill_spawned(task, signal).await {
            self.detach_shared_task(task);
        }
    }

    /// Resolves once the exit of a continuous task this thread started or
    /// watches is handled, and no command it left runs
    pub async fn continuous_task_exit_handled(&self, task: TaskIdx) {
        let exit = self.st.borrow().continuous_exit_handled.get(&task).cloned();
        if let Some(exit) = exit {
            exit.await;
        }
        let left = self
            .st
            .borrow()
            .continuous_commands_left
            .get(&task)
            .cloned();
        if let Some(left) = left {
            left.await;
        }
    }

    /// `SharedRunningTask`: it exits once its row is gone, or once detached
    async fn watch_shared_task(self: &Rc<Self>, task: TaskIdx) -> anyhow::Result<()> {
        let id = self.id(task);
        self.calls()
            .log(&format!("Waiting for {id} in another nx process"))
            .await?;
        let detached = Rc::new(Cell::new(false));
        self.st().shared_tasks.insert(task, Rc::clone(&detached));
        let this = Rc::clone(self);
        self.spawn(async move {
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
                        let message = format!("Failed to watch {id}: {e:#}");
                        let _ = this.calls().log_error(&message).await;
                    }
                    Err(_) => {}
                }
            }
            this.st().shared_tasks.remove(&task);
            this.shared_task_exited(task).await;
        });
        Ok(())
    }

    /// `SharedRunningTask.kill`: the owner keeps running it. Its exit is
    /// handled after this returns, as JS's exit callbacks are.
    pub(super) fn detach_shared_task(self: &Rc<Self>, task: TaskIdx) -> bool {
        let Some(detached) = self.st().shared_tasks.remove(&task) else {
            return false;
        };
        detached.set(true);
        let this = Rc::clone(self);
        self.spawn(async move { this.shared_task_exited(task).await });
        true
    }

    async fn shared_task_exited(self: &Rc<Self>, task: TaskIdx) {
        if let Err(e) = self.handle_continuous_task_exit(task, 0).await {
            let message = format!("Failed to handle the exit of {}: {e:#}", self.id(task));
            let _ = self.calls().log_error(&message).await;
        }
    }

    // endregion

    // region ready signals

    /// `None` where JS gave no socket: JS takes the signal itself
    fn ready_signal_env(&self, id: &str) -> Option<Result<HashMap<String, String>, String>> {
        let path = match self.config.ready_signal_socket.as_ref()? {
            Ok(path) => path.clone(),
            Err(e) => return Some(Err(e.clone())),
        };
        let server = Rc::clone(self.st().ready_signal.get_or_insert_with(|| {
            let max_message_size = self.config.process_env.0.get("NX_MAX_MESSAGE_SIZE");
            Rc::new(ReadySignalServer::new(
                path.clone(),
                max_message_size.map(String::as_str),
            ))
        }));
        Some(
            server
                .env(id)
                .map(HashMap::from_iter)
                .map_err(|e| format!("listen {path}: {e}")),
        )
    }

    fn subscribe_ready_signal(
        &self,
        id: &str,
    ) -> Option<tokio::sync::oneshot::Receiver<ReadySignal>> {
        Some(self.st().ready_signal.as_ref()?.subscribe(id))
    }

    /// Stops JS's probes, waits for this thread's, which `abort_all_readiness`
    /// cancelled, then closes the ready-signal server
    pub(super) async fn stop_readiness_probes(&self) -> anyhow::Result<()> {
        let runs = std::mem::take(&mut self.st().probe_runs);
        let calls = self.calls();
        let (stopped, _) = futures::join!(
            calls.stop_readiness_probes(),
            futures::future::join_all(runs)
        );
        let server = self.st().ready_signal.take();
        if let Some(server) = server {
            server.close();
        }
        stopped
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
        if verbose() {
            let message = format!("Failed to record readiness of \"{id}\": {e:#}");
            let _ = self.calls().log_error(&message).await;
        }
    }

    async fn row_ready_url(&self, id: &str) -> Option<String> {
        match self.rows.as_ref()?.ready_url(id) {
            Ok(url) => url,
            Err(e) => {
                if verbose() {
                    let message = format!("Failed to read the url of \"{id}\": {e:#}");
                    let _ = self.calls().log_error(&message).await;
                }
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
