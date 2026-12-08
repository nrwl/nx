//! How a continuous task launches: its plan, readyWhen and shared-task checks

use super::*;

impl Orchestrator {
    /// What `startContinuousTask` checks before the wait for producers
    pub(super) async fn prepare_launch(
        self: &Rc<Self>,
        task: TaskIdx,
    ) -> Result<RustLaunch, ReadinessError> {
        let Some(inputs) = self.statics[task].ready_when.clone() else {
            return match self.unread_ready_when(task) {
                Some(error) => Err(ReadinessError::Other(error)),
                None => Ok(RustLaunch { ready_when: None }),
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
        Ok(RustLaunch {
            ready_when: Some((inputs, data)),
        })
    }

    /// The check `startContinuousTask` resolves after the wait, and the plan
    pub(super) async fn resolve_launch(
        self: &Rc<Self>,
        task: TaskIdx,
        launch: RustLaunch,
        url_env: HashMap<String, String>,
    ) -> Result<Prepared, ReadinessError> {
        let id = self.id(task);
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
                        .rust_probe(&id, ready_when)
                        .map_err(ReadinessError::Other)?;
                    probe = Some(rust_probe);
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
        let planned = self.plan_in_rust(task, &env).await;
        Ok((check, probe, planned))
    }

    /// The env `getReadyWhen` reads: the task's, or for run-commands what
    /// `processEnv` builds from the options its check reads. The outer `Err`
    /// is the task's env failing. The inner one fails the task once a check
    /// reads the env: what building it throws, or why Rust cannot build it.
    pub(super) fn ready_when_env(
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
                windows: cfg!(windows),
            },
        );
        Ok(built.map_err(|e| match e {
            PlanError::Thrown { error, .. } => error.message,
            PlanError::Unread(reason) => cannot_run_message(&id, &reason),
        }))
    }

    /// `getReadyWhenInputs`' data, having logged the warnings JS logs, or the
    /// error JS throws, or why Rust cannot read it as JS would
    pub(in crate::native::tasks::orchestrator::core) async fn ready_when_data(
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
            self.config.process_env.is("NX_VERBOSE_LOGGING", "true"),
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
    pub(super) fn check_ready_when_before_wait(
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
    pub(super) async fn shared_readiness_check(
        &self,
        task: TaskIdx,
    ) -> anyhow::Result<SharedCheck> {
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
    pub(super) fn unread_ready_when(&self, task: TaskIdx) -> Option<String> {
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
}
