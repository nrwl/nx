//! Plans a task, starts its processes, reads their output and stops them:
//! `nx:run-commands` on a pseudo terminal or as plain child processes, as
//! `runCommands` does, and JS executors forked over pipes, on a pseudo
//! terminal or writing their own output, as `forkProcessWithPrefixAndNotTTY`,
//! `forkProcessWithPseudoTerminal` and `forkProcessDirectOutputCapture` do.

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures::FutureExt;
use futures::future::LocalBoxFuture;
use tokio::sync::oneshot;

use crate::native::metrics::collector::TaskProcessRegistrar;
use crate::native::pseudo_terminal::process_killer::kill_process_tree_internal;
use crate::native::tui::lifecycle::AppLifeCycle;

use super::TaskStatic;
use super::caching::{LocalCache, logger_warn};
use super::command_planning::JsError;
use super::command_planning::{CommandsPlan, TaskPlan};
use super::host::{ForkJson, Host, HostCalls, RunOutcome};
use super::life_cycle::CompositeLifeCycle;
use super::output::output_style::Prefixer;
use super::task_env::{ProcessEnv, TaskEnvs};
use crate::native::project_graph::types::ProjectGraph;
use crate::native::tasks::graph::{IndexedTaskGraph, PerTask, TaskIdx};
use nx_dotenv::DotEnvFiles;

mod batch_worker;
pub use batch_worker::BatchWorker;
mod child;
mod commands;
mod fork;
mod log_matcher;
mod parallel;
mod planning;
mod pty;
pub(in crate::native::tasks::orchestrator) mod readiness;
mod spawned_task;
use planning::SharedJson;
#[cfg(test)]
pub(in crate::native::tasks::orchestrator) use planning::UNPARSED_NOT_SPREAD;
pub(in crate::native::tasks::orchestrator) use planning::{
    PlanSources, cannot_run_message, logged_command, printable_command,
};
use spawned_task::Ended;
pub(in crate::native::tasks::orchestrator) use spawned_task::{Forwarded, SpawnedTask};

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
}

#[cfg(test)]
mod tests {
    use super::{CommandsPlan, uses_pty};
    use crate::native::tasks::orchestrator::output::output_style;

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
        prefixed.styles = vec![output_style::CommandStyle {
            prefix: Some("api".into()),
            ..Default::default()
        }];
        assert!(!uses_pty(true, true, false, &prefixed, false));
        let mut colored = plan(1, true);
        colored.styles = vec![output_style::CommandStyle {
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
}
