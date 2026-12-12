//! Each task's plan: run-commands, forks, output paths

use super::*;

impl Orchestrator {
    /// The task's plan, with `extra_env` added, and the command it logs first
    pub(in crate::native::tasks::orchestrator) async fn plan_in_rust(
        self: &Rc<Self>,
        task: TaskIdx,
        extra_env: &HashMap<String, String>,
    ) -> (TaskPlan, Option<String>) {
        if self.executor_name(task) == Ok(Some("nx:noop")) {
            return (TaskPlan::Noop, None);
        }
        match self.plan_run_commands(task, extra_env) {
            Some(planned) => planned,
            None => self.plan_fork(task, extra_env).await,
        }
    }

    /// The fork `runTask` makes, or `forkProcessLegacy`'s under
    /// `NX_NATIVE_COMMAND_RUNNER=false`, and the command it logs first
    pub(super) async fn plan_fork(
        self: &Rc<Self>,
        task: TaskIdx,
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

    pub(super) fn executor_name(&self, task: TaskIdx) -> Result<Option<&str>, String> {
        self.project_graph.executor_name(&self.graph[task])
    }

    /// `temporaryOutputPath`, where a fork `forkProcessLegacy` gives no pipes
    /// writes its output; `Some(None)` when it has no hash to name it by
    pub(in crate::native::tasks::orchestrator) fn direct_output_path(
        &self,
        task: TaskIdx,
    ) -> Option<Option<String>> {
        let direct = self.statics[task].direct_output
            && self
                .config
                .process_env
                .is("NX_NATIVE_COMMAND_RUNNER", "false");
        direct.then(|| {
            let hash = self.state.borrow().hashes[task].clone()?;
            Some(self.cache.task_outputs_path(&hash))
        })
    }

    pub(in crate::native::tasks::orchestrator) fn output_path<'a>(
        &self,
        task: TaskIdx,
        path: &'a str,
    ) -> OutputPath<'a> {
        OutputPath {
            path,
            stream_output: self.statics[task].stream_output,
            capture_stderr: self.config.capture_stderr,
        }
    }

    /// `prefixedProject`: the project `NX_PREFIX_OUTPUT` starts streamed lines with
    pub(super) fn prefixed_project(&self, task: TaskIdx) -> Option<String> {
        (self.statics[task].stream_output
            && self.config.process_env.is("NX_PREFIX_OUTPUT", "true")
            && !self.config.tui_enabled)
            .then(|| self.graph[task].target.project.clone())
    }

    /// A task's env, once `load_task_envs` read it
    pub(super) fn task_env(&self, task: TaskIdx) -> Result<Arc<task_env::TaskEnv>, String> {
        let missing = || Err(format!("No env was read for {}", self.id(task)));
        self.task_envs.get(task).unwrap_or_else(missing)
    }

    /// `forkJson`, asked once per key
    pub(in crate::native::tasks::orchestrator) fn fork_json(
        self: &Rc<Self>,
        key: ForkJson,
    ) -> SharedJson {
        if let Some(json) = self.fork_json.borrow().get(&key) {
            return json.clone();
        }
        let this = Rc::clone(self);
        let json = self.shared(async move {
            this.calls()
                .fork_json(key)
                .await
                .map(Rc::new)
                .map_err(|e| e.to_string())
        });
        self.fork_json.borrow_mut().insert(key, json.clone());
        json
    }

    /// The env `runTask` starts a task with, which pipes its output while
    /// the native command runner is on
    pub(in crate::native::tasks::orchestrator) fn planned_env(
        &self,
        task: TaskIdx,
        extra_env: &HashMap<String, String>,
        output: Option<&OutputPath>,
    ) -> Result<HashMap<String, String>, String> {
        let hash = self.state.borrow().hashes[task].clone();
        let task_env = self.task_env(task)?;
        let root = self.config.workspace_root.to_string_lossy();
        let mut env = child_env(
            &task_env,
            &self.graph[task],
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
    pub(super) fn plan_run_commands(
        &self,
        task: TaskIdx,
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
        let base_env = match self.planned_env(task, extra_env, None) {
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

    /// Run-commands' warnings, which `runTask` logs without the TUI
    pub(in crate::native::tasks::orchestrator) fn logged_warnings(
        &self,
        plan: &TaskPlan,
    ) -> Vec<String> {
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
