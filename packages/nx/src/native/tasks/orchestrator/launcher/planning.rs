//! Each task's plan: run-commands, forks, output paths

use std::collections::HashMap;
use std::rc::Rc;
use std::sync::Arc;

use futures::FutureExt;
use futures::future::{LocalBoxFuture, Shared};
use tokio::sync::oneshot;

use super::super::caching::LocalCache;
use super::super::command_planning::{
    CommandsPlan, ForkPlan, JsError, PlanContext, PlanError, TaskPlan, plan_plain_commands,
    ready_when_env, run_commands_options,
};
use super::super::host::ForkJson;
use super::super::output::paint;
use super::super::task_env::{OutputPath, TaskEnv, TaskEnvs, child_env};
use super::super::{AWAITED_PANIC, TaskStatic};
use super::TaskLauncher;
use crate::native::project_graph::hashing::HashingProjectGraph;
use crate::native::tasks::graph::{PerTask, TaskIdx};
use crate::native::tasks::types::Task;

pub(in crate::native::tasks::orchestrator) type SharedJson =
    Shared<LocalBoxFuture<'static, Result<Rc<String>, String>>>;

/// What planning reads of the run, beyond its options
pub(in crate::native::tasks::orchestrator) struct PlanSources {
    pub project_graph: Arc<HashingProjectGraph>,
    pub statics: Rc<PerTask<TaskStatic>>,
    pub cache: Arc<dyn LocalCache>,
    pub task_envs: Arc<TaskEnvs>,
}

impl TaskLauncher {
    /// The task's plan, with `extra_env` added, and the command it logs first
    pub(super) async fn plan_in_rust(
        self: &Rc<Self>,
        task: TaskIdx,
        hash: Option<&str>,
        extra_env: &HashMap<String, String>,
    ) -> (TaskPlan, Option<String>) {
        if self.executor_name(task) == Ok(Some("nx:noop")) {
            return (TaskPlan::Noop, None);
        }
        match self.plan_run_commands(task, hash, extra_env) {
            Some(planned) => planned,
            None => self.plan_fork(task, hash, extra_env).await,
        }
    }

    /// The fork `runTask` makes, or `forkProcessLegacy`'s under
    /// `NX_NATIVE_COMMAND_RUNNER=false`, and the command it logs first
    pub(in crate::native::tasks::orchestrator) async fn plan_fork(
        self: &Rc<Self>,
        task: TaskIdx,
        hash: Option<&str>,
        extra_env: &HashMap<String, String>,
    ) -> (TaskPlan, Option<String>) {
        let id = self.id(task);
        let t = &self.graph[task];
        // `createTask` already threw for a task without an executor
        let Some(json) = self.statics[task].fork_message.as_deref() else {
            let reason = "JSON cannot carry its overrides to a forked process";
            return cannot_run(&id, reason);
        };
        let Some(message) = json.strip_suffix('}') else {
            return cannot_run(&id, "its fork message is not a JSON object");
        };
        let output_path = match self.direct_output_path(task, hash) {
            Some(None) => return cannot_run(&id, "it has no hash to name its output file"),
            path => path.flatten(),
        };
        let output = output_path
            .as_deref()
            .map(|path| self.output_path(task, path));
        let mut env = match self.planned_env(task, hash, extra_env, output.as_ref()) {
            Ok(env) => env,
            Err(e) => return thrown(e),
        };
        let stream_output = self.statics[task].stream_output;
        let tui = self.config.tui_enabled;
        // `forkProcess`'s pty choice, with `runTaskInForkedProcess`'
        // `disablePseudoTerminal`
        let pty = self.config.pty_supported
            && (tui
                || (self.config.initiating_project.is_some()
                    && (!t.is_continuous() || self.config.initiating_tasks.contains(&id))))
            && (tui || (stream_output && self.prefixed_project(task).is_none()));
        let printed = match pty || stream_output {
            true => match printable_command(t, json) {
                Some(command) => Some(command),
                None => return cannot_run(&id, UNPARSED_NOT_SPREAD),
            },
            false => None,
        };
        let graph = match self.fork_json(ForkJson::FullTaskGraph).await {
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

    fn executor_name(&self, task: TaskIdx) -> Result<Option<&str>, String> {
        self.project_graph.executor_name(&self.graph[task])
    }

    /// `temporaryOutputPath`, where a fork `forkProcessLegacy` gives no pipes
    /// writes its output; `Some(None)` when it has no hash to name it by
    fn direct_output_path(&self, task: TaskIdx, hash: Option<&str>) -> Option<Option<String>> {
        let direct = self.statics[task].direct_output
            && self
                .config
                .process_env
                .is("NX_NATIVE_COMMAND_RUNNER", "false");
        direct.then(|| Some(self.cache.task_outputs_path(hash?)))
    }

    fn output_path<'a>(&self, task: TaskIdx, path: &'a str) -> OutputPath<'a> {
        OutputPath {
            path,
            stream_output: self.statics[task].stream_output,
            capture_stderr: self.config.capture_stderr,
        }
    }

    /// The project `NX_PREFIX_OUTPUT` starts streamed lines with
    fn prefixed_project(&self, task: TaskIdx) -> Option<String> {
        (self.statics[task].stream_output
            && self.config.process_env.is("NX_PREFIX_OUTPUT", "true")
            && !self.config.tui_enabled)
            .then(|| self.graph[task].target.project.clone())
    }

    /// A task's env, once `load_task_envs` read it
    fn task_env(&self, task: TaskIdx) -> Result<Arc<TaskEnv>, String> {
        let missing = || Err(format!("No env was read for {}", self.id(task)));
        self.task_envs.get(task).unwrap_or_else(missing)
    }

    /// `forkJson`, asked once per key
    pub(super) fn fork_json(self: &Rc<Self>, key: ForkJson) -> SharedJson {
        if let Some(json) = self.fork_json.borrow().get(&key) {
            return json.clone();
        }
        let this = Rc::clone(self);
        let (tx, rx) = oneshot::channel();
        self.spawn_task(async move {
            let json = this.calls().fork_json(key).await;
            let _ = tx.send(json.map(Rc::new).map_err(|e| e.to_string()));
        });
        let json = async move { rx.await.unwrap_or_else(|_| panic!("{AWAITED_PANIC}")) }
            .boxed_local()
            .shared();
        self.fork_json.borrow_mut().insert(key, json.clone());
        json
    }

    /// The env `runTask` starts a task with, which pipes its output while
    /// the native command runner is on
    fn planned_env(
        &self,
        task: TaskIdx,
        hash: Option<&str>,
        extra_env: &HashMap<String, String>,
        output: Option<&OutputPath>,
    ) -> Result<HashMap<String, String>, String> {
        let task_env = self.task_env(task)?;
        let root = self.config.workspace_root.to_string_lossy();
        let mut env = child_env(
            &task_env,
            &self.graph[task],
            hash,
            &self.statics[task].overrides_hash,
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
        hash: Option<&str>,
        extra_env: &HashMap<String, String>,
    ) -> Option<(TaskPlan, Option<String>)> {
        if self
            .config
            .process_env
            .is("NX_RUN_COMMANDS_DIRECTLY", "false")
        {
            return None;
        }
        let id = self.id(task);
        let Some(input) = self.statics[task].run_commands_options.as_deref() else {
            return (self.executor_name(task) == Ok(Some("nx:run-commands")))
                .then(|| cannot_run(&id, "JSON cannot carry its overrides"));
        };
        let base_env = match self.planned_env(task, hash, extra_env, None) {
            Ok(env) => env,
            Err(e) => return Some(thrown(e)),
        };
        let verbose = self.config.process_env.is("NX_VERBOSE_LOGGING", "true");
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
            true => match printable_command(&self.graph[task], input) {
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

    /// The env `getReadyWhen` reads: the task's, or for run-commands what
    /// `processEnv` builds from `run_commands_options`, the options its check
    /// reads. The outer `Err` is the task's env failing. The inner one fails
    /// the task once a check reads the env: what building it throws, or why
    /// Rust cannot build it.
    pub(in crate::native::tasks::orchestrator) fn ready_when_env(
        &self,
        task: TaskIdx,
        hash: Option<&str>,
        run_commands_options: Option<&str>,
        extra_env: &HashMap<String, String>,
    ) -> Result<Result<HashMap<String, String>, String>, String> {
        // As `startContinuousTask` reads the env it launches with
        let output_path = self.direct_output_path(task, hash).flatten();
        let output = output_path
            .as_deref()
            .map(|path| self.output_path(task, path));
        let base_env = self.planned_env(task, hash, extra_env, output.as_ref())?;
        let Some(options_json) = run_commands_options else {
            return Ok(Ok(base_env));
        };
        let id = self.id(task);
        let mut dotenv = self.env_files.borrow_mut();
        let built = ready_when_env(
            options_json,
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
        Ok(built.map_err(|e| match e {
            PlanError::Thrown { error, .. } => error.message,
            PlanError::Unread(reason) => cannot_run_message(&id, &reason),
        }))
    }

    /// Run-commands' warnings, which `runTask` logs without the TUI
    pub(super) fn logged_warnings(&self, plan: &TaskPlan) -> Vec<String> {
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
}

/// Why a task fails where Rust cannot run it as JS would: under the
/// experiment there is no JS fallback
pub(in crate::native::tasks::orchestrator) fn cannot_run_message(
    task_id: &str,
    reason: &str,
) -> String {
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
pub(in crate::native::tasks::orchestrator) const UNPARSED_NOT_SPREAD: &str =
    "JS spreads an __overrides_unparsed__ that is neither a string nor an array";

/// `getPrintableCommandArgsForTask(task).join(' ')`, from the `overrides` in
/// `json`; None where JS would throw
pub(in crate::native::tasks::orchestrator) fn printable_command(
    task: &Task,
    json: &str,
) -> Option<String> {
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
pub(in crate::native::tasks::orchestrator) fn logged_command(
    command: &str,
    colors: bool,
) -> String {
    let command = command.strip_prefix("run ").unwrap_or(command);
    let command = super::super::output::format_command(command, colors);
    format!("\n{}{command}\n\n", paint("dim", "> ", colors))
}
