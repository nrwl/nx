//! The JS side of the orchestrator. The run loop decides; the host does the
//! work only JS can: hashing, the JS remote caches, life cycles, executors and output.

pub use crate::native::tasks::task_status::TaskStatus;
use std::collections::HashMap;

use futures::future::LocalBoxFuture;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::output::Entry;
use crate::native::tasks::task_io::{TaskInputInfo, TaskOutputsUpdate, TaskPidUpdate};
use crate::native::tasks::types::{Task, TaskResult as LifeCycleTaskResult};
pub use crate::native::tui::components::tasks_list::TaskStatus as TuiTaskStatus;
use crate::native::tui::lifecycle::PerformanceSummaryPayload;

use crate::native::tasks::running_tasks_service::TaskReadiness;

pub trait Host {
    /// One host operation, named by `kind`, with a JSON payload and result
    fn call(&self, kind: &'static str, payload: Value)
    -> LocalBoxFuture<'_, anyhow::Result<Value>>;

    /// Queues text for the terminal, in order with everything else written
    fn terminal(&self, entry: Entry<'_>);

    /// Resolves once `task_io`'s pid subscribers have heard it
    fn task_process_started(&self, update: TaskPidUpdate)
    -> LocalBoxFuture<'_, anyhow::Result<()>>;

    /// Resolves once `task_io`'s input subscribers have heard it
    fn task_inputs(&self, info: TaskInputInfo) -> LocalBoxFuture<'_, anyhow::Result<()>>;

    /// The files a task's cache write found for its outputs, in `task_io`
    fn task_outputs(&self, update: TaskOutputsUpdate) -> LocalBoxFuture<'_, anyhow::Result<()>>;

    /// Tells the TUI and the TUI summary, which are Rust's, without JS
    fn display(&self, update: Display<'_>) -> LocalBoxFuture<'_, anyhow::Result<()>>;

    /// Whether there is a TUI for the life cycle hooks `Display` carries
    fn has_tui(&self) -> bool;
}

/// The `RunningTask` a caller of `startContinuousTask` keeps: each call
/// resolves once the handle has heard it
pub trait JsHandle {
    fn output(&self, output: &str, is_command_header: bool) -> LocalBoxFuture<'_, ()>;
    /// After its output
    fn exit(&self, code: i32, terminal_output: &str) -> LocalBoxFuture<'_, ()>;
}

/// What the TUI and its summary show, set by the orchestrator
pub enum Display<'a> {
    Statuses(&'a [StatusUpdate]),
    Readiness {
        task_id: &'a str,
        status: TaskReadiness,
    },
    EstimatedTimings(&'a HashMap<String, f64>),
    /// The life cycle hooks of the TUI the orchestrator made
    CommandStarted(usize),
    TasksStarted(Vec<Task>),
    /// `(task id, terminal output)`
    Outputs(Vec<(&'a str, &'a str)>),
    TasksEnded(Vec<LifeCycleTaskResult>),
    CommandEnded(Option<PerformanceSummaryPayload>),
}

impl StatusUpdate {
    /// The TUI's status, as JS's `parseTaskStatus` reads the run status
    pub fn shown(&self) -> Option<TuiTaskStatus> {
        self.display.or_else(|| self.status.as_str().parse().ok())
    }
}

/// The TUI's status for a task: `display` when given, else its run status
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StatusUpdate {
    pub task_id: String,
    pub status: TaskStatus,
    pub display: Option<TuiTaskStatus>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TaskResult {
    pub task_id: String,
    pub status: TaskStatus,
    pub code: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub terminal_output: Option<String>,
}

#[napi_derive::napi(object)]
pub struct OrchestratorTaskResult {
    pub task_id: String,
    #[napi(ts_type = "string")]
    pub status: String,
    pub code: i32,
    pub terminal_output: Option<String>,
}

impl From<TaskResult> for OrchestratorTaskResult {
    fn from(r: TaskResult) -> Self {
        Self {
            task_id: r.task_id,
            status: r.status.as_str().into(),
            code: r.code,
            terminal_output: r.terminal_output,
        }
    }
}

/// A task Rust hashed: what `createHashDetails` would put on the task
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct HashedTask {
    pub task_id: String,
    pub value: String,
    /// `hashTaskCommand`, folded into `value`
    pub command: String,
    /// `hashDetails.nodes`
    pub details: Value,
}

/// A result written to the local cache
#[derive(Debug)]
pub struct CachedTask {
    pub task_id: String,
    pub code: i32,
    pub expanded_outputs: Vec<String>,
    pub outputs_below_a_link: Vec<String>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PostRun<'a> {
    /// Each output, once
    pub results: &'a [TaskResult],
    /// Outputs printed first: replayed cache hits', or an exited planned task's
    pub print: &'a [PrintedTask<'a>],
    /// Milliseconds since the epoch, as `Date.now()`
    pub ended_at: f64,
    pub end: &'a [TaskResult],
    /// Shown once JS has ended the tasks, as `endTasks` showed them
    #[serde(skip)]
    pub statuses: &'a [StatusUpdate],
    /// Rust's times for `end`'s batch tasks, and the end of each task Rust stopped
    pub times: &'a [TaskTimes],
    pub group_id: usize,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PrintedTask<'a> {
    pub task_id: &'a str,
    pub status: TaskStatus,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RunOutcome {
    pub code: i32,
    pub terminal_output: String,
}

/// `hashTasks`' answer: each hashed task's hash, and each failed task's error
#[derive(Deserialize, Debug, Clone, Default)]
pub struct HostHashes {
    pub hashes: HashMap<String, String>,
    pub errors: HashMap<String, String>,
}

#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct InitData {
    pub remote_cache: Option<RemoteCacheKind>,
}

/// The remote cache JS chose: the self-hosted HTTP one, or one only JS can call
#[derive(Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum RemoteCacheKind {
    Http,
    Js,
}

/// Typed calls over [`Host::call`]
pub struct HostCalls<'a>(pub &'a dyn Host);

/// An edge as JS writes it in a `TaskGraph`
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct EdgePayload {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wait_for: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub inputs: Option<bool>,
}

impl From<&crate::native::tasks::types::TaskGraphEdge> for EdgePayload {
    fn from(e: &crate::native::tasks::types::TaskGraphEdge) -> Self {
        Self {
            id: e.id.clone(),
            wait_for: e.wait_for.clone(),
            inputs: e.inputs,
        }
    }
}

/// What `forkProcessForBatch` forks
#[derive(Clone)]
pub struct BatchFork {
    /// `forkedNodeArgv(worker)`
    pub argv: Vec<String>,
    pub cwd: String,
    pub env: HashMap<String, String>,
    /// The `RunTasks` message, as JSON
    pub message: String,
    /// Where the worker's output goes when it is not printed as it comes
    pub capture_path: Option<String>,
}

// The env's values may be secrets
impl std::fmt::Debug for BatchFork {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BatchFork")
            .field("argv", &self.argv)
            .field("cwd", &self.cwd)
            .field("env", &format_args!("{} vars", self.env.len()))
            .field("capture_path", &self.capture_path)
            .finish_non_exhaustive()
    }
}

/// A batch task's result, as its worker reported it
#[derive(Debug, Clone)]
pub struct BatchTaskReport {
    pub task_id: String,
    pub success: bool,
    pub status: Option<String>,
    pub terminal_output: Option<String>,
    pub start_time: Option<f64>,
    pub end_time: Option<f64>,
}

/// `printBatchFold`'s fold
#[derive(Debug)]
pub struct BatchFold<'a> {
    pub label: String,
    /// For the group's icon
    pub worst: TaskStatus,
    pub captured_output_path: Option<&'a str>,
    pub trailer: Option<&'a str>,
    /// The tasks given a line pointing at the fold
    pub redirects: Vec<(&'a str, TaskStatus)>,
}

/// What `forkJson` builds: the pruned full or run task graph, or a batch
/// worker's project graph
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum ForkJson {
    FullTaskGraph,
    TaskGraph,
    ProjectGraph,
}

/// Rust's start and end for a batch task, or only the end of a task Rust stopped
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TaskTimes {
    pub task_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub start_time: Option<Option<f64>>,
    pub end_time: f64,
}

/// How a batch's worker ended
#[derive(Debug, Default)]
pub struct BatchEnd {
    /// The worker's `CompleteBatchExecution` message, as the JSON it sent
    pub message: Option<String>,
    /// Why there are none
    pub error: Option<String>,
    /// The capture, once it was opened
    pub captured_output_path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PostRunReply {
    hook_errors: Vec<HookError>,
}

#[derive(Deserialize)]
struct HookError {
    kind: String,
    error: String,
}

fn warn_on_failure(kind: &str, result: anyhow::Result<()>) {
    if let Err(e) = result {
        tracing::warn!("{kind} failed\n\n{e:#}");
    }
}

impl HostCalls<'_> {
    async fn call<T: DeserializeOwned>(
        &self,
        kind: &'static str,
        payload: Value,
    ) -> anyhow::Result<T> {
        let value = self.0.call(kind, payload).await?;
        Ok(serde_json::from_value(value)?)
    }

    async fn call_unit(&self, kind: &'static str, payload: Value) -> anyhow::Result<()> {
        self.0.call(kind, payload).await?;
        Ok(())
    }

    /// A report Rust needs no answer from: a failure warns and the run goes on
    async fn notify(&self, kind: &'static str, payload: Value) -> anyhow::Result<()> {
        warn_on_failure(kind, self.0.call(kind, payload).await.map(|_| ()));
        Ok(())
    }

    pub fn has_tui(&self) -> bool {
        self.0.has_tui()
    }

    /// One of the TUI's life cycle hooks, without JS; a failure warns
    pub async fn tell_tui(&self, update: Display<'_>) {
        if self.0.has_tui() {
            warn_on_failure("Updating the TUI", self.0.display(update).await);
        }
    }

    pub async fn init(&self) -> anyhow::Result<InitData> {
        self.call("init", Value::Null).await
    }

    /// The runner's `startCommand`, with `getThreadPoolSize`'s counts
    pub async fn start_command(&self, total: usize, discrete: usize) -> anyhow::Result<()> {
        self.call_unit(
            "startCommand",
            json!({ "total": total, "discrete": discrete }),
        )
        .await
    }

    /// `batchOutputAvailable` for each `(batch id, path)`, then `endCommand`
    pub async fn end_command(&self, batch_logs: &[(String, String)]) -> anyhow::Result<()> {
        let batch_logs: Vec<Value> = batch_logs
            .iter()
            .map(|(batch_id, path)| json!({ "batchId": batch_id, "path": path }))
            .collect();
        self.call_unit("endCommand", json!({ "batchLogs": batch_logs }))
            .await
    }

    /// The TUI's exit summary, which JS formats; `endCommand` hands its hooks
    /// the same one
    pub async fn exit_summary(&self) -> Option<PerformanceSummaryPayload> {
        let summary = self.call("exitSummary", Value::Null).await;
        summary.unwrap_or_else(|e| {
            warn_on_failure("exitSummary", Err(e));
            None
        })
    }

    /// Hashes the tasks with their task-specific envs. `rehash` clears any
    /// hash first.
    pub async fn hash_tasks(
        &self,
        task_ids: &[String],
        rehash: bool,
    ) -> anyhow::Result<HostHashes> {
        self.call(
            "hashTasks",
            json!({ "taskIds": task_ids, "rehash": rehash }),
        )
        .await
    }

    /// Hashes from Rust, for JS to set on its tasks
    pub async fn set_task_hashes(&self, hashes: &[HashedTask]) -> anyhow::Result<()> {
        self.notify("setTaskHashes", json!({ "hashes": hashes }))
            .await
    }

    /// `postRunSteps`: prints `print`'s outputs, stamps end times, then fires
    /// `endTasks` for `end`. A throw fails the run; its hooks' only warn
    pub async fn post_run_steps(&self, steps: &PostRun<'_>) -> anyhow::Result<()> {
        let reply: anyhow::Result<Option<PostRunReply>> = self
            .call("postRunSteps", serde_json::to_value(steps)?)
            .await;
        self.set_task_statuses(steps.statuses).await?;
        for HookError { kind, error } in reply?.map(|r| r.hook_errors).unwrap_or_default() {
            tracing::warn!("{kind} failed\n\n{error}");
        }
        Ok(())
    }

    /// `preRunSteps`: stamps `task.startTime` and fires `startTasks`
    pub async fn start_tasks(
        &self,
        task_ids: &[String],
        group_id: usize,
        start_time: f64,
    ) -> anyhow::Result<()> {
        self.notify(
            "startTasks",
            json!({ "taskIds": task_ids, "groupId": group_id, "startTime": start_time }),
        )
        .await
    }

    /// `endTasks` for results not yet reported
    /// `statuses` are set after `endTasks`, as TaskOrchestrator sets them
    /// `times` are those Rust knows better than JS, for JS's `Task`s
    pub async fn end_tasks(
        &self,
        results: &[TaskResult],
        statuses: &[StatusUpdate],
        times: &[TaskTimes],
        group_id: usize,
    ) -> anyhow::Result<()> {
        self.notify(
            "endTasks",
            json!({ "results": results, "times": times, "groupId": group_id }),
        )
        .await?;
        self.set_task_statuses(statuses).await
    }

    pub async fn print_task_terminal_output(
        &self,
        task_id: &str,
        status: TaskStatus,
        terminal_output: &str,
    ) -> anyhow::Result<()> {
        self.tell_tui(Display::Outputs(vec![(task_id, terminal_output)]))
            .await;
        let output =
            json!({ "taskId": task_id, "status": status, "terminalOutput": terminal_output });
        self.notify("printTaskTerminalOutput", json!({ "outputs": [output] }))
            .await
    }

    /// `printTaskTerminalOutput` for each, in order, in one round trip
    pub async fn print_task_terminal_outputs(&self, results: &[TaskResult]) -> anyhow::Result<()> {
        let shown = results.iter().map(|r| {
            let output = r.terminal_output.as_deref().unwrap_or_default();
            (r.task_id.as_str(), output)
        });
        self.tell_tui(Display::Outputs(shown.collect())).await;
        let outputs: Vec<Value> = results
            .iter()
            .map(|r| {
                json!({
                    "taskId": r.task_id,
                    "status": r.status,
                    "terminalOutput": r.terminal_output.as_deref().unwrap_or_default(),
                })
            })
            .collect();
        self.notify("printTaskTerminalOutput", json!({ "outputs": outputs }))
            .await
    }

    pub async fn set_task_status(
        &self,
        task_id: &str,
        status: TaskStatus,
        display: Option<TuiTaskStatus>,
    ) -> anyhow::Result<()> {
        self.set_task_statuses(&[StatusUpdate {
            task_id: task_id.to_string(),
            status,
            display,
        }])
        .await
    }

    pub async fn set_task_statuses(&self, statuses: &[StatusUpdate]) -> anyhow::Result<()> {
        if statuses.is_empty() {
            return Ok(());
        }
        let shown = self.0.display(Display::Statuses(statuses)).await;
        warn_on_failure("setTaskStatus", shown);
        Ok(())
    }

    /// `scheduleTask` for each, concurrently, in one round trip
    pub async fn schedule_tasks(&self, task_ids: &[String]) -> anyhow::Result<()> {
        self.call_unit("scheduleTasks", json!({ "taskIds": task_ids }))
            .await
    }

    /// The TUI's estimated timings
    pub async fn show_estimated_timings(
        &self,
        timings: &HashMap<String, f64>,
    ) -> anyhow::Result<()> {
        let shown = self.0.display(Display::EstimatedTimings(timings)).await;
        warn_on_failure("showEstimatedTimings", shown);
        Ok(())
    }

    /// JSON a fork's message carries, which JS builds on first use
    pub async fn fork_json(&self, key: ForkJson) -> anyhow::Result<String> {
        self.call("forkJson", json!({ "key": key })).await
    }

    /// Writes a planned task's or a batch worker's output to the terminal
    pub async fn write_task_output(&self, chunk: &str, stderr: bool) -> anyhow::Result<()> {
        self.0.terminal(Entry::TaskOutput { chunk, stderr });
        Ok(())
    }

    /// Keeps the cursor tracking right after a write the queue didn't make
    pub async fn note_external_write(&self, chunk: &str) -> anyhow::Result<()> {
        self.0.terminal(Entry::External { chunk });
        Ok(())
    }

    /// `process.exit(code)`: nx follows out a pty fork that ended with a code over 128
    pub async fn exit_process(&self, code: i32) -> anyhow::Result<()> {
        self.call_unit("exitProcess", json!({ "code": code })).await
    }

    /// Tells `task_io`'s pid subscribers about a spawned task
    pub async fn task_process_started(&self, task_id: &str, pid: u32) -> anyhow::Result<()> {
        let heard = self
            .0
            .task_process_started(TaskPidUpdate {
                task_id: task_id.to_string(),
                pid,
            })
            .await;
        warn_on_failure("taskProcessStarted", heard);
        Ok(())
    }

    /// Prints the invocation loop and exits the process
    pub async fn report_invocation_loop(
        &self,
        chain: &[String],
        task: &Task,
    ) -> anyhow::Result<()> {
        let (id, project, target) = (&task.id, &task.target.project, &task.target.target);
        tracing::error!(
            "Recursive task invocation detected\n\nNx detected a recursive loop of task invocations:\n\n  {} -> {id}\n\nTask \"{id}\" was already invoked by a parent Nx process in this chain.\nThis typically happens when a task's command (e.g., \"nx {target} {project}\")\ntriggers a chain of tasks that eventually re-invokes itself.\n\nTo fix this, review the command configuration for the tasks in the chain above.",
            chain.join(" -> ")
        );
        self.exit_process(1).await
    }

    /// `process.send`, for a child's message that isn't the batch protocol's,
    /// as the JSON it sent
    pub async fn send_to_parent(&self, message: &str) -> anyhow::Result<()> {
        self.notify("sendToParent", json!({ "message": message }))
            .await
    }

    // region continuous tasks and readiness

    /// The TUI's `setTaskReadiness`
    pub async fn set_task_readiness(
        &self,
        task_id: &str,
        status: TaskReadiness,
    ) -> anyhow::Result<()> {
        let shown = self.0.display(Display::Readiness { task_id, status }).await;
        warn_on_failure("setTaskReadiness", shown);
        Ok(())
    }

    // endregion
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_status_update_shows_its_display_status_or_its_run_status() {
        let update = |status, display| StatusUpdate {
            task_id: "a".into(),
            status,
            display,
        };
        assert_eq!(
            update(TaskStatus::Success, Some(TuiTaskStatus::Shared)).shown(),
            Some(TuiTaskStatus::Shared)
        );
        assert_eq!(
            update(TaskStatus::LocalCacheKeptExisting, None).shown(),
            Some(TuiTaskStatus::LocalCacheKeptExisting)
        );
        assert_eq!(
            update(TaskStatus::Stopped, None).shown(),
            Some(TuiTaskStatus::Stopped)
        );
    }
}
