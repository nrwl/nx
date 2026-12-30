//! `TaskOrchestrator`'s JS API: it converts what JS passes, and makes a
//! promise of each call queued on the orchestrator thread

use std::future::Future;
use std::sync::Arc;

use napi::bindgen_prelude::*;
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use nx_core::daemon::error::DaemonClientError;
use nx_core::project_graph::hashing::HashingProjectGraph;
use nx_core::tasks::orchestrator::host as core_host;
use nx_core::tasks::orchestrator::task_orchestrator::{self as core, Hashing, TaskIoSubscribers};
use nx_core::tasks::types::TaskGraph;

use crate::daemon::{NativeDaemonClient, rejection as daemon_rejection};
use crate::tasks::hash_planner::HashPlanner;
use crate::tasks::life_cycles::{CommandEnd, PerformanceEnv, PerformanceSummary};
use crate::tasks::task_hasher::TaskHasher;
use crate::tasks::task_io;
use crate::tui::lifecycle::PerformanceSummaryPayload;
use crate::ultracache::UltracacheConfigurations;

mod host;
mod js_running_task;
pub mod options;
pub mod output;

use host::{HostFn, TsfnHost};
pub use js_running_task::JsRunningTask;
use options::{DaemonHashing, OrchestratorOptions, ScheduledBatch, TaskStatic};
use output::TuiSummary;

#[napi(object)]
pub struct OrchestratorTaskResult {
    pub task_id: String,
    #[napi(ts_type = "string")]
    pub status: String,
    pub code: i32,
    pub terminal_output: Option<String>,
}

impl From<core_host::TaskResult> for OrchestratorTaskResult {
    fn from(r: core_host::TaskResult) -> Self {
        Self {
            task_id: r.task_id,
            status: r.status.as_str().into(),
            code: r.code,
            terminal_output: r.terminal_output,
        }
    }
}

#[napi(object)]
pub struct TaskStatusEntry {
    pub task_id: String,
    #[napi(ts_type = "string")]
    pub status: String,
}

/// What `run()` resolves to
#[napi(object)]
pub struct RunOutcome {
    pub statuses: Vec<TaskStatusEntry>,
    /// Milliseconds since the loops started and since they finished, on a
    /// monotonic clock, for JS's `task-execution` measure
    pub execution: Option<ExecutionTimes>,
    /// What the Rust life cycles' `endCommand` left for JS
    pub command_end: Option<CommandEnd>,
}

#[napi(object)]
pub struct ExecutionTimes {
    pub since_start: f64,
    pub since_end: f64,
}

impl From<core::RunResult> for RunOutcome {
    fn from(run: core::RunResult) -> Self {
        Self {
            statuses: run
                .statuses
                .into_iter()
                .map(|(task_id, status)| TaskStatusEntry {
                    task_id,
                    status: status.as_str().into(),
                })
                .collect(),
            execution: run
                .execution
                .map(|(since_start, since_end)| ExecutionTimes {
                    since_start,
                    since_end,
                }),
            command_end: run.command_end.map(Into::into),
        }
    }
}

/// The error a failed job rejects with
fn rejection(env: &Env, e: anyhow::Error) -> Error {
    match e.downcast::<DaemonClientError>() {
        // As the daemon client's own calls reject, for JS to rebuild its error
        Ok(daemon) => daemon_rejection(env, daemon),
        Err(e) => Error::from_reason(format!("{:#}", e)),
    }
}

/// The promise of a queued job, which rejects rather than throws, so
/// `.catch()` on the call sees it
fn promise<'env, T: Send + 'static, V: ToNapiValue>(
    env: &'env Env,
    job: impl Future<Output = anyhow::Result<T>> + Send + 'static,
    then: impl FnOnce(T) -> V + 'static,
) -> Result<PromiseRaw<'env, V>> {
    env.spawn_future_with_callback(async move { Ok(job.await) }, move |env, result| {
        result.map(then).map_err(|e| rejection(env, e))
    })
}

fn results(results: Vec<core_host::TaskResult>) -> Vec<OrchestratorTaskResult> {
    results.into_iter().map(Into::into).collect()
}

#[napi]
pub struct TaskOrchestrator {
    inner: core::TaskOrchestrator,
}

#[napi]
impl TaskOrchestrator {
    #[napi(constructor)]
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        // `nativeTaskGraph` of the full task graph, where hashing or readiness
        // reads it, else of the run's
        #[napi(ts_arg_type = "ExternalObject<TaskGraph>")] graph: &External<TaskGraph>,
        #[napi(ts_arg_type = "ExternalObject<HashingProjectGraph>")] project_graph: &External<
            Arc<HashingProjectGraph>,
        >,
        statics: Vec<TaskStatic>,
        options: OrchestratorOptions,
        // The in-process hasher's, so tasks without a custom hasher hash here
        hasher: Option<&TaskHasher>,
        planner: Option<&HashPlanner>,
        // The run's, which the in-process hasher plans from
        ultracache_configurations: Option<&UltracacheConfigurations>,
        // The daemon, where it is on: it checks and records outputs, and
        // hashes where `daemon_hashing` says how
        daemon: Option<&NativeDaemonClient>,
        daemon_hashing: Option<DaemonHashing>,
        #[napi(ts_arg_type = "(call: HostCall) => Promise<any>")] host: HostFn,
        tui_summary: Option<&TuiSummary>,
        // Called once the TUI has closed
        #[napi(ts_arg_type = "() => void")] tui_done: Option<
            ThreadsafeFunction<(), Unknown<'static>, (), Status, false>,
        >,
    ) -> Result<Self> {
        let summary = tui_summary.map(TuiSummary::marks);
        let hashing = match (hasher, planner, daemon_hashing) {
            (Some(hasher), Some(planner), _) => Some(Hashing::InProcess {
                hasher: &hasher.inner,
                planner: &planner.inner,
                ultracache_configurations: ultracache_configurations.map(|c| &c.inner),
            }),
            (_, _, Some(daemon)) => Some(Hashing::Daemon(daemon.into())),
            _ => None,
        };
        let host = TsfnHost {
            call: host,
            colors: options.color_supported,
            tui: options.tui.is_some(),
            task_io: task_io::threaded_subscribers(),
            summary: summary.clone(),
        };
        let subscribers = TaskIoSubscribers {
            pids: task_io::has_task_pid_subscribers(),
            inputs: task_io::has_task_input_subscribers(),
        };
        let tui_done = tui_done.map(|done| {
            Box::new(move || {
                done.call((), ThreadsafeFunctionCallMode::Blocking);
            }) as Box<dyn Fn() + Send + Sync>
        });
        // The TUI's own tasks spawn there too
        let inner = within_runtime_if_available(|| {
            core::TaskOrchestrator::new(
                graph,
                Arc::clone(project_graph),
                statics.into_iter().map(Into::into).collect(),
                options.into(),
                hashing,
                daemon.map(NativeDaemonClient::client),
                tokio::runtime::Handle::current(),
                host,
                subscribers,
                summary,
                tui_done,
            )
        })?;
        Ok(Self { inner })
    }

    /// Nx Cloud's latest message, for the TUI to show
    #[napi]
    pub fn set_cloud_message(&self, message: String) {
        self.inner.set_cloud_message(message);
    }

    /// Starts and ends the TUI's command, for a run that failed before it started one
    #[napi]
    pub fn end_tui(&self, thread_count: u32, summary: Option<PerformanceSummaryPayload>) {
        self.inner.end_tui(thread_count, summary.map(Into::into));
    }

    #[napi]
    pub fn init<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, ()>> {
        promise(env, self.inner.init(), |()| ())
    }

    /// `run()` between JS's `startCommand` and `endCommand`, after which the
    /// Rust life cycles end
    #[napi]
    pub fn run<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, RunOutcome>> {
        promise(env, self.inner.run(), Into::into)
    }

    /// `PerformanceAnalysis.summary()` from the Rust life cycles
    #[napi]
    pub fn performance_summary(&self, env: PerformanceEnv) -> Option<PerformanceSummary> {
        self.inner.performance_summary(env.into()).map(Into::into)
    }

    /// Stops the run; resolves once cleanup has run
    #[napi]
    pub fn stop<'env>(&self, env: &'env Env) -> Result<PromiseRaw<'env, ()>> {
        promise(env, self.inner.stop(), |()| ())
    }

    #[napi]
    pub fn process_tasks<'env>(
        &self,
        env: &'env Env,
        task_ids: Vec<String>,
    ) -> Result<PromiseRaw<'env, ()>> {
        promise(env, self.inner.process_tasks(task_ids), |()| ())
    }

    #[napi]
    pub fn resolve_cached_tasks<'env>(
        &self,
        env: &'env Env,
        do_not_skip_cache: bool,
        task_ids: Vec<String>,
        group_id: u32,
    ) -> Result<PromiseRaw<'env, Vec<OrchestratorTaskResult>>> {
        let resolved = self
            .inner
            .resolve_cached_tasks(do_not_skip_cache, task_ids, group_id);
        promise(env, resolved, results)
    }

    #[napi]
    pub fn run_task_directly<'env>(
        &self,
        env: &'env Env,
        do_not_skip_cache: bool,
        task_id: String,
        group_id: u32,
    ) -> Result<PromiseRaw<'env, OrchestratorTaskResult>> {
        let result = self
            .inner
            .run_task_directly(do_not_skip_cache, task_id, group_id);
        promise(env, result, Into::into)
    }

    /// The next batch the schedule holds, if any
    #[napi]
    pub fn next_batch(&self) -> Result<Option<ScheduledBatch>> {
        Ok(self.inner.next_batch()?.map(Into::into))
    }

    #[napi]
    pub fn apply_from_cache_or_run_batch<'env>(
        &self,
        env: &'env Env,
        do_not_skip_cache: bool,
        batch_id: String,
        group_id: u32,
    ) -> Result<PromiseRaw<'env, Vec<OrchestratorTaskResult>>> {
        let batch = self
            .inner
            .apply_from_cache_or_run_batch(do_not_skip_cache, batch_id, group_id);
        promise(env, batch, results)
    }

    /// Resolves to the task's `RunningTask` once it started, or did not
    #[napi(ts_return_type = "Promise<RunningTask>")]
    pub fn start_continuous_task<'env>(
        &self,
        env: &'env Env,
        task_id: String,
        group_id: u32,
    ) -> Result<PromiseRaw<'env, JsRunningTask>> {
        JsRunningTask::start(env, self.inner.continuous_task(task_id), group_id)
    }

    /// Resolves once the exit of a continuous task this thread started or
    /// watches is handled, and no command it left runs
    #[napi]
    pub fn continuous_task_exit_handled<'env>(
        &self,
        env: &'env Env,
        task_id: String,
    ) -> Result<PromiseRaw<'env, ()>> {
        let handled = self.inner.continuous_task(task_id).exit_handled();
        promise(env, handled, |()| ())
    }

    /// Removes this process's claims on the run's continuous tasks' rows
    #[napi]
    pub fn release_continuous_rows(&self) -> anyhow::Result<()> {
        self.inner.release_continuous_rows()
    }

    /// Kills the children this orchestrator spawned, for a process exit hook
    #[napi]
    pub fn kill_spawned_processes(&self) {
        self.inner.kill_spawned_processes();
    }

    /// Kills the forks and batch workers still running, as JS's `dispose`
    /// does, and ends the orchestrator thread once no shared task is watched
    /// and no child is read; calls still in flight then are cancelled and reject
    #[napi]
    pub fn dispose(&mut self) {
        self.inner.dispose();
    }
}

#[napi]
pub fn kill_processes_left_running() {
    core::kill_processes_left_running();
}
