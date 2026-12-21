//! Plans a task, starts its processes, reads their output and stops them:
//! `nx:run-commands` on a pseudo terminal or as plain child processes, as
//! `runCommands` does, and JS executors forked over pipes, on a pseudo
//! terminal or writing their own output, as `forkProcessWithPrefixAndNotTTY`,
//! `forkProcessWithPseudoTerminal` and `forkProcessDirectOutputCapture` do.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
#[cfg(unix)]
use std::os::unix::process::ExitStatusExt;
use std::process::ExitStatus;
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::FutureExt;
use futures::future::LocalBoxFuture;
use napi::Either;
use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::sync::{mpsc, oneshot, watch};

use crate::native::metrics::collector::TaskProcessRegistrar;
use crate::native::profiler;
use crate::native::pseudo_terminal::child_process::ChildProcess;
use crate::native::pseudo_terminal::process_killer::{
    kill_process_tree_graceful, kill_process_tree_internal, normalize_signal,
};
use crate::native::pseudo_terminal::pseudo_terminal::{
    PseudoTerminal, PseudoTerminalOptions, PtyOutput,
};
use crate::native::pseudo_terminal::utf8_carry::Utf8Carry;
use crate::native::terminal;
use crate::native::tui::lifecycle::AppLifeCycle;
use log_matcher::LogMatcher;

use super::TaskStatic;
use super::caching::{LocalCache, logger_warn};
use super::command_planning::JsError;
use super::command_planning::{CommandsPlan, ForkPlan, TaskPlan};
use super::host::{ForkJson, Host, HostCalls, RunOutcome, TaskStatus};
use super::life_cycle::CompositeLifeCycle;
use super::output::output_style::{self, Prefixer};
use super::task_env::{ProcessEnv, TaskEnvs};
use crate::native::project_graph::types::ProjectGraph;
use crate::native::tasks::graph::{IndexedTaskGraph, PerTask, TaskIdx};
use crate::native::tasks::orchestrator::output::paint;
use nx_dotenv::DotEnvFiles;

mod batch_worker;
pub use batch_worker::BatchWorker;
mod log_matcher;
mod parallel;
mod planning;
pub(in crate::native::tasks::orchestrator) mod readiness;
use nx_child_process::{node_fork, plain_child};
use parallel::ParallelChild;
use planning::SharedJson;
#[cfg(test)]
pub(in crate::native::tasks::orchestrator) use planning::UNPARSED_NOT_SPREAD;
pub(in crate::native::tasks::orchestrator) use planning::{
    PlanSources, cannot_run_message, logged_command, printable_command,
};

/// As `whenStdioClosed`: a descendant can hold the pipes open
pub(in crate::native::tasks::orchestrator) const DRAIN_AFTER_EXIT: Duration =
    Duration::from_secs(1);
/// Matches `RunningNodeProcess.kill`'s wait for the streams to close
pub(in crate::native::tasks::orchestrator) const CLOSE_AFTER_KILL: Duration =
    Duration::from_secs(1);

/// How a child's output reaches the terminal as it comes
#[derive(Clone, Copy)]
enum Stream<'a> {
    Off,
    Raw,
    /// `addPrefixTransformer()`: non-empty lines only
    #[cfg_attr(not(unix), allow(dead_code))]
    Lines,
    /// `NX_PREFIX_OUTPUT`: non-empty lines after the project's name
    #[cfg_attr(not(unix), allow(dead_code))]
    Prefixed(&'a Rc<Prefixer>),
}

impl Stream<'_> {
    fn of(stream_output: bool) -> Self {
        if stream_output {
            Stream::Raw
        } else {
            Stream::Off
        }
    }

    /// For a reader that outlives the borrow: the prefixer, or the stream
    fn detach(self) -> (Option<Rc<Prefixer>>, Stream<'static>) {
        match self {
            Stream::Off => (None, Stream::Off),
            Stream::Raw => (None, Stream::Raw),
            Stream::Lines => (None, Stream::Lines),
            Stream::Prefixed(prefixer) => (Some(Rc::clone(prefixer)), Stream::Off),
        }
    }
}

/// Pids of the children running, for a synchronous kill on process exit, and
/// whether each is a fork or batch worker, which `dispose` kills too
pub type LivePids = Arc<Mutex<HashMap<u32, bool>>>;

pub fn kill_live_pids(live: &LivePids, forks_only: bool) {
    let pids: Vec<u32> = live
        .lock()
        .map(|p| {
            p.iter()
                .filter(|(_, fork)| **fork || !forks_only)
                .map(|(pid, _)| *pid)
                .collect()
        })
        .unwrap_or_default();
    for pid in pids {
        kill_process_tree_internal(pid as i32, None);
    }
}

/// A forked child's channel and the message that starts it
struct Ipc<'a> {
    messages: node_fork::IpcReceiver,
    sender: node_fork::IpcSender,
    message: &'a str,
}

pub(in crate::native::tasks::orchestrator) struct SpawnedTask {
    /// The commands running now, each until it is reaped, and whether it was signaled
    pids: RefCell<HashMap<u32, bool>>,
    /// How many commands are still read: past its exit, until its pipes close
    watched: watch::Sender<usize>,
    /// The last kill's signal, and the code a command it stops before its
    /// start reports, as `signalToCode(killSignal)`
    kill: Cell<Option<(&'static str, i32)>>,
    /// A fork's `kill` signals again on every call, as Node's does
    resignals: Cell<bool>,
    /// Its first process started, with its TUI pane; or it ended without one
    started: watch::Sender<bool>,
    done: watch::Sender<bool>,
    /// A server's `logMatches` check, until its output matches
    log_check: RefCell<Option<(LogMatcher, oneshot::Sender<()>)>>,
    /// The output of a task a JS handle stands for, from its start, and a
    /// receiver that settles once all reached JS
    output_watch: RefCell<Option<(OutputSender, oneshot::Receiver<()>)>>,
    /// Whether that output is sent on to JS, where a handle may read it
    pub(in crate::native::tasks::orchestrator) output_wanted: Cell<bool>,
}

type OutputSender = mpsc::UnboundedSender<Forwarded>;
type OutputChunks = mpsc::UnboundedReceiver<Forwarded>;

pub(in crate::native::tasks::orchestrator) enum Forwarded {
    /// A chunk, and whether it is a command header
    Chunk(String, bool),
    /// Settles once the chunks before it reached JS
    Flush(oneshot::Sender<()>),
}

/// A command being read. Dropped however its watcher returns, so no later
/// kill finds its pid.
struct Watched<'a> {
    handle: &'a SpawnedTask,
    pid: u32,
}

impl Drop for Watched<'_> {
    fn drop(&mut self) {
        self.handle.pids.borrow_mut().remove(&self.pid);
        self.handle.watched.send_modify(|watched| *watched -= 1);
    }
}

/// Wakes a task's waiters however its run ends, a panic included
struct Ended<'a>(&'a SpawnedTask);

impl Drop for Ended<'_> {
    fn drop(&mut self) {
        self.0.started.send_replace(true);
        self.0.done.send_replace(true);
    }
}

impl SpawnedTask {
    /// Settles once the output tapped here shows every pattern
    pub(in crate::native::tasks::orchestrator) fn watch_log(
        &self,
        patterns: Vec<String>,
    ) -> oneshot::Receiver<()> {
        let (matched, receiver) = oneshot::channel();
        *self.log_check.borrow_mut() = Some((LogMatcher::new(patterns), matched));
        receiver
    }

    /// A process's output as shown, never a command header, as `onOutput`
    /// hands it on: to `waitForLogMatch`, and to a JS handle
    fn tap(&self, text: &str) {
        // Node emits no empty 'data' event
        if text.is_empty() {
            return;
        }
        self.forward(text, false);
        let mut check = self.log_check.borrow_mut();
        // As `waitForLogMatch` stops reading once its check settles
        if check
            .as_ref()
            .is_some_and(|(_, matched)| matched.is_closed())
        {
            *check = None;
        }
        if check
            .as_mut()
            .is_some_and(|(matcher, _)| matcher.feed(text.to_string()))
            && let Some((_, matched)) = check.take()
        {
            let _ = matched.send(());
        }
    }

    pub(in crate::native::tasks::orchestrator) fn has_js_handle(&self) -> bool {
        self.output_watch.borrow().is_some()
    }

    /// The chunks for a JS handle, and a sender to settle once all reached
    /// JS; `None` if it is already watched
    pub(in crate::native::tasks::orchestrator) fn watch_output(
        &self,
    ) -> Option<(OutputChunks, oneshot::Sender<()>)> {
        let mut watch = self.output_watch.borrow_mut();
        if watch.is_some() {
            return None;
        }
        let (sender, chunks) = mpsc::unbounded_channel();
        let (drained_tx, drained) = oneshot::channel();
        *watch = Some((sender, drained));
        Some((chunks, drained_tx))
    }

    fn forward(&self, text: &str, header: bool) {
        if !self.output_wanted.get() {
            return;
        }
        if let Some((sender, _)) = &*self.output_watch.borrow() {
            let _ = sender.send(Forwarded::Chunk(text.to_string(), header));
        }
    }

    /// Once the output a JS handle reads so far has reached it
    pub(in crate::native::tasks::orchestrator) async fn output_flushed(&self) {
        let (flushed_tx, flushed) = oneshot::channel();
        let sent = match &*self.output_watch.borrow() {
            Some((sender, _)) => sender.send(Forwarded::Flush(flushed_tx)).is_ok(),
            None => false,
        };
        if sent {
            let _ = flushed.await;
        }
    }

    /// Once the output a JS handle reads has reached it, and no more goes on
    pub(in crate::native::tasks::orchestrator) async fn output_drained(&self) {
        let watch = self.output_watch.borrow_mut().take();
        if let Some((sender, drained)) = watch {
            drop(sender);
            let _ = drained.await;
        }
    }

    /// Records a kill, `signal ?? 'SIGTERM'` as JS keeps it; the signal to send
    pub(in crate::native::tasks::orchestrator) fn mark_killed(
        &self,
        signal: Option<&Either<String, i32>>,
    ) -> &'static str {
        let sent = normalize_signal(signal).unwrap_or("SIGTERM");
        let code = match signal {
            None => 143,
            Some(Either::A(name)) => match name.as_str() {
                "SIGHUP" => 129,
                "SIGINT" => 130,
                "SIGQUIT" => 131,
                "SIGTERM" => 143,
                _ => 128,
            },
            Some(Either::B(_)) => 128,
        };
        self.kill.set(Some((sent, code)));
        sent
    }

    /// The code a command a kill stops before its start reports
    fn killed_code(&self) -> Option<i32> {
        self.kill.get().map(|(_, code)| code)
    }

    fn kill_signal(&self) -> Option<&'static str> {
        self.kill.get().map(|(signal, _)| signal)
    }

    pub(in crate::native::tasks::orchestrator) async fn wait_started(&self) {
        let _ = self.started.subscribe().wait_for(|started| *started).await;
    }

    fn watch_pid(&self, pid: u32) -> Watched<'_> {
        self.pids.borrow_mut().entry(pid).or_insert(false);
        self.watched.send_modify(|watched| *watched += 1);
        Watched { handle: self, pid }
    }

    /// Whether a command is still running or read, as after a `readyWhen` match
    pub(in crate::native::tasks::orchestrator) fn commands_left(&self) -> bool {
        *self.watched.borrow() > 0 || !self.pids.borrow().is_empty()
    }

    /// Once no command is left
    pub(in crate::native::tasks::orchestrator) async fn commands_gone(&self) {
        let mut watched = self.watched.subscribe();
        let _ = watched.wait_for(|_| !self.commands_left()).await;
    }

    /// Those of `pids` not signaled yet, now marked signaled: as
    /// `RunningNodeProcess.kill`, each process gets one signal
    fn first_signals(&self, pids: impl IntoIterator<Item = u32>) -> Vec<u32> {
        let mut running = self.pids.borrow_mut();
        pids.into_iter()
            .filter(|pid| {
                running
                    .get_mut(pid)
                    .is_some_and(|signaled| !std::mem::replace(signaled, true))
            })
            .collect()
    }
}

enum PtyEvent {
    Chunk { text: String, header: bool },
    Exited(Option<String>),
}

/// `messageToCode`, for portable_pty's `ExitStatus` display
fn message_to_code(message: &str) -> i32 {
    if let Some(signal) = message.strip_prefix("Terminated by ") {
        let signal = signal.trim();
        for (name, code) in [
            ("Hangup", 129),
            ("Interrupt", 130),
            ("Quit", 131),
            ("Abort", 134),
            ("Killed", 137),
            ("Terminated", 143),
        ] {
            if signal.starts_with(name) {
                return code;
            }
        }
        128
    } else if let Some(code) = message.strip_prefix("Exited with code ") {
        code.trim().parse().unwrap_or(1)
    } else if message == "Success" {
        0
    } else {
        1
    }
}

/// The signal that ended a child
#[cfg(unix)]
fn exit_signal(status: &ExitStatus) -> Option<i32> {
    status.signal()
}

#[cfg(windows)]
fn exit_signal(_: &ExitStatus) -> Option<i32> {
    None
}

/// A signal's name, as Node gives it
#[cfg(unix)]
fn signal_name(signal: i32) -> &'static str {
    nix::sys::signal::Signal::try_from(signal).map_or("null", |s| s.as_str())
}

#[cfg(windows)]
fn signal_name(_: i32) -> &'static str {
    "null"
}

/// What JS reads as a child's code. Windows has no signals, and a code Node
/// reads as unsigned stays signed here.
#[cfg(windows)]
pub(in crate::native::tasks::orchestrator) fn signal_to_code(status: &ExitStatus) -> i32 {
    status.code().unwrap_or(1)
}

#[cfg(unix)]
pub(in crate::native::tasks::orchestrator) fn signal_to_code(status: &ExitStatus) -> i32 {
    if let Some(code) = status.code() {
        return code;
    }
    match status.signal() {
        Some(1) => 129,
        Some(2) => 130,
        Some(3) => 131,
        Some(15) => 143,
        _ => 128,
    }
}

/// One of a child's output pipes, until it closes
pub(in crate::native::tasks::orchestrator) struct Pipe<R> {
    reader: Option<R>,
    pub carry: Utf8Carry,
    buf: Vec<u8>,
}

impl<R: AsyncRead + Unpin> Pipe<R> {
    pub fn new(reader: Option<R>) -> Self {
        Self {
            reader,
            carry: Utf8Carry::default(),
            buf: vec![0u8; 64 * 1024],
        }
    }

    pub fn open(&self) -> bool {
        self.reader.is_some()
    }

    /// The next decoded text; closes the pipe at its end
    pub async fn read(&mut self) -> String {
        let Some(reader) = self.reader.as_mut() else {
            return String::new();
        };
        match reader.read(&mut self.buf).await {
            Ok(n) if n > 0 => self.carry.feed(&self.buf[..n]),
            _ => {
                self.reader = None;
                self.carry.flush()
            }
        }
    }
}

/// `runCommands`' choice: `usePty` is `tuiEnabled || is_last_task`. Several
/// commands in parallel never get one, nor does a lone command with a prefix,
/// nor one with `readyWhen` in a discrete task: the pty would ignore it.
fn uses_pty(
    pty_supported: bool,
    tui_enabled: bool,
    is_last_task: bool,
    plan: &CommandsPlan,
    continuous: bool,
) -> bool {
    pty_supported
        && (tui_enabled || is_last_task)
        && !(plan.parallel && plan.commands.len() > 1)
        && !plan
            .styles
            .first()
            .is_some_and(|style| style.prefix.is_some())
        && (plan.ready_when.is_empty() || continuous)
}

/// What the launcher reads of the run's options
pub(in crate::native::tasks::orchestrator) struct LaunchConfig {
    pub pty_supported: bool,
    pub tui_enabled: bool,
    pub color_supported: bool,
    pub notify_task_pids: bool,
    pub process_env: ProcessEnv,
    pub tui: Option<AppLifeCycle>,
    pub task_processes: Option<TaskProcessRegistrar>,
    pub live_pids: LivePids,
    pub do_not_skip_cache: bool,
    pub capture_stderr: bool,
    pub workspace_root: std::path::PathBuf,
    pub initiating_tasks: HashSet<String>,
    pub initiating_project: Option<String>,
    pub exec_path: String,
    pub fork_argv: Vec<String>,
    pub fork_cwd: String,
    pub batch_worker: Option<BatchWorker>,
    pub ready_signal_socket: Option<Result<String, String>>,
    pub ready_producers: HashMap<String, Vec<String>>,
    pub producer_ready_whens: HashMap<String, readiness::ProducerReadyWhen>,
    pub waited_producers: HashSet<String>,
    pub ready_url_producers: HashSet<String>,
}

/// Runs a future on the orchestrator's thread, awaited or not
pub(in crate::native::tasks::orchestrator) type Spawn = Box<dyn Fn(LocalBoxFuture<'static, ()>)>;

/// A task's plan, kept from its caller, and the command it logs first
pub(in crate::native::tasks::orchestrator) struct PlannedLaunch {
    plan: TaskPlan,
    logged: Option<String>,
}

impl PlannedLaunch {
    pub(in crate::native::tasks::orchestrator) fn logged_command(&self) -> Option<&str> {
        self.logged.as_deref()
    }
}

/// A planned task and the handle its processes start under
pub(in crate::native::tasks::orchestrator) struct PreparedLaunch {
    task: TaskIdx,
    plan: TaskPlan,
    is_last_task: bool,
    handle: Rc<SpawnedTask>,
}

impl PreparedLaunch {
    pub(in crate::native::tasks::orchestrator) fn handle(&self) -> &Rc<SpawnedTask> {
        &self.handle
    }

    pub(in crate::native::tasks::orchestrator) fn printed_by_host(&self) -> bool {
        self.plan.printed_by_host()
    }

    pub(in crate::native::tasks::orchestrator) fn writes_own_output(&self) -> bool {
        matches!(&self.plan, TaskPlan::Fork(fork) if fork.output_path.is_some())
    }
}

/// Plans each task, starts its processes, reads their output and stops them
pub(in crate::native::tasks::orchestrator) struct TaskLauncher {
    host: Rc<dyn Host>,
    life_cycles: Rc<CompositeLifeCycle>,
    graph: Arc<IndexedTaskGraph>,
    config: LaunchConfig,
    project_graph: Arc<ProjectGraph>,
    statics: Rc<PerTask<TaskStatic>>,
    cache: Arc<dyn LocalCache>,
    task_envs: Arc<TaskEnvs>,
    /// run-commands' `envFile`s, for plans made here
    env_files: RefCell<DotEnvFiles>,
    /// What `forkJson` returned for each key, asked once per run
    fork_json: RefCell<HashMap<ForkJson, SharedJson>>,
    spawn: Spawn,
    /// Tasks whose processes this thread spawns, from their plan until they end
    spawned: RefCell<HashMap<TaskIdx, Rc<SpawnedTask>>>,
    /// Batch workers not yet reaped, which cleanup kills
    batch_pids: LivePids,
    /// Output readers still running, which the thread outlives `dispose` for
    readers: RefCell<Vec<oneshot::Receiver<()>>>,
    ready_signal: RefCell<Option<Rc<readiness::ready_signal::ReadySignalServer>>>,
}

impl TaskLauncher {
    pub(in crate::native::tasks::orchestrator) fn new(
        host: Rc<dyn Host>,
        life_cycles: Rc<CompositeLifeCycle>,
        graph: Arc<IndexedTaskGraph>,
        config: LaunchConfig,
        sources: PlanSources,
        spawn: Spawn,
    ) -> Self {
        Self {
            host,
            life_cycles,
            graph,
            env_files: RefCell::new(DotEnvFiles::new(&config.process_env.0)),
            config,
            project_graph: sources.project_graph,
            statics: sources.statics,
            cache: sources.cache,
            task_envs: sources.task_envs,
            fork_json: RefCell::default(),
            spawn,
            spawned: RefCell::default(),
            batch_pids: LivePids::default(),
            readers: RefCell::default(),
            ready_signal: RefCell::default(),
        }
    }

    fn calls(&self) -> HostCalls<'_> {
        HostCalls(&*self.host)
    }

    fn id(&self, idx: TaskIdx) -> String {
        self.graph.id(idx).to_string()
    }

    fn live_pids(&self) -> &LivePids {
        &self.config.live_pids
    }

    pub(in crate::native::tasks::orchestrator) fn batch_pids(&self) -> Vec<u32> {
        self.batch_pids.lock().unwrap().keys().copied().collect()
    }

    fn spawn_task(&self, f: impl Future<Output = ()> + 'static) {
        (self.spawn)(f.boxed_local());
    }

    /// The pid half of `registerTaskProcessStart`
    async fn task_process_started(&self, id: &str, pid: u32) -> anyhow::Result<()> {
        if self.config.notify_task_pids
            && self
                .graph
                .idx(id)
                .is_some_and(|t| !self.graph[t].ultracache_off())
        {
            self.calls().task_process_started(id, pid).await?;
        }
        Ok(())
    }

    pub(in crate::native::tasks::orchestrator) fn spawned(
        &self,
        task: TaskIdx,
    ) -> Option<Rc<SpawnedTask>> {
        self.spawned.borrow().get(&task).cloned()
    }

    /// Removes `handle`, if it is still the task's
    pub(in crate::native::tasks::orchestrator) fn forget(
        &self,
        task: TaskIdx,
        handle: &Rc<SpawnedTask>,
    ) {
        let mut spawned = self.spawned.borrow_mut();
        if spawned.get(&task).is_some_and(|h| Rc::ptr_eq(h, handle)) {
            spawned.remove(&task);
        }
    }

    /// `runCommands` builds the env inside its `try` for a lone pty command or
    /// parallel ones, so it throws the env's error, wrapped. Serial commands
    /// fail in their run instead
    pub(in crate::native::tasks::orchestrator) fn throw_env_error(
        &self,
        task: TaskIdx,
        plan: TaskPlan,
        is_last_task: bool,
    ) -> TaskPlan {
        let TaskPlan::Commands(commands) = &plan else {
            return plan;
        };
        let Some(message) = &commands.env_error else {
            return plan;
        };
        let continuous = self.graph[task].is_continuous();
        let pty = uses_pty(
            self.config.pty_supported,
            self.config.tui_enabled,
            is_last_task,
            commands,
            continuous,
        );
        if !(commands.parallel || pty && commands.commands.len() == 1) {
            return plan;
        }
        TaskPlan::Thrown {
            error: JsError::error(format!(
                "ERROR: Something went wrong in run-commands - {message}"
            )),
            warnings: commands.warnings.clone(),
            cause: Some(JsError::error(message.clone())),
        }
    }

    /// Plans `task` and runs it. `start` is `startTasks`, which the command
    /// line, the warnings and a reported `invocation_loop` follow
    pub(in crate::native::tasks::orchestrator) async fn run_task(
        self: &Rc<Self>,
        task: TaskIdx,
        hash: Option<&str>,
        extra_env: &HashMap<String, String>,
        is_last_task: bool,
        invocation_loop: Option<Vec<String>>,
        start: impl Future<Output = anyhow::Result<()>>,
    ) -> anyhow::Result<(RunOutcome, bool)> {
        let (plan, logged) = self.plan_in_rust(task, hash, extra_env).await;
        let plan = self.throw_env_error(task, plan, is_last_task);
        let printed = plan.printed_by_host();
        let warnings = self.logged_warnings(&plan);
        if invocation_loop.is_some() || logged.is_some() || !warnings.is_empty() {
            // After `startTasks`, as `TaskOrchestrator` does these; a loop exits the host
            start.await?;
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
            Ok((self.run_planned(task, plan, is_last_task).await?, printed))
        } else {
            // Spawns without awaiting `startTasks`; the host queue still runs it first
            let (started, outcome) =
                futures::join!(start, self.run_planned(task, plan, is_last_task));
            Ok((started.and(outcome)?, printed))
        }
    }

    async fn run_planned(
        self: &Rc<Self>,
        task: TaskIdx,
        plan: TaskPlan,
        is_last_task: bool,
    ) -> anyhow::Result<RunOutcome> {
        let handle = self.spawned_handle(task);
        self.run_spawned(task, plan, is_last_task, handle).await
    }

    /// Plans a task whose caller sets up its readiness and output between
    /// its plan and its start
    pub(in crate::native::tasks::orchestrator) async fn plan_launch(
        self: &Rc<Self>,
        task: TaskIdx,
        hash: Option<&str>,
        extra_env: &HashMap<String, String>,
    ) -> PlannedLaunch {
        let (plan, logged) = self.plan_in_rust(task, hash, extra_env).await;
        PlannedLaunch { plan, logged }
    }

    pub(in crate::native::tasks::orchestrator) fn planned_warnings(
        &self,
        planned: &PlannedLaunch,
    ) -> Vec<String> {
        self.logged_warnings(&planned.plan)
    }

    pub(in crate::native::tasks::orchestrator) fn prepare_run(
        &self,
        task: TaskIdx,
        planned: PlannedLaunch,
        is_last_task: bool,
    ) -> PreparedLaunch {
        PreparedLaunch {
            task,
            plan: self.throw_env_error(task, planned.plan, is_last_task),
            is_last_task,
            handle: self.spawned_handle(task),
        }
    }

    pub(in crate::native::tasks::orchestrator) async fn run_prepared(
        self: &Rc<Self>,
        launch: PreparedLaunch,
    ) -> anyhow::Result<RunOutcome> {
        let PreparedLaunch {
            task,
            plan,
            is_last_task,
            handle,
        } = launch;
        self.run_spawned(task, plan, is_last_task, handle).await
    }

    /// The handle a kill finds a task's processes by, from before they start
    fn spawned_handle(&self, task: TaskIdx) -> Rc<SpawnedTask> {
        let handle = Rc::new(SpawnedTask {
            pids: RefCell::default(),
            watched: watch::Sender::new(0),
            kill: Cell::new(None),
            resignals: Cell::new(false),
            started: watch::Sender::new(false),
            done: watch::Sender::new(false),
            log_check: RefCell::default(),
            output_watch: RefCell::default(),
            output_wanted: Cell::new(true),
        });
        self.spawned.borrow_mut().insert(task, Rc::clone(&handle));
        handle
    }

    async fn run_spawned(
        self: &Rc<Self>,
        task: TaskIdx,
        plan: TaskPlan,
        is_last_task: bool,
        handle: Rc<SpawnedTask>,
    ) -> anyhow::Result<RunOutcome> {
        let _ended = Ended(&handle);
        let outcome = match &plan {
            // `runCommands`' `NoopChildProcess`, which `runTask` gives a pane
            TaskPlan::Commands(plan) if plan.commands.is_empty() => {
                if let Some(tui) = &self.config.tui {
                    tui.register_running_plain_task(self.id(task));
                }
                Ok(RunOutcome {
                    code: 0,
                    terminal_output: String::new(),
                })
            }
            TaskPlan::Commands(plan) => {
                let pty = uses_pty(
                    self.config.pty_supported,
                    self.config.tui_enabled,
                    is_last_task,
                    plan,
                    self.graph[task].is_continuous(),
                );
                if plan.parallel && !pty {
                    debug_assert!(plan.env_error.is_none(), "`throw_env_error` throws it");
                    self.run_parallel(task, plan, &handle).await
                } else {
                    self.run_commands(task, plan, pty, &handle).await
                }
            }
            TaskPlan::Fork(plan) => self.run_fork(task, plan, &handle).await,
            TaskPlan::Noop => Ok(RunOutcome {
                code: 0,
                terminal_output: String::new(),
            }),
            TaskPlan::Thrown { error, cause, .. } => {
                if let Some(cause) = cause
                    && self.config.process_env.is("NX_VERBOSE_LOGGING", "true")
                {
                    tracing::error!("{}", cause.message);
                }
                tracing::error!("{}", error.message);
                Ok(RunOutcome {
                    code: 1,
                    terminal_output: error.message.clone(),
                })
            }
        };
        // A `readyWhen` match ends the run with commands still running, which
        // a kill still reaches, as in `ParallelRunningTasks`
        if !handle.commands_left() {
            self.spawned.borrow_mut().remove(&task);
        }
        outcome
    }

    /// `SeriallyRunningTasks`, or a lone command on a pty as
    /// `runSingleCommandWithPseudoTerminal` runs it
    async fn run_commands(
        self: &Rc<Self>,
        task: TaskIdx,
        plan: &CommandsPlan,
        pty: bool,
        handle: &Rc<SpawnedTask>,
    ) -> anyhow::Result<RunOutcome> {
        let id = self.id(task);
        let lone_pty = pty && plan.commands.len() == 1;
        // As `runTask` does for a `RunningNodeProcess`
        let pane = self.config.tui.as_ref().filter(|_| !pty);
        if let Some(tui) = pane {
            tui.register_running_plain_task(id.clone());
            self.append_warnings(&id, plan);
        }
        let pane = pane.map(|_| id.as_str());
        let prefixer = plan.prefix.as_deref().map(|project| {
            Rc::new(Prefixer::for_run_commands(
                project,
                self.config.color_supported,
            ))
        });
        // `runCommands` streams nothing itself when the output is prefixed
        let quiet = if prefixer.is_some() {
            Stream::Off
        } else {
            Stream::of(plan.stream_output)
        };
        let stream = prefixer.as_ref().map_or(quiet, Stream::Prefixed);
        let mut output = String::new();
        // One terminal for all of the task's commands, so the TUI keeps them all
        let mut terminal = None;
        let mut code = 0;
        for (command, header) in plan.commands.iter().zip(&plan.headers) {
            if let Some(killed) = handle.killed_code() {
                code = killed;
                break;
            }
            // `SeriallyRunningTasks` fails at its first command. `runTask`
            // gave it a plain pane, pty or not
            if let Some(message) = &plan.env_error {
                if let Some(tui) = self.config.tui.as_ref().filter(|_| pty) {
                    tui.register_running_plain_task(id.clone());
                    self.append_warnings(&id, plan);
                }
                if let Some(tui) = &self.config.tui {
                    tui.append_plain_task_output(id.clone(), message.clone());
                }
                self.emit(message, true, stream, &mut output).await?;
                code = 1;
                break;
            }
            code = if pty {
                self.run_pty_command(
                    &id,
                    command,
                    plan,
                    prefixer.as_ref(),
                    &mut terminal,
                    handle,
                    &mut output,
                )
                .await?
            } else {
                // `RunningNodeProcess` prints it before the TUI listens
                self.emit(header, false, quiet, &mut output).await?;
                self.run_command(&id, pane, command, plan, stream, handle, &mut output)
                    .await?
            };
            if code != 0 {
                if !lone_pty {
                    let warning =
                        format!("Warning: command \"{command}\" exited with non-zero status code");
                    self.emit(&warning, true, quiet, &mut output).await?;
                }
                break;
            }
        }
        Ok(RunOutcome {
            code,
            terminal_output: output,
        })
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_command(
        self: &Rc<Self>,
        id: &str,
        pane: Option<&str>,
        command: &str,
        plan: &CommandsPlan,
        stream: Stream<'_>,
        handle: &Rc<SpawnedTask>,
        output: &mut String,
    ) -> anyhow::Result<i32> {
        let spawn_start = profiler::start();
        let stdin = plain_child::inherited_stdin();
        let spawned = plain_child::spawn(command, &plan.cwd, &plan.env, stdin);
        profiler::record("orchestrator:spawn", spawn_start);
        match spawned {
            Ok(child) => {
                let watched = self.watch_child(id, pane, child, None, stream, handle, output, None);
                Ok(watched.await?.0)
            }
            Err(e) => {
                // The 'error' event reaches no output listener to prefix it
                let stream = match stream {
                    Stream::Prefixed(_) => Stream::Off,
                    stream => stream,
                };
                let message = format!("Error: spawn {} {e}", plain_child::shell());
                self.emit(&message, true, stream, output).await?;
                Ok(1)
            }
        }
    }

    /// `forkProcessWithPrefixAndNotTTY`, `forkProcessWithPseudoTerminal` for a
    /// plan on a pty, or `forkProcessDirectOutputCapture` for one with an
    /// output path: the executor in its own Node, told what to run over IPC
    async fn run_fork(
        self: &Rc<Self>,
        task: TaskIdx,
        plan: &ForkPlan,
        handle: &Rc<SpawnedTask>,
    ) -> anyhow::Result<RunOutcome> {
        let id = self.id(task);
        if plan.pty {
            let mut output = String::new();
            let code = match handle.killed_code() {
                Some(code) => code,
                None => self.run_pty_fork(&id, plan, handle, &mut output).await?,
            };
            return Ok(RunOutcome {
                code,
                terminal_output: output,
            });
        }
        // As `runTask` does for a forked task without a pty
        let pane = self.config.tui.as_ref().map(|tui| {
            tui.register_running_plain_task(id.clone());
            id.as_str()
        });
        let prefixer = plan
            .prefix
            .as_deref()
            .map(|project| Rc::new(Prefixer::for_fork(project, self.config.color_supported)));
        let stream = match &prefixer {
            _ if !plan.stream_output => Stream::Off,
            Some(prefixer) => Stream::Prefixed(prefixer),
            None => Stream::Lines,
        };
        let mut output = String::new();
        if let Some(code) = handle.killed_code() {
            return Ok(RunOutcome {
                code,
                terminal_output: output,
            });
        }
        handle.resignals.set(true);
        let direct = plan.output_path.is_some();
        // The child writes fd 1 and 2 itself, after what Rust has queued
        if direct {
            let _ = tokio::task::spawn_blocking(terminal::flush).await;
        }
        let spawn_start = profiler::start();
        let forked = node_fork::fork(&plan.argv, &plan.cwd, &plan.env, direct);
        profiler::record("orchestrator:spawn", spawn_start);
        let code = match forked {
            Ok(node) => {
                let ipc = Ipc {
                    messages: node.messages,
                    sender: node.sender,
                    message: &plan.message,
                };
                let (code, signal) = self
                    .watch_child(
                        &id,
                        pane,
                        node.child,
                        Some(ipc),
                        stream,
                        handle,
                        &mut output,
                        None,
                    )
                    .await?;
                if let Some(path) = &plan.output_path {
                    return self
                        .direct_output(task, path, plan.stream_output, code, signal)
                        .await;
                }
                code
            }
            Err(e) => {
                let program = plan.argv.first().map_or("", String::as_str);
                self.emit(
                    &format!("Error: spawn {program} {e}"),
                    true,
                    stream,
                    &mut output,
                )
                .await?;
                // Printed here, as the host prints no direct fork's output
                if direct && !plan.stream_output {
                    let failure = TaskStatus::Failure;
                    self.life_cycles.print_output(&id, failure, &output).await?;
                }
                1
            }
        };
        Ok(RunOutcome {
            code,
            terminal_output: output,
        })
    }

    /// `forkProcessDirectOutputCapture`'s exit: what the child wrote, printed
    /// unless it streamed. A file it cannot read fails a discrete task, as its
    /// `getResults` rejects.
    async fn direct_output(
        &self,
        task: TaskIdx,
        path: &str,
        stream_output: bool,
        code: i32,
        signal: Option<i32>,
    ) -> anyhow::Result<RunOutcome> {
        let id = self.id(task);
        let read = {
            let path = path.to_string();
            tokio::task::spawn_blocking(move || std::fs::read(path)).await?
        };
        match read {
            Ok(bytes) => {
                let terminal_output = String::from_utf8_lossy(&bytes).into_owned();
                if !stream_output {
                    let status = match code {
                        0 => TaskStatus::Success,
                        _ => TaskStatus::Failure,
                    };
                    self.life_cycles
                        .print_output(&id, status, &terminal_output)
                        .await?;
                }
                Ok(RunOutcome {
                    code,
                    terminal_output,
                })
            }
            Err(e) => {
                let error = format!("Cannot open {path}: {e}");
                let signal = signal.map_or("null", signal_name);
                let unable = format!(
                    "Unable to print terminal output for Task \"{id}\".\nTask failed with Exit Code {code} and Signal \"{signal}\".\n\nReceived error message:\n{error}"
                );
                tracing::info!("{unable}");
                // A continuous task's exit handler reads no output
                Ok(match self.graph[task].is_continuous() {
                    true => RunOutcome {
                        code,
                        terminal_output: String::new(),
                    },
                    false => RunOutcome {
                        code: 1,
                        terminal_output: error,
                    },
                })
            }
        }
    }

    /// Reads a spawned child until it exits and its pipes and IPC channel
    /// close, or a descendant holds them past the drain. Returns its exit code,
    /// and the signal that ended it.
    #[allow(clippy::too_many_arguments)]
    async fn watch_child(
        self: &Rc<Self>,
        id: &str,
        pane: Option<&str>,
        child: plain_child::PlainChild,
        ipc: Option<Ipc<'_>>,
        stream: Stream<'_>,
        handle: &Rc<SpawnedTask>,
        output: &mut String,
        command: Option<&Rc<ParallelChild>>,
    ) -> anyhow::Result<(i32, Option<i32>)> {
        let pid = child.pid;
        let reading = self.reading();
        let _watched = handle.watch_pid(pid);
        self.live_pids().lock().unwrap().insert(pid, ipc.is_some());
        if let Some(task_processes) = &self.config.task_processes {
            task_processes.register_task_process(id.to_string(), pid as i32);
        }
        handle.started.send_replace(true);
        let live_pids = Arc::clone(self.live_pids());
        let (stdout, stderr, mut exit) = child.watch(move || {
            live_pids.lock().unwrap().remove(&pid);
        });
        // A kill during an await before the spawn found no pid to signal. Not
        // awaited: until the loop below reaps it, a zombie looks alive.
        if let Some(signal) = handle.kill_signal()
            && !handle.first_signals([pid]).is_empty()
        {
            tokio::task::spawn_local(kill_process_tree_graceful(
                pid as i32,
                Some(Either::A(signal.into())),
                None,
            ));
        }
        self.task_process_started(id, pid).await?;

        // A fork's result waits on its 'close' with no limit
        let drains = ipc.is_none();
        let (mut messages, mut sending) = match ipc {
            Some(Ipc {
                messages,
                mut sender,
                message,
            }) => {
                // Sent while the output is read: a child blocked writing a
                // full pipe reads no messages. The sender is kept, as closing
                // the channel would fail the child's `process.send`.
                let sending = async move {
                    let _ = sender.send(message).await;
                    sender
                }
                .boxed_local();
                (Some(messages), Some(sending))
            }
            None => (None, None),
        };
        let mut _sender = None;
        let mut stdout = Pipe::new(stdout);
        let mut stderr = Pipe::new(stderr);
        let messages_open =
            |m: &Option<node_fork::IpcReceiver>| m.as_ref().is_some_and(|m| m.open());
        let mut code = None;
        let mut signal = None;
        let drain = tokio::time::sleep(Duration::MAX);
        tokio::pin!(drain);
        let mut draining = false;
        let parallel = command.map(|c| &**c);
        while code.is_none() || stdout.open() || stderr.open() || messages_open(&messages) {
            tokio::select! {
                biased;
                text = stdout.read(), if stdout.open() => self.emit_child_output(pane, &text, false, stream, output, parallel, handle).await?,
                text = stderr.read(), if stderr.open() => self.emit_child_output(pane, &text, true, stream, output, parallel, handle).await?,
                message = async { messages.as_mut().unwrap().recv().await }, if messages_open(&messages) => {
                    // Re-emitted, as `NodeChildProcessWithNonDirectOutput` does
                    match message {
                        Some(Ok(message)) => self.calls().send_to_parent(&message.json).await?,
                        // Node would throw
                        Some(Err(e)) => {
                            let error = format!("Error: the executor sent a message that is not JSON: {e}\n");
                            self.emit(&error, true, stream, output).await?;
                        }
                        None => {}
                    }
                }
                sender = async { sending.as_mut().unwrap().await }, if sending.is_some() => {
                    sending = None;
                    _sender = Some(sender);
                }
                _ = exit.exited(), if code.is_none() => {
                    // Before the reap frees the pid for reuse
                    handle.pids.borrow_mut().remove(&pid);
                    self.live_pids().lock().unwrap().remove(&pid);
                    let status = exit.reap();
                    signal = status.as_ref().ok().and_then(exit_signal);
                    let exited = status.map_or(1, |status| signal_to_code(&status));
                    if let Some(command) = command {
                        command.exited(exited);
                    }
                    code = Some(exited);
                    if drains {
                        drain.as_mut().reset(tokio::time::Instant::now() + DRAIN_AFTER_EXIT);
                        draining = true;
                    }
                }
                _ = &mut drain, if draining => {
                    // A clean exit before the `readyWhen` text waits on 'close'
                    if parallel.is_some_and(ParallelChild::awaits_ready_when) {
                        draining = false;
                    } else {
                        break;
                    }
                }
            }
        }
        if stdout.open() || stderr.open() {
            self.read_on(pane, [stdout, stderr], stream, command, handle, reading);
        }
        Ok((code.unwrap_or(1), signal))
    }

    /// `RunningNodeProcess` keeps its listeners once its result settles: a
    /// descendant still writing sees its output shown, not a closed pipe
    fn read_on<R: AsyncRead + Unpin + 'static>(
        self: &Rc<Self>,
        pane: Option<&str>,
        pipes: [Pipe<R>; 2],
        stream: Stream<'_>,
        command: Option<&Rc<ParallelChild>>,
        handle: &Rc<SpawnedTask>,
        reading: oneshot::Sender<()>,
    ) {
        let this = Rc::clone(self);
        let pane = pane.map(str::to_string);
        let (prefixer, stream) = stream.detach();
        let command = command.cloned();
        let handle = Rc::clone(handle);
        self.spawn_task(async move {
            let _reading = reading;
            let stream = prefixer.as_ref().map_or(stream, Stream::Prefixed);
            let [mut stdout, mut stderr] = pipes;
            let mut shown = String::new();
            while stdout.open() || stderr.open() {
                let (text, is_stderr) = tokio::select! {
                    text = stdout.read(), if stdout.open() => (text, false),
                    text = stderr.read(), if stderr.open() => (text, true),
                };
                shown.clear();
                // Read on even so: a closed pipe would end the descendant
                let _ = this
                    .emit_child_output(
                        pane.as_deref(),
                        &text,
                        is_stderr,
                        stream,
                        &mut shown,
                        command.as_deref(),
                        &handle,
                    )
                    .await;
            }
        });
    }

    /// Held while a child's output is read or its pid is in `live_pids`,
    /// either of which can outlast its task
    fn reading(&self) -> oneshot::Sender<()> {
        let (reading, read) = oneshot::channel();
        let mut readers = self.readers.borrow_mut();
        readers.retain_mut(|r| r.try_recv() == Err(oneshot::error::TryRecvError::Empty));
        readers.push(read);
        reading
    }

    /// Resolves once every output reader has ended
    pub(in crate::native::tasks::orchestrator) async fn readers_ended(&self) {
        loop {
            let readers = std::mem::take(&mut *self.readers.borrow_mut());
            if readers.is_empty() {
                return;
            }
            for reader in readers {
                let _ = reader.await;
            }
        }
    }

    /// A parallel command's output takes its style, then counts toward
    /// `readyWhen`
    #[allow(clippy::too_many_arguments)]
    async fn emit_child_output(
        &self,
        pane: Option<&str>,
        text: &str,
        stderr: bool,
        stream: Stream<'_>,
        output: &mut String,
        command: Option<&ParallelChild>,
        handle: &SpawnedTask,
    ) -> anyhow::Result<()> {
        let Some(command) = command else {
            handle.tap(text);
            return self.emit_output(pane, text, stderr, stream, output).await;
        };
        // Node has no empty 'data' event, and picocolors would color nothing
        if text.is_empty() {
            return Ok(());
        }
        let styled = command.style(text);
        handle.tap(&styled);
        self.emit_output(pane, &styled, stderr, stream, output)
            .await?;
        command.chunk(text, stderr, output);
        Ok(())
    }

    /// A child's output, which the TUI shows in the task's pane as it comes
    async fn emit_output(
        &self,
        pane: Option<&str>,
        text: &str,
        stderr: bool,
        stream: Stream<'_>,
        output: &mut String,
    ) -> anyhow::Result<()> {
        if let (Some(id), Some(tui)) = (pane, &self.config.tui)
            && !text.is_empty()
        {
            tui.append_plain_task_output(id.to_string(), text.to_string());
        }
        self.emit(text, stderr, stream, output).await
    }

    async fn emit(
        &self,
        text: &str,
        stderr: bool,
        stream: Stream<'_>,
        output: &mut String,
    ) -> anyhow::Result<()> {
        if text.is_empty() {
            return Ok(());
        }
        match stream {
            Stream::Off => {}
            Stream::Raw => self.calls().write_task_output(text, stderr).await?,
            Stream::Lines => {
                let lines = output_style::format_lines(text, None);
                if !lines.is_empty() {
                    self.calls().write_task_output(&lines, stderr).await?;
                }
            }
            Stream::Prefixed(prefixer) => {
                let (lines, stderr) = prefixer.format(text, stderr);
                if !lines.is_empty() {
                    self.calls().write_task_output(&lines, stderr).await?;
                }
            }
        }
        output.push_str(text);
        Ok(())
    }

    /// As `runTask` writes run-commands' warnings into the pane it registered
    fn append_warnings(&self, id: &str, plan: &CommandsPlan) {
        let Some(tui) = &self.config.tui else {
            return;
        };
        for warning in &plan.warnings {
            let line = paint("yellow", warning, self.config.color_supported);
            tui.append_plain_task_output(id.to_string(), format!("{line}\r\n"));
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn run_pty_command(
        &self,
        id: &str,
        command: &str,
        plan: &CommandsPlan,
        prefixer: Option<&Rc<Prefixer>>,
        terminal: &mut Option<PseudoTerminal>,
        handle: &SpawnedTask,
        output: &mut String,
    ) -> anyhow::Result<i32> {
        if let Some(code) = handle.killed_code() {
            return Ok(code);
        }
        let _reading = self.reading();
        let (command, cwd, env, quiet, tty) = (
            command.to_string(),
            plan.cwd.clone(),
            plan.env.clone(),
            !plan.stream_output || prefixer.is_some(),
            plan.tty,
        );
        let start = move |terminal: &mut PseudoTerminal| {
            terminal.run_command(command, Some(cwd), Some(env), None, Some(quiet), tty, None)
        };
        let first = terminal.is_none();
        let Some((watched, mut rx)) = self
            .start_on_pty(id, terminal, handle, output, false, start)
            .await?
        else {
            return Ok(1);
        };
        let pid = watched.pid;
        if first {
            self.append_warnings(id, plan);
        }
        let mut last = String::new();
        let code = loop {
            match rx.recv().await {
                Some(PtyEvent::Chunk { text, header }) => {
                    if header {
                        handle.forward(&text, true);
                    } else {
                        handle.tap(&text);
                    }
                    // `writePrefixedLines`, as `runTask` writes a quiet pty's output
                    if let Some(prefixer) = prefixer {
                        self.emit(&text, false, Stream::Prefixed(prefixer), &mut String::new())
                            .await?;
                    }
                    output.push_str(&text);
                    last = text;
                }
                Some(PtyEvent::Exited(message)) => {
                    break message.as_deref().map_or(1, message_to_code);
                }
                None => break 1,
            }
        };
        self.finish_on_pty(pid, handle, quiet, &last).await?;
        Ok(code)
    }

    /// `forkProcessWithPseudoTerminal`: the executor's Node runs on the pty
    /// with its channel on fd 3, or on Windows behind `fork.js`, as JS's runs
    async fn run_pty_fork(
        &self,
        id: &str,
        plan: &ForkPlan,
        handle: &SpawnedTask,
        output: &mut String,
    ) -> anyhow::Result<i32> {
        let _reading = self.reading();
        let (argv, cwd, quiet) = (plan.argv.clone(), plan.cwd.clone(), !plan.stream_output);
        let label = plan.command_label.clone().unwrap_or_default();
        #[cfg(unix)]
        let (messages, sender, start) = {
            use std::os::fd::AsFd;
            let (parent, child_end) = std::os::unix::net::UnixStream::pair()?;
            let (messages, sender) = node_fork::connect(parent)?;
            let env = node_fork::channel_env(&plan.env);
            let start = move |terminal: &mut PseudoTerminal| {
                terminal.run_with_fd3(&argv, cwd, env, quiet, label, child_end.as_fd())
            };
            (messages, sender, start)
        };
        #[cfg(windows)]
        let (messages, sender, start) = {
            let (messages, sender, env) = node_fork::channel(&plan.env)?;
            let env = nx_child_process::windows_env(&env);
            let start = move |terminal: &mut PseudoTerminal| {
                terminal.run_argv(&argv, cwd, env, quiet, label)
            };
            (messages, sender, start)
        };
        let mut terminal = None;
        let Some((watched, mut rx)) = self
            .start_on_pty(id, &mut terminal, handle, output, true, start)
            .await?
        else {
            return Ok(1);
        };
        let pid = watched.pid;

        let mut sender = sender;
        let message = &plan.message;
        // Sent while the output is read; kept, as closing the channel would
        // fail the child's `process.send`
        let sending = async move {
            let _ = sender.send(message).await;
            sender
        };
        tokio::pin!(sending);
        let mut _sender = None;
        let mut messages = messages;
        let mut last = String::new();
        let mut code = None;
        let drain = tokio::time::sleep(Duration::MAX);
        tokio::pin!(drain);
        while code.is_none() || messages.open() {
            tokio::select! {
                biased;
                event = rx.recv(), if code.is_none() => {
                    let exited = match event {
                        Some(PtyEvent::Chunk { text, header }) => {
                            if header {
                                handle.forward(&text, true);
                            } else {
                                handle.tap(&text);
                            }
                            output.push_str(&text);
                            last = text;
                            continue;
                        }
                        Some(PtyEvent::Exited(message)) => message.as_deref().map_or(1, message_to_code),
                        None => 1,
                    };
                    // The pty's wait thread reaped it: the pid is free for reuse
                    handle.pids.borrow_mut().remove(&pid);
                    self.live_pids().lock().unwrap().remove(&pid);
                    code = Some(exited);
                    // A descendant can hold the channel open
                    drain.as_mut().reset(tokio::time::Instant::now() + DRAIN_AFTER_EXIT);
                }
                message = messages.recv(), if messages.open() => match message {
                    Some(Ok(message)) => self.calls().send_to_parent(&message.json).await?,
                    // Node would throw
                    Some(Err(e)) => output.push_str(&format!(
                        "Error: the executor sent a message that is not JSON: {e}\n"
                    )),
                    None => {}
                },
                sent = &mut sending, if _sender.is_none() => _sender = Some(sent),
                _ = &mut drain, if code.is_some() => break,
            }
        }
        let code = code.unwrap_or(1);
        self.finish_on_pty(pid, handle, quiet, &last).await?;
        // Ctrl-C went to the pty, not to nx: nx follows the executor out
        if !self.config.tui_enabled && code > 128 {
            self.calls().exit_process(code).await?;
        }
        Ok(code)
    }

    /// Opens `terminal` if it isn't, starts a child on it off this thread
    /// and registers it. `None`, with the error in `output`, if it can't.
    async fn start_on_pty<'a>(
        &self,
        id: &str,
        terminal: &mut Option<PseudoTerminal>,
        handle: &'a SpawnedTask,
        output: &mut String,
        fork: bool,
        start: impl FnOnce(&mut PseudoTerminal) -> napi::Result<ChildProcess> + Send + 'static,
    ) -> anyhow::Result<Option<(Watched<'a>, mpsc::UnboundedReceiver<PtyEvent>)>> {
        let spawn_start = profiler::start();
        let opened = terminal.take();
        // Opening a pty costs ~1ms: off this thread, so tasks start in parallel
        let spawned = tokio::task::spawn_blocking(move || {
            // The pty writes fd 1 itself, after what Rust has queued
            terminal::flush();
            let mut terminal = match opened {
                Some(terminal) => terminal,
                None => PseudoTerminal::new(PseudoTerminalOptions::default())?,
            };
            let child = start(&mut terminal)?;
            napi::Result::Ok((terminal, child.parts()))
        })
        .await
        .map_err(anyhow::Error::from)
        .and_then(|r| r.map_err(anyhow::Error::from));
        profiler::record("orchestrator:spawn", spawn_start);
        let (pty_handles, pid, output_rx, exit_rx) = match spawned {
            Ok((opened, parts)) => {
                // Held until the task's last command exits
                *terminal = Some(opened);
                parts
            }
            Err(e) => {
                let message = e.to_string();
                handle.tap(&message);
                output.push_str(&message);
                return Ok(None);
            }
        };
        let pid = pid as u32;
        let watched = handle.watch_pid(pid);
        self.live_pids().lock().unwrap().insert(pid, fork);
        // A kill that came while the pty opened found no pid to signal
        if let Some(signal) = handle.kill_signal()
            && !handle.first_signals([pid]).is_empty()
        {
            kill_process_tree_graceful(pid as i32, Some(Either::A(signal.into())), None).await;
        }
        if let Some(tui) = &self.config.tui {
            tui.register_running_pty_task(id.to_string(), &pty_handles);
        }
        if let Some(task_processes) = &self.config.task_processes {
            task_processes.register_task_process(id.to_string(), pid as i32);
        }
        handle.started.send_replace(true);
        self.task_process_started(id, pid).await?;

        // Chunks as they come, as `onOutput` reads them. The exit message
        // follows the reader's last chunk.
        let (tx, rx) = mpsc::unbounded_channel();
        let summary = self.config.tui.as_ref().and_then(|tui| tui.summary());
        let task_id = id.to_string();
        std::thread::spawn(move || {
            let send = |chunk| {
                let (text, header) = match chunk {
                    PtyOutput::Process(text) => (text, false),
                    PtyOutput::CommandHeader(text) => (text, true),
                };
                if let Some(summary) = &summary {
                    summary.output(&task_id, &text);
                }
                let _ = tx.send(PtyEvent::Chunk { text, header });
            };
            let exit = loop {
                crossbeam_channel::select! {
                    recv(output_rx) -> chunk => match chunk {
                        Ok(chunk) => send(chunk),
                        Err(_) => break exit_rx.recv().ok(),
                    },
                    recv(exit_rx) -> exit => break exit.ok(),
                }
            };
            output_rx.try_iter().for_each(send);
            let _ = tx.send(PtyEvent::Exited(exit));
        });
        Ok(Some((watched, rx)))
    }

    async fn finish_on_pty(
        &self,
        pid: u32,
        handle: &SpawnedTask,
        quiet: bool,
        last: &str,
    ) -> anyhow::Result<()> {
        handle.pids.borrow_mut().remove(&pid);
        self.live_pids().lock().unwrap().remove(&pid);
        // The pty wrote to stdout itself, as `PseudoTtyProcess` tells `output`
        if !quiet && !last.is_empty() {
            let end = last.char_indices().last().map_or(0, |(i, _)| i);
            self.calls().note_external_write(&last[end..]).await?;
        }
        Ok(())
    }

    /// `RunningNodeProcess.kill`: `signal` to the tree, then wait briefly for the end
    pub(in crate::native::tasks::orchestrator) async fn kill_spawned(
        &self,
        task: TaskIdx,
        signal: Option<&Either<String, i32>>,
    ) -> bool {
        let Some(handle) = self.spawned(task) else {
            return false;
        };
        let signal = handle.mark_killed(signal);
        let running: Vec<u32> = handle.pids.borrow().keys().copied().collect();
        let pids = match handle.resignals.get() {
            true => running,
            false => handle.first_signals(running),
        };
        futures::future::join_all(pids.into_iter().map(|pid| {
            kill_process_tree_graceful(pid as i32, Some(Either::A(signal.into())), None)
        }))
        .await;
        let mut done = handle.done.subscribe();
        let closed = async {
            let _ = done.wait_for(|done| *done).await;
            handle.commands_gone().await;
        };
        let _ = tokio::time::timeout(CLOSE_AFTER_KILL, closed).await;
        true
    }
}

#[cfg(test)]
mod tests {
    use super::{CommandsPlan, SpawnedTask, message_to_code, uses_pty};
    use napi::Either;

    fn handle() -> SpawnedTask {
        SpawnedTask {
            pids: Default::default(),
            watched: tokio::sync::watch::Sender::new(0),
            kill: Default::default(),
            resignals: Default::default(),
            started: tokio::sync::watch::Sender::new(false),
            done: tokio::sync::watch::Sender::new(false),
            log_check: Default::default(),
            output_watch: Default::default(),
            output_wanted: Default::default(),
        }
    }

    #[test]
    fn a_kill_keeps_the_code_js_gives_its_signal() {
        let handle = handle();
        let name = |s: &str| Some(Either::A(s.to_string()));
        for (signal, sent, code) in [
            (None, "SIGTERM", 143),
            (name("SIGHUP"), "SIGHUP", 129),
            (name("SIGINT"), "SIGINT", 130),
            (name("SIGQUIT"), "SIGQUIT", 131),
            (name("SIGTERM"), "SIGTERM", 143),
            (name("SIGKILL"), "SIGKILL", 128),
            (Some(Either::B(2)), "SIGINT", 128),
        ] {
            assert_eq!(handle.mark_killed(signal.as_ref()), sent);
            assert_eq!(handle.killed_code(), Some(code), "{signal:?}");
        }
    }

    #[test]
    fn a_settled_log_check_reads_no_more_output() {
        let handle = handle();
        drop(handle.watch_log(vec!["ready".into()]));
        handle.tap("still starting");
        assert!(handle.log_check.borrow().is_none());
    }

    fn plan(commands: usize, parallel: bool) -> CommandsPlan {
        CommandsPlan {
            commands: vec!["true".into(); commands],
            headers: vec![String::new(); commands],
            cwd: std::env::temp_dir().to_string_lossy().into_owned(),
            env: Default::default(),
            stream_output: false,
            parallel,
            tty: None,
            styles: Vec::new(),
            ready_when: Vec::new(),
            prefix: None,
            warnings: Vec::new(),
            env_error: None,
        }
    }

    #[test]
    fn a_pty_runs_commands_in_the_tui_or_the_last_task_when_one_is_supported() {
        assert!(uses_pty(true, true, false, &plan(1, false), false));
        assert!(uses_pty(true, false, true, &plan(1, false), false));
        assert!(!uses_pty(true, false, false, &plan(1, false), false));
        assert!(!uses_pty(false, true, true, &plan(1, false), false));
    }

    #[test]
    fn a_pty_runs_serial_commands_and_a_lone_parallel_one_but_not_parallel_commands() {
        assert!(uses_pty(true, true, false, &plan(2, false), false));
        assert!(uses_pty(true, true, false, &plan(1, true), false));
        assert!(!uses_pty(true, true, false, &plan(2, true), false));
    }

    #[test]
    fn a_pty_skips_a_prefixed_command_and_ready_when_outside_a_continuous_task() {
        let mut prefixed = plan(1, true);
        prefixed.styles = vec![super::output_style::CommandStyle {
            prefix: Some("api".into()),
            ..Default::default()
        }];
        assert!(!uses_pty(true, true, false, &prefixed, false));
        let mut colored = plan(1, true);
        colored.styles = vec![super::output_style::CommandStyle {
            color: Some("red".into()),
            ..Default::default()
        }];
        assert!(uses_pty(true, true, false, &colored, false));
        let mut ready = plan(1, true);
        ready.ready_when = vec!["up".into()];
        assert!(!uses_pty(true, true, false, &ready, false));
        // The pty ignores `readyWhen`, which keeps a continuous task running
        assert!(uses_pty(true, true, false, &ready, true));
    }

    #[test]
    fn message_to_code_reads_portable_pty_exit_messages() {
        assert_eq!(message_to_code("Success"), 0);
        assert_eq!(message_to_code("Exited with code 3"), 3);
        assert_eq!(message_to_code("Terminated by Terminated"), 143);
        assert_eq!(message_to_code("Terminated by Interrupt"), 130);
        assert_eq!(message_to_code("Terminated by Segmentation fault"), 128);
        assert_eq!(message_to_code("garbage"), 1);
    }
}
