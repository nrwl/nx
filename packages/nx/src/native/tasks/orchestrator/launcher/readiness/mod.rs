//! Whether a continuous task is ready: its readyWhen, as planned here, and
//! the probe that checks it

use std::collections::HashMap;
use std::ffi::OsString;
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use super::{PlannedLaunch, TaskLauncher, cannot_run_message};
use crate::native::tasks::executor_options::{
    CombineError, ExecutorOptions, combine_options_for_executor,
};
use crate::native::tasks::graph::TaskIdx;
use crate::native::tasks::orchestrator::caching::logger_warn;
use crate::native::tasks::orchestrator::command_planning;
use nx_js_value::JsValue;
use probes::ReadinessProbe;
use ready_signal::{ReadySignal, ReadySignalServer};
use ready_when::{
    DEFAULT_READY_TIMEOUT, NormalizeError, NormalizedReadyWhen, ReadyCheck, ReadyWhenConfig,
    ReadyWhenData,
};

pub mod probes;
pub mod ready_signal;
pub mod ready_when;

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
    pub(in crate::native::tasks::orchestrator) fn unread(&self, id: &str) -> Option<String> {
        if !self.has_config || self.inputs.is_some() {
            return None;
        }
        Some(self.error.clone().unwrap_or_else(|| {
            cannot_run_message(id, "Rust cannot read what its readyWhen reads exactly")
        }))
    }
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
    pub(in crate::native::tasks::orchestrator) config: ReadyWhenConfig,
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
pub(in crate::native::tasks::orchestrator) struct RustLaunch {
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
pub(in crate::native::tasks::orchestrator) type Prepared =
    (LaunchCheck, Option<RustProbe>, PlannedLaunch);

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
pub(in crate::native::tasks::orchestrator) struct RustProbe {
    pub(in crate::native::tasks::orchestrator) ready_when: NormalizedReadyWhen,
    env: HashMap<String, String>,
}

/// A probe's outcome, as JS reports it
#[derive(Debug, Clone)]
pub enum ProbeVerdict {
    Ready { url: Option<String> },
    Failed { message: String, not_ready: bool },
}

impl TaskLauncher {
    /// What `startContinuousTask` checks before the wait for producers
    pub(in crate::native::tasks::orchestrator) async fn prepare_launch(
        &self,
        task: TaskIdx,
        hash: Option<&str>,
    ) -> Result<RustLaunch, String> {
        let Some(inputs) = self.statics[task].ready_when.clone() else {
            return match self.unread_ready_when(task) {
                Some(error) => Err(error),
                None => Ok(RustLaunch { ready_when: None }),
            };
        };
        let data = match self.ready_when_data(&self.id(task), &inputs).await {
            Ok(data) => data?,
            Err(e) => return Err(format!("{e:#}")),
        };
        self.check_ready_when_before_wait(task, hash, &inputs, &data)?;
        Ok(RustLaunch {
            ready_when: Some((inputs, data)),
        })
    }

    /// The check `startContinuousTask` resolves after the wait, and the plan
    pub(in crate::native::tasks::orchestrator) async fn resolve_launch(
        self: &Rc<Self>,
        task: TaskIdx,
        hash: Option<&str>,
        launch: RustLaunch,
        url_env: HashMap<String, String>,
    ) -> Result<Prepared, String> {
        let id = self.id(task);
        let mut check = LaunchCheck::default();
        let mut probe = None;
        if let Some((inputs, data)) = &launch.ready_when {
            let env = self.inputs_env(task, hash, inputs, data, &url_env)?;
            let env = env.as_ref().map_err(String::as_str);
            match ready_when::normalize(&inputs.config, &id, data, env) {
                Ok(Some(ready_when)) => {
                    check.probe = true;
                    probe = Some(self.rust_probe(&id, ready_when)?);
                }
                Ok(None) => check.ready_on_start = true,
                Err(NormalizeError::Invalid(e)) => {
                    let reason = self.unchecked_reason(&id, e);
                    check.unchecked_reason = Some(reason?);
                }
                Err(NormalizeError::Env(e)) => return Err(e),
            }
        }
        let mut env = url_env;
        if let Some(probe) = &probe {
            env.extend(probe.env.clone());
        }
        let planned = self.plan_launch(task, hash, &env).await;
        Ok((check, probe, planned))
    }

    /// The env `getReadyWhen` reads, as the launcher builds it
    fn inputs_env(
        &self,
        task: TaskIdx,
        hash: Option<&str>,
        inputs: &ReadyWhenInputs,
        data: &ReadyWhenData,
        extra_env: &HashMap<String, String>,
    ) -> Result<Result<HashMap<String, String>, String>, String> {
        let options = inputs.run_commands.then_some(data.options_json.as_str());
        self.ready_when_env(task, hash, options, extra_env)
    }

    /// `getReadyWhenInputs`' data, having logged the warnings JS logs, or the
    /// error JS throws, or why Rust cannot read it as JS would
    pub(in crate::native::tasks::orchestrator) async fn ready_when_data(
        &self,
        id: &str,
        inputs: &ReadyWhenInputs,
    ) -> anyhow::Result<Result<ReadyWhenData, String>> {
        let cannot_run = |reason: &str| Ok(Err(cannot_run_message(id, reason)));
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
        // The TUI drops what `logger.warn` writes
        if self.config.tui.is_none() {
            for warning in &warnings {
                logger_warn(warning, self.config.color_supported);
            }
        }
        Ok(data)
    }

    /// `checkReadyWhenBeforeWait`: `NX_READY_URL` is known only after the
    /// wait, so this fails only when the check fails without it and, if a
    /// producer may report one, with a URL too
    fn check_ready_when_before_wait(
        &self,
        task: TaskIdx,
        hash: Option<&str>,
        inputs: &ReadyWhenInputs,
        data: &ReadyWhenData,
    ) -> Result<(), String> {
        let id = self.id(task);
        let Some(producers) = self.config.ready_producers.get(&id) else {
            return Ok(());
        };
        let env = self.inputs_env(task, hash, inputs, data, &HashMap::new())?;
        let mut envs = vec![env];
        if producers
            .iter()
            .any(|p| self.config.ready_url_producers.contains(p))
        {
            let url =
                HashMap::from([("NX_READY_URL".to_string(), "http://localhost/".to_string())]);
            envs.push(self.inputs_env(task, hash, inputs, data, &url)?);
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
            Some(NormalizeError::Env(e)) => Err(e),
            Some(NormalizeError::Invalid(e)) => self.unchecked_reason(&id, e).map(drop),
            None => Ok(()),
        }
    }

    /// `getReadinessCheck`'s rule for an invalid `readyWhen`: it fails a
    /// server something waits for, and leaves any other unchecked, for this
    /// reason
    fn unchecked_reason(
        &self,
        id: &str,
        invalid: ready_when::InvalidReadyWhen,
    ) -> Result<String, String> {
        match self.config.waited_producers.contains(id) {
            true => Err(invalid.0),
            false => Ok(invalid.0),
        }
    }

    /// `getReadinessCheck` for a task another process runs, read here
    pub(in crate::native::tasks::orchestrator) async fn shared_readiness_check(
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
            .ready_when_data(&id, inputs)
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
            Err(e) => Ok(SharedCheck {
                unchecked_reason: Some(self.unchecked_reason(&id, e).map_err(anyhow::Error::msg)?),
                ..SharedCheck::default()
            }),
        }
    }

    fn unread_ready_when(&self, task: TaskIdx) -> Option<String> {
        self.producer_ready_when(task).unread(&self.id(task))
    }

    fn producer_ready_when(&self, task: TaskIdx) -> ProducerReadyWhen {
        let statics = &self.statics[task];
        ProducerReadyWhen {
            has_config: statics.has_ready_when_config,
            inputs: statics.ready_when.clone(),
            error: statics.batch_info.as_ref().err().cloned(),
        }
    }

    /// `getReadyWhenWait` for a producer, or what it threw
    pub(in crate::native::tasks::orchestrator) async fn producer_wait(
        &self,
        id: &str,
    ) -> ProducerWait {
        let ready_when = match self.graph.idx(id) {
            Some(p) => self.producer_ready_when(p),
            None => match self.config.producer_ready_whens.get(id) {
                Some(ready_when) => ready_when.clone(),
                None => return ProducerWait::None,
            },
        };
        let invalid = |message: String, invalid_ready_when: bool| ProducerWait::Invalid {
            message,
            invalid_ready_when,
            row_wait: ReadyWait {
                timeout: Duration::from_millis(DEFAULT_READY_TIMEOUT.into()),
                timeout_message: ready_when::timeout_message(id, DEFAULT_READY_TIMEOUT, "invalid"),
            },
        };
        if let Some(error) = ready_when.unread(id) {
            return invalid(error, false);
        }
        let Some(inputs) = &ready_when.inputs else {
            return ProducerWait::None;
        };
        let data = match self.ready_when_data(id, inputs).await {
            Ok(Ok(data)) => data,
            Ok(Err(error)) => return invalid(error, false),
            Err(e) => return invalid(format!("{e:#}"), false),
        };
        match ready_when::check(&inputs.config, id, &data) {
            Ok(wait) => ProducerWait::Wait(ReadyWait {
                timeout: Duration::from_millis(wait.timeout_ms.into()),
                timeout_message: wait.timeout_message(id),
            }),
            Err(e) => invalid(e.0, true),
        }
    }

    /// The probe of a server, and the env its server needs
    fn rust_probe(&self, id: &str, ready_when: NormalizedReadyWhen) -> Result<RustProbe, String> {
        let env = match &ready_when.check {
            ReadyCheck::Signal => self.ready_signal_env(id)?,
            ReadyCheck::LogMatches(_)
            | ReadyCheck::Url(_)
            | ReadyCheck::Port { .. }
            | ReadyCheck::Command { .. } => HashMap::new(),
        };
        Ok(RustProbe { ready_when, env })
    }

    /// `waitForReadiness`; `matched` settles once a log check's output matches
    pub(in crate::native::tasks::orchestrator) async fn probe(
        &self,
        id: &str,
        ready_when: &NormalizedReadyWhen,
        matched: Option<oneshot::Receiver<()>>,
        token: &CancellationToken,
    ) -> ProbeVerdict {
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
                    Err(_) => failed(ready_when.timeout_message(id)),
                },
                _ = token.cancelled() => failed(String::new()),
            };
        }
        if let ReadyCheck::Signal = ready_when.check {
            let Some(signal) = self.subscribe_ready_signal(id) else {
                return failed(ready_when.timeout_message(id));
            };
            return tokio::select! {
                signal = tokio::time::timeout(timeout, signal) => match signal {
                    Ok(Ok(signal)) => ProbeVerdict::Ready { url: signal.url },
                    _ => failed(ready_when.timeout_message(id)),
                },
                _ = token.cancelled() => failed(String::new()),
            };
        }
        let Some(config) = ready_when.to_probe_config() else {
            return failed(ready_when.timeout_message(id));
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
            Ok(false) => failed(ready_when.timeout_message(id)),
            Err(e) => failed(format!("{e:?}")),
        }
    }

    fn ready_signal_env(&self, id: &str) -> Result<HashMap<String, String>, String> {
        let path = match &self.config.ready_signal_socket {
            Some(Ok(path)) => path.clone(),
            Some(Err(e)) => return Err(e.clone()),
            None => {
                return Err(cannot_run_message(
                    id,
                    "Nx gave this run no socket for ready signals",
                ));
            }
        };
        let server = Rc::clone(self.ready_signal.borrow_mut().get_or_insert_with(|| {
            let max_message_size = command_planning::read_env(
                &self.config.process_env.0,
                "NX_MAX_MESSAGE_SIZE",
                cfg!(windows),
            )
            .ok()
            .flatten();
            Rc::new(ReadySignalServer::new(
                path.clone(),
                max_message_size.map(String::as_str),
            ))
        }));
        server
            .env(id)
            .map(HashMap::from_iter)
            .map_err(|e| format!("listen {path}: {e}"))
    }

    fn subscribe_ready_signal(
        &self,
        id: &str,
    ) -> Option<tokio::sync::oneshot::Receiver<ReadySignal>> {
        Some(self.ready_signal.borrow().as_ref()?.subscribe(id))
    }

    pub(in crate::native::tasks::orchestrator) fn close_ready_signal(&self) {
        let server = self.ready_signal.borrow_mut().take();
        if let Some(server) = server {
            server.close();
        }
    }
}
