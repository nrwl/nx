//! The JS side of the orchestrator. The run loop decides; the host does the
//! work only JS can: hashing, the JS remote caches, life cycles, executors and output.

use std::collections::HashMap;

use futures::future::LocalBoxFuture;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::terminal::{Entry, LogLevel};
use crate::native::tasks::task_io::{TaskInputInfo, TaskPidUpdate};
use crate::native::tasks::types::Task;
pub use crate::native::tui::components::tasks_list::TaskStatus as TuiTaskStatus;
use crate::native::workspace::outputs_tracking::OutputFile;

/// A task's hash after `processTask`, or why processing it failed
#[derive(Deserialize, Debug, Clone, Default)]
pub struct ProcessedTask {
    pub hash: Option<String>,
    pub error: Option<String>,
}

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

    /// Tells the TUI and the TUI summary, which are Rust's, without JS
    fn display(&self, update: Display<'_>) -> LocalBoxFuture<'_, anyhow::Result<()>>;
}

/// What the TUI and its summary show, set by the orchestrator
pub enum Display<'a> {
    Statuses(&'a [StatusUpdate]),
    Readiness {
        task_id: &'a str,
        status: TaskReadiness,
    },
    EstimatedTimings(&'a HashMap<String, f64>),
}

impl StatusUpdate {
    /// The TUI's status, as JS's `parseTaskStatus` reads the run status
    pub fn shown(&self) -> Option<TuiTaskStatus> {
        self.display.or_else(|| self.status.as_str().parse().ok())
    }
}

#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[serde(rename_all = "kebab-case")]
pub enum TaskStatus {
    Success,
    Failure,
    Skipped,
    Stopped,
    LocalCache,
    LocalCacheKeptExisting,
    RemoteCache,
}

impl TaskStatus {
    /// As JS names it
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Success => "success",
            Self::Failure => "failure",
            Self::Skipped => "skipped",
            Self::Stopped => "stopped",
            Self::LocalCache => "local-cache",
            Self::LocalCacheKeptExisting => "local-cache-kept-existing",
            Self::RemoteCache => "remote-cache",
        }
    }

    pub fn is_cache_hit(self) -> bool {
        matches!(
            self,
            Self::LocalCache | Self::LocalCacheKeptExisting | Self::RemoteCache
        )
    }

    /// The exit code `completeTasks` reports for a status
    pub fn code(self) -> i32 {
        if self == Self::Success || self.is_cache_hit() {
            0
        } else {
            1
        }
    }

    pub fn is_failure_like(self) -> bool {
        matches!(self, Self::Failure | Self::Skipped | Self::Stopped)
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

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCacheHit {
    pub task_id: String,
    pub code: i32,
    pub terminal_output: String,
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

/// A result written to the local cache, for JS to finish: the outputs notice,
/// the linked-outputs warning and, with `upload`, the remote upload
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct CachedTask {
    pub task_id: String,
    pub code: i32,
    pub expanded_outputs: Vec<String>,
    pub outputs_below_a_link: Vec<String>,
    /// False when the HTTP upload is Rust's job
    pub upload: bool,
}

/// Outputs for the daemon to record, with the files the cache wrote for them
#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct RecordedOutputs {
    pub task_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<OutputFile>>,
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct PostRun<'a> {
    pub results: &'a [TaskResult],
    /// A planned task whose output is printed first
    pub exited: Option<&'a str>,
    /// The results are cache hits, whose output is printed first
    pub replayed: bool,
    /// Milliseconds since the epoch, as `Date.now()`
    pub ended_at: f64,
    pub cached: &'a [CachedTask],
    pub record: &'a [RecordedOutputs],
    pub end: &'a [TaskResult],
    /// Shown once JS has ended the tasks, as `endTasks` showed them
    #[serde(skip)]
    pub statuses: &'a [StatusUpdate],
    /// Rust's times for `end`'s batch tasks, and the end of each task Rust stopped
    pub times: &'a [TaskTimes],
    pub group_id: usize,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RunOutcome {
    pub code: i32,
    pub terminal_output: String,
}

#[derive(Deserialize, Debug, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct InitData {
    pub remote_cache: Option<RemoteCacheKind>,
    pub daemon: bool,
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

/// What `forkJson` builds: the pruned full task graph, or a batch worker's project graph
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[serde(rename_all = "camelCase")]
pub enum ForkJson {
    FullTaskGraph,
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

    pub async fn init(&self) -> anyhow::Result<InitData> {
        self.call("init", Value::Null).await
    }

    /// `processTask`: hashes the task if it has no hash yet and fires
    /// `scheduleTask`. Resolves to its hash.
    /// `processTask` for each, concurrently, keyed by task id
    pub async fn process_tasks(
        &self,
        task_ids: &[String],
    ) -> anyhow::Result<HashMap<String, ProcessedTask>> {
        self.call("processTasks", json!({ "taskIds": task_ids }))
            .await
    }

    /// Hashes the tasks with their task-specific envs. `rehash` clears any
    /// hash first. Resolves to each task's hash.
    pub async fn hash_tasks(
        &self,
        task_ids: &[String],
        rehash: bool,
    ) -> anyhow::Result<HashMap<String, String>> {
        self.call(
            "hashTasks",
            json!({ "taskIds": task_ids, "rehash": rehash }),
        )
        .await
    }

    /// Hashes from Rust, for JS to set on its tasks
    pub async fn set_task_hashes(&self, hashes: &[HashedTask]) -> anyhow::Result<()> {
        self.call_unit("setTaskHashes", json!({ "hashes": hashes }))
            .await
    }

    /// The remote cache's entries, for tasks the local cache missed
    pub async fn remote_cache_get_batch(
        &self,
        task_ids: &[String],
    ) -> anyhow::Result<Vec<RemoteCacheHit>> {
        self.call("remoteCacheGetBatch", json!({ "taskIds": task_ids }))
            .await
    }

    /// `postRunSteps`: prints replayed or `exited` output, stamps end times,
    /// persists terminal outputs, finishes `cached`, hands the daemon
    /// `record`, then fires `endTasks` for `end`
    pub async fn post_run_steps(&self, steps: &PostRun<'_>) -> anyhow::Result<()> {
        self.call_unit("postRunSteps", serde_json::to_value(steps)?)
            .await?;
        self.set_task_statuses(steps.statuses).await
    }

    /// `preRunSteps`: stamps `task.startTime` and fires `startTasks`
    pub async fn start_tasks(
        &self,
        task_ids: &[String],
        group_id: usize,
        start_time: f64,
    ) -> anyhow::Result<()> {
        self.call_unit(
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
        self.call_unit(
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
        let output =
            json!({ "taskId": task_id, "status": status, "terminalOutput": terminal_output });
        self.call_unit("printTaskTerminalOutput", json!({ "outputs": [output] }))
            .await
    }

    /// `printTaskTerminalOutput` for each, in order, in one round trip
    pub async fn print_task_terminal_outputs(&self, results: &[TaskResult]) -> anyhow::Result<()> {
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
        self.call_unit("printTaskTerminalOutput", json!({ "outputs": outputs }))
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
        self.0.display(Display::Statuses(statuses)).await
    }

    /// `scheduleTask` for each, concurrently, in one round trip
    pub async fn schedule_tasks(&self, task_ids: &[String]) -> anyhow::Result<()> {
        self.call_unit("scheduleTasks", json!({ "taskIds": task_ids }))
            .await
    }

    /// With `start`, fires `scheduleTask` for its schedule and `startTasks` for
    /// every hit; then asks the daemon whether the outputs of `check` are on disk
    pub async fn start_cache_hits(
        &self,
        task_ids: &[String],
        start: Option<(usize, &[String], f64)>,
        check: &[String],
    ) -> anyhow::Result<Option<Vec<bool>>> {
        let start = start.map(|(group_id, schedule, start_time)| {
            json!({ "groupId": group_id, "schedule": schedule, "startTime": start_time })
        });
        self.call(
            "startCacheHits",
            json!({ "taskIds": task_ids, "start": start, "check": check }),
        )
        .await
    }

    /// The TUI's estimated timings
    pub async fn set_estimated_task_timings(
        &self,
        timings: &HashMap<String, f64>,
    ) -> anyhow::Result<()> {
        self.0.display(Display::EstimatedTimings(timings)).await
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
        self.0
            .task_process_started(TaskPidUpdate {
                task_id: task_id.to_string(),
                pid,
            })
            .await
    }

    /// Prints the invocation loop and exits the process
    pub async fn report_invocation_loop(
        &self,
        chain: &[String],
        task: &Task,
    ) -> anyhow::Result<()> {
        self.0.terminal(Entry::InvocationLoop {
            chain,
            task_id: &task.id,
            project: &task.target.project,
            target: &task.target.target,
        });
        self.exit_process(1).await
    }

    /// `process.send`, for a child's message that isn't the batch protocol's,
    /// as the JSON it sent
    pub async fn send_to_parent(&self, message: &str) -> anyhow::Result<()> {
        self.call_unit("sendToParent", json!({ "message": message }))
            .await
    }

    // region continuous tasks and readiness

    /// The TUI's `setTaskReadiness`
    pub async fn set_task_readiness(
        &self,
        task_id: &str,
        status: TaskReadiness,
    ) -> anyhow::Result<()> {
        self.0.display(Display::Readiness { task_id, status }).await
    }

    /// A chunk for the `onOutput` callbacks of a JS handle to a task
    pub async fn continuous_output(
        &self,
        task_id: &str,
        output: &str,
        is_command_header: bool,
    ) -> anyhow::Result<()> {
        self.call_unit(
            "continuousOutput",
            json!({ "taskId": task_id, "output": output, "isCommandHeader": is_command_header }),
        )
        .await
    }

    /// A JS handle's exit, after its output
    pub async fn continuous_exit(
        &self,
        task_id: &str,
        code: i32,
        terminal_output: &str,
    ) -> anyhow::Result<()> {
        self.call_unit(
            "continuousOutput",
            json!({
                "taskId": task_id,
                "exit": { "code": code, "terminalOutput": terminal_output },
            }),
        )
        .await
    }

    // endregion

    /// `output.warn`
    pub async fn warn(&self, title: &str, body_lines: &[String]) -> anyhow::Result<()> {
        self.0.terminal(Entry::Warn { title, body_lines });
        Ok(())
    }

    pub async fn log(&self, message: &str) -> anyhow::Result<()> {
        self.0.terminal(Entry::Log {
            message,
            level: LogLevel::Info,
        });
        Ok(())
    }

    /// `logger.warn`
    pub async fn log_warning(&self, message: &str) -> anyhow::Result<()> {
        self.0.terminal(Entry::Log {
            message,
            level: LogLevel::Warning,
        });
        Ok(())
    }

    pub async fn log_error(&self, message: &str) -> anyhow::Result<()> {
        self.0.terminal(Entry::Log {
            message,
            level: LogLevel::Error,
        });
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::RecordedOutputs;

    // The daemon's napi `TaskOutputs` rejects `files: null`
    #[test]
    fn recorded_outputs_omit_missing_files() {
        let json = serde_json::to_value(RecordedOutputs {
            task_id: "a:build".into(),
            files: None,
        })
        .unwrap();
        assert_eq!(json, serde_json::json!({ "taskId": "a:build" }));
    }
}
