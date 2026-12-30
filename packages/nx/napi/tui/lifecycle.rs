use std::sync::Arc;

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use nx_core::pseudo_terminal::pseudo_terminal::{MasterArc, ParserArc, WriterArc};
use nx_core::tui::config::{AutoExit, TuiCliArgs as RustTuiCliArgs, TuiConfig as RustTuiConfig};
use nx_core::tui::lifecycle as core;

use super::components::tasks_list::TaskStatus;
use crate::tasks::running_tasks_service::TaskReadiness;
use crate::tasks::types::{Task, TaskGraph, TaskResult};

#[napi(object)]
#[derive(Clone)]
pub struct TuiCliArgs {
    #[napi(ts_type = "string[] | undefined")]
    pub targets: Option<Vec<String>>,

    #[napi(ts_type = "boolean | number | undefined")]
    pub tui_auto_exit: Option<Either<bool, u32>>,
}

fn to_auto_exit(value: Either<bool, u32>) -> AutoExit {
    match value {
        Either::A(bool_value) => AutoExit::Boolean(bool_value),
        Either::B(int_value) => AutoExit::Integer(int_value),
    }
}

impl From<TuiCliArgs> for RustTuiCliArgs {
    fn from(js: TuiCliArgs) -> Self {
        Self {
            targets: js.targets.unwrap_or_default(),
            tui_auto_exit: js.tui_auto_exit.map(to_auto_exit),
        }
    }
}

#[napi(object)]
pub struct TuiConfig {
    #[napi(ts_type = "boolean | number | undefined")]
    pub auto_exit: Option<Either<bool, u32>>,
    pub suppress_hints: Option<bool>,
}

pub(crate) fn to_rust_tui_config(
    js_tui_config: TuiConfig,
    rust_tui_cli_args: &RustTuiCliArgs,
) -> RustTuiConfig {
    RustTuiConfig::new(
        js_tui_config.auto_exit.map(to_auto_exit),
        js_tui_config.suppress_hints,
        rust_tui_cli_args,
    )
}

#[napi]
pub enum RunMode {
    RunOne,
    RunMany,
}

impl From<RunMode> for core::RunMode {
    fn from(mode: RunMode) -> Self {
        match mode {
            RunMode::RunOne => Self::RunOne,
            RunMode::RunMany => Self::RunMany,
        }
    }
}

#[napi(object)]
pub struct BatchInfo {
    pub executor_name: String,
    pub task_ids: Vec<String>,
}

impl From<BatchInfo> for core::BatchInfo {
    fn from(info: BatchInfo) -> Self {
        Self {
            executor_name: info.executor_name,
            task_ids: info.task_ids,
        }
    }
}

#[napi(string_enum)]
pub enum BatchStatus {
    Running,
    Success,
    Failure,
}

impl From<BatchStatus> for core::BatchStatus {
    fn from(status: BatchStatus) -> Self {
        match status {
            BatchStatus::Running => Self::Running,
            BatchStatus::Success => Self::Success,
            BatchStatus::Failure => Self::Failure,
        }
    }
}

/// A docs link rendered as an OSC 8 hyperlink. Both fields come from TS so the
/// popup never hardcodes a URL.
#[napi(object)]
pub struct Link {
    pub text: String,
    pub href: String,
}

impl From<Link> for core::Link {
    fn from(link: Link) -> Self {
        Self {
            text: link.text,
            href: link.href,
        }
    }
}

/// Cache hits vs total; present only when there was a cache outcome. A bypassed
/// cache is signalled separately by `cache_skipped`.
#[napi(object)]
pub struct CacheStat {
    pub hits: u32,
    pub total: u32,
}

impl From<CacheStat> for core::CacheStat {
    fn from(stat: CacheStat) -> Self {
        Self {
            hits: stat.hits,
            total: stat.total,
        }
    }
}

/// Structured run report shown in the exit-countdown popup. The TUI builds the
/// visual from these numbers rather than receiving a pre-formatted string.
#[napi(object)]
pub struct PerformanceSummaryPayload {
    pub run_duration_ms: f64,
    pub critical_path_ms: f64,
    pub critical_path_task_count: u32,
    pub recoverable_ms: f64,
    pub cache: Option<CacheStat>,
    pub cache_skipped: bool,
    /// Already in display order; a multi-line entry embeds a task list.
    pub recommendations: Vec<String>,
    /// Phrases already in `recommendations` to hyperlink in place (e.g. the
    /// remote-cache CTA); empty when none apply.
    pub links: Vec<Link>,
}

impl From<PerformanceSummaryPayload> for core::PerformanceSummaryPayload {
    fn from(summary: PerformanceSummaryPayload) -> Self {
        Self {
            run_duration_ms: summary.run_duration_ms,
            critical_path_ms: summary.critical_path_ms,
            critical_path_task_count: summary.critical_path_task_count,
            recoverable_ms: summary.recoverable_ms,
            cache: summary.cache.map(Into::into),
            cache_skipped: summary.cache_skipped,
            recommendations: summary.recommendations,
            links: summary.links.into_iter().map(Into::into).collect(),
        }
    }
}

fn into_rust_callback(
    callback: ThreadsafeFunction<(), Unknown<'static>, (), Status, false>,
) -> Arc<dyn Fn() + Send + Sync> {
    Arc::new(move || {
        callback.call((), ThreadsafeFunctionCallMode::Blocking);
    })
}

#[napi]
pub struct AppLifeCycle {
    inner: core::AppLifeCycle,
}

#[napi]
impl AppLifeCycle {
    #[allow(clippy::too_many_arguments)]
    #[napi(constructor)]
    pub fn new(
        tasks: Vec<Task>,
        initiating_tasks: Vec<String>,
        run_mode: RunMode,
        pinned_tasks: Vec<String>,
        tui_cli_args: TuiCliArgs,
        tui_config: TuiConfig,
        title_text: String,
        workspace_root: String,
        task_graph: TaskGraph,
        ready_dependencies: std::collections::HashMap<String, Vec<String>>,
        is_cloud_enabled: Option<bool>,
    ) -> Self {
        let rust_tui_cli_args = tui_cli_args.into();
        let rust_tui_config = to_rust_tui_config(tui_config, &rust_tui_cli_args);
        Self {
            inner: core::AppLifeCycle::new(
                tasks.into_iter().map(Into::into).collect(),
                initiating_tasks,
                run_mode.into(),
                pinned_tasks,
                rust_tui_config,
                title_text,
                workspace_root,
                task_graph.into(),
                ready_dependencies,
                is_cloud_enabled,
            ),
        }
    }

    #[napi]
    pub fn start_command(&self, thread_count: Option<u32>) -> napi::Result<()> {
        self.inner.start_command(thread_count);
        Ok(())
    }

    #[napi]
    pub fn schedule_task(&self, _task: Task) -> napi::Result<()> {
        // Always intentional noop
        Ok(())
    }

    #[napi]
    pub fn start_tasks(&self, tasks: Vec<Task>, _metadata: Object) -> napi::Result<()> {
        self.inner
            .start_tasks(tasks.into_iter().map(Into::into).collect());
        Ok(())
    }

    #[napi]
    pub fn print_task_terminal_output(
        &self,
        task: Task,
        _status: String,
        output: String,
    ) -> napi::Result<()> {
        self.inner.print_task_terminal_output(task.into(), output);
        Ok(())
    }

    #[napi]
    pub fn end_tasks(&self, task_results: Vec<TaskResult>, _metadata: Object) -> napi::Result<()> {
        self.inner
            .end_tasks(task_results.into_iter().map(Into::into).collect());
        Ok(())
    }

    #[napi(async_runtime)]
    pub fn end_command(&self, summary: Option<PerformanceSummaryPayload>) -> napi::Result<()> {
        self.inner.end_command(summary.map(Into::into));
        Ok(())
    }

    #[napi(js_name = "__init")]
    pub fn __init(
        &self,
        done_callback: ThreadsafeFunction<(), Unknown<'static>, (), Status, false>,
    ) -> napi::Result<()> {
        let done_callback = into_rust_callback(done_callback);
        within_runtime_if_available(|| self.inner.init(done_callback))
            .map_err(|e| napi::Error::from_reason(e.to_string()))
    }

    #[napi]
    pub fn register_running_task(
        &self,
        task_id: String,
        pty_handles: &External<(ParserArc, WriterArc, MasterArc)>,
    ) {
        self.inner.register_running_task(task_id, pty_handles);
    }

    #[napi]
    pub fn register_running_task_with_empty_parser(&self, task_id: String) {
        self.inner.register_running_task_with_empty_parser(task_id);
    }

    #[napi]
    pub fn append_task_output(&self, task_id: String, output: String, is_pty_output: bool) {
        self.inner
            .append_task_output(task_id, output, is_pty_output);
    }

    #[napi]
    pub fn set_task_status(&self, task_id: String, status: TaskStatus) {
        self.inner.set_task_status(task_id, status.into());
    }

    #[napi]
    pub fn set_task_readiness(&self, task_id: String, readiness: TaskReadiness) {
        self.inner.set_task_readiness(task_id, readiness.into());
    }

    #[napi]
    pub fn set_task_timing(&self, task_id: String, start_time: i64, end_time: i64) {
        self.inner.set_task_timing(task_id, start_time, end_time);
    }

    #[napi]
    pub fn register_forced_shutdown_callback(
        &self,
        forced_shutdown_callback: ThreadsafeFunction<(), Unknown<'static>, (), Status, false>,
    ) -> napi::Result<()> {
        self.inner
            .register_forced_shutdown_callback(into_rust_callback(forced_shutdown_callback));
        Ok(())
    }

    #[napi(js_name = "__setCloudMessage")]
    pub fn __set_cloud_message(&self, message: String) {
        self.inner.set_cloud_message(message);
    }

    #[napi]
    pub fn set_estimated_task_timings(
        &self,
        timings: std::collections::HashMap<String, i64>,
    ) -> napi::Result<()> {
        self.inner.set_estimated_task_timings(timings);
        Ok(())
    }

    #[napi]
    pub fn register_running_batch(
        &self,
        batch_id: String,
        batch_info: BatchInfo,
    ) -> napi::Result<()> {
        self.inner
            .register_running_batch(batch_id, batch_info.into());
        Ok(())
    }

    #[napi]
    pub fn append_batch_output(&self, batch_id: String, output: String) -> napi::Result<()> {
        self.inner.append_batch_output(batch_id, output);
        Ok(())
    }

    #[napi]
    pub fn set_batch_status(&self, batch_id: String, status: BatchStatus) -> napi::Result<()> {
        self.inner.set_batch_status(batch_id, status.into());
        Ok(())
    }

    /// Set a clickable Nx Cloud link in the TUI: `label` is the text shown,
    /// `url` is opened when it's clicked. This is a `LifeCycle` method so the Nx
    /// Cloud client can call it via the lifecycle it already receives.
    #[napi]
    pub fn set_cloud_link(&self, label: String, url: String) -> napi::Result<()> {
        self.inner.set_cloud_link(label, url);
        Ok(())
    }
}

#[napi]
pub fn restore_terminal() -> napi::Result<()> {
    Ok(core::restore_terminal()?)
}
