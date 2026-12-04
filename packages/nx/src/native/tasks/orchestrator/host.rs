//! The JS side of the orchestrator. The run loop decides; the host does the
//! work only JS can: hashing, the JS remote caches, life cycles, executors and output.

use std::collections::HashMap;

use futures::future::LocalBoxFuture;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use super::core::{LaunchCheck, SharedCheck, TaskPlan};
use crate::native::workspace::outputs_tracking::OutputFile;

/// A task's hash after `processTask`, or why processing it failed
#[derive(Deserialize, Debug, Clone, Default)]
pub struct ProcessedTask {
    pub hash: Option<String>,
    pub error: Option<String>,
}

/// What `runTask` did once the task started: `error` if it could not launch
#[derive(Deserialize, Debug)]
pub struct RunTaskStart {
    pub plan: Option<TaskPlan>,
    pub error: Option<String>,
}
use crate::native::tasks::running_tasks_service::TaskReadiness;

/// What `startContinuous` did: a plan for this thread to run, or none when
/// the host started the process itself
#[derive(Deserialize, Debug, Default)]
pub struct ContinuousStart {
    pub plan: Option<TaskPlan>,
}

pub trait Host {
    /// One host operation, named by `kind`, with a JSON payload and result
    fn call(&self, kind: &'static str, payload: Value)
    -> LocalBoxFuture<'_, anyhow::Result<Value>>;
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

/// The TUI's own statuses, as `NativeTaskStatus` numbers them
#[derive(Serialize, Deserialize, Debug, Clone, Copy, PartialEq, Eq)]
pub enum DisplayStatus {
    Stopped,
    Skipped,
    Shared,
}

/// The TUI's status for a task: `display` when given, else its run status
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct StatusUpdate {
    pub task_id: String,
    pub status: TaskStatus,
    pub display: Option<DisplayStatus>,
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

#[derive(Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct RemoteCacheHit {
    pub task_id: String,
    pub code: i32,
    pub terminal_output: String,
}

/// Task envs as one base and each task's changes to it, since most tasks share one.
/// No `Debug`: the values may be secrets.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskEnvs {
    pub base: HashMap<String, String>,
    pub overlays: HashMap<String, EnvOverlay>,
    /// Whether the TaskIOService wants each task's hash inputs
    pub collect_inputs: bool,
}

#[derive(Deserialize, Default)]
#[serde(default)]
pub struct EnvOverlay {
    pub set: HashMap<String, String>,
    pub unset: Vec<String>,
}

impl TaskEnvs {
    pub fn per_task(self) -> HashMap<String, HashMap<String, String>> {
        let TaskEnvs { base, overlays, .. } = self;
        overlays
            .into_iter()
            .map(|(id, overlay)| {
                let mut env = base.clone();
                for key in overlay.unset {
                    env.remove(&key);
                }
                env.extend(overlay.set);
                (id, env)
            })
            .collect()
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
    pub inputs: Option<Value>,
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
    pub statuses: &'a [StatusUpdate],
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
    pub project_dependencies: HashMap<String, f64>,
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

/// A `Batch`, by task id; JS fills in the task objects
#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct BatchGraphPayload {
    pub id: String,
    pub executor_name: String,
    pub task_ids: Vec<String>,
    pub dependencies: HashMap<String, Vec<EdgePayload>>,
    pub continuous_dependencies: HashMap<String, Vec<EdgePayload>>,
    pub roots: Vec<String>,
}

/// `startBatch`: a worker to fork, or the batch's results when JS ran it
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchStart {
    pub results: Option<Vec<TaskResult>>,
    pub fork: Option<BatchFork>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchFork {
    /// `[execPath, ...execArgv, worker]`
    pub argv: Vec<String>,
    pub cwd: String,
    pub env: HashMap<String, String>,
    /// The `RunTasks` message, as JSON
    pub message: String,
    /// Where the worker's output goes in place of the terminal
    pub capture_path: Option<String>,
}

/// How a batch's worker ended
#[derive(Serialize, Debug, Default)]
#[serde(rename_all = "camelCase")]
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

    /// Each task's env, for hashing in Rust
    pub async fn task_envs(&self, task_ids: &[String]) -> anyhow::Result<TaskEnvs> {
        self.call("taskEnvs", json!({ "taskIds": task_ids })).await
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
            .await
    }

    /// `preRunSteps`: stamps `task.startTime` and fires `startTasks`
    pub async fn start_tasks(&self, task_ids: &[String], group_id: usize) -> anyhow::Result<()> {
        self.call_unit(
            "startTasks",
            json!({ "taskIds": task_ids, "groupId": group_id }),
        )
        .await
    }

    /// `endTasks` for results not yet reported
    /// `statuses` are set after `endTasks`, as TaskOrchestrator sets them
    pub async fn end_tasks(
        &self,
        results: &[TaskResult],
        statuses: &[StatusUpdate],
        group_id: usize,
    ) -> anyhow::Result<()> {
        self.call_unit(
            "endTasks",
            json!({ "results": results, "statuses": statuses, "groupId": group_id }),
        )
        .await
    }

    pub async fn print_task_terminal_output(
        &self,
        task_id: &str,
        status: TaskStatus,
        terminal_output: &str,
    ) -> anyhow::Result<()> {
        self.call_unit(
            "printTaskTerminalOutput",
            json!({ "taskId": task_id, "status": status, "terminalOutput": terminal_output }),
        )
        .await
    }

    pub async fn set_task_status(
        &self,
        task_id: &str,
        status: TaskStatus,
        display: Option<DisplayStatus>,
    ) -> anyhow::Result<()> {
        self.set_task_statuses(&[StatusUpdate {
            task_id: task_id.to_string(),
            status,
            display,
        }])
        .await
    }

    pub async fn set_task_statuses(&self, statuses: &[StatusUpdate]) -> anyhow::Result<()> {
        self.call_unit("setTaskStatuses", json!({ "statuses": statuses }))
            .await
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
        start: Option<(usize, &[String])>,
        check: &[String],
    ) -> anyhow::Result<Option<Vec<bool>>> {
        let start =
            start.map(|(group_id, schedule)| json!({ "groupId": group_id, "schedule": schedule }));
        self.call(
            "startCacheHits",
            json!({ "taskIds": task_ids, "start": start, "check": check }),
        )
        .await
    }

    /// Prints a planned task's output unless it was streamed
    pub async fn print_planned_output(&self, result: &TaskResult) -> anyhow::Result<()> {
        self.call_unit("printPlannedOutput", json!({ "result": result }))
            .await
    }

    /// Prints each cache hit's terminal output
    pub async fn print_cache_hits(&self, results: &[TaskResult]) -> anyhow::Result<()> {
        self.call_unit("printCacheHits", json!({ "results": results }))
            .await
    }

    /// Logs that dispatch holds a task for `producer_id` to be ready
    pub async fn on_readiness_hold(&self, producer_ids: &[String]) -> anyhow::Result<()> {
        self.call_unit("onReadinessHold", json!({ "producerIds": producer_ids }))
            .await
    }

    pub async fn set_estimated_task_timings(
        &self,
        timings: &HashMap<String, f64>,
    ) -> anyhow::Result<()> {
        self.call_unit("setEstimatedTaskTimings", json!({ "timings": timings }))
            .await
    }

    /// `removeOldCacheRecords` and `sweepBatchOutputs`, after a run that was not stopped
    pub async fn finish_run(&self) -> anyhow::Result<()> {
        self.call_unit("finishRun", Value::Null).await
    }

    pub async fn performance_mark(&self, name: &str) -> anyhow::Result<()> {
        self.call_unit("performanceMark", json!({ "name": name }))
            .await
    }

    /// `preRunSteps` for one task, then starts its process or returns the
    /// commands for this thread to spawn. Rejects only if `preRunSteps` does.
    /// `is_last_task`: nothing else will run alongside it. `invocation_loop`:
    /// reported, which exits.
    pub async fn run_task(
        &self,
        task_id: &str,
        group_id: usize,
        extra_env: &HashMap<String, String>,
        is_last_task: bool,
        invocation_loop: Option<&[String]>,
    ) -> anyhow::Result<RunTaskStart> {
        self.call(
            "runTask",
            json!({
                "taskId": task_id,
                "groupId": group_id,
                "extraEnv": extra_env,
                "isLastTask": is_last_task,
                "invocationLoop": invocation_loop,
            }),
        )
        .await
    }

    /// Plans each task as `runTask` would with no extra env, before it runs.
    /// `None` for a task `runTask` must start.
    pub async fn plan_tasks(
        &self,
        task_ids: &[String],
    ) -> anyhow::Result<HashMap<String, Option<TaskPlan>>> {
        self.call("planTasks", json!({ "taskIds": task_ids })).await
    }

    /// Writes a planned task's or a batch worker's output to the terminal
    pub async fn write_task_output(&self, chunk: &str, stderr: bool) -> anyhow::Result<()> {
        self.call_unit(
            "writeTaskOutput",
            json!({ "chunk": chunk, "stderr": stderr }),
        )
        .await
    }

    /// Keeps `output`'s cursor tracking right after a write it didn't make
    pub async fn note_external_write(&self, chunk: &str) -> anyhow::Result<()> {
        self.call_unit("noteExternalWrite", json!({ "chunk": chunk }))
            .await
    }

    /// `process.exit(code)`: nx follows out a pty fork that ended with a code over 128
    pub async fn exit_process(&self, code: i32) -> anyhow::Result<()> {
        self.call_unit("exitProcess", json!({ "code": code })).await
    }

    /// Tells `TaskIOService`'s pid subscribers about a spawned task
    pub async fn task_process_started(&self, task_id: &str, pid: u32) -> anyhow::Result<()> {
        self.call_unit(
            "taskProcessStarted",
            json!({ "taskId": task_id, "pid": pid }),
        )
        .await
    }

    /// The result of a task started with [`Self::run_task`]
    pub async fn task_outcome(&self, task_id: &str) -> anyhow::Result<RunOutcome> {
        self.call("taskOutcome", json!({ "taskId": task_id })).await
    }

    pub async fn kill_task(&self, task_id: &str) -> anyhow::Result<()> {
        self.call_unit("killTask", json!({ "taskId": task_id }))
            .await
    }

    /// Prints the invocation loop and exits the process
    pub async fn report_invocation_loop(
        &self,
        chain: &[String],
        task_id: &str,
    ) -> anyhow::Result<()> {
        self.call_unit(
            "reportInvocationLoop",
            json!({ "chain": chain, "taskId": task_id }),
        )
        .await
    }

    /// A worker's failure written as the task's output, as
    /// `handleDiscreteWorkerFailure` reports it
    pub async fn forget_persisted_output(&self, task_id: &str) -> anyhow::Result<()> {
        self.call_unit("forgetPersistedOutput", json!({ "taskId": task_id }))
            .await
    }

    pub async fn register_running_batch(
        &self,
        batch_id: &str,
        executor_name: &str,
        task_ids: &[String],
    ) -> anyhow::Result<()> {
        self.call_unit(
            "registerRunningBatch",
            json!({ "batchId": batch_id, "executorName": executor_name, "taskIds": task_ids }),
        )
        .await
    }

    /// Logs the batch's start and readies its worker, or runs it in JS
    pub async fn start_batch(&self, batch: &BatchGraphPayload) -> anyhow::Result<BatchStart> {
        self.call("startBatch", json!({ "batch": batch })).await
    }

    /// A `CompleteTask` message, as the JSON the worker sent: the life cycle
    /// hears of the task
    pub async fn batch_task_result(&self, message: &str) -> anyhow::Result<()> {
        self.call_unit("batchTaskResult", json!({ "message": message }))
            .await
    }

    /// Renders the batch's results and its captured output
    pub async fn finish_batch(
        &self,
        batch: &BatchGraphPayload,
        end: &BatchEnd,
    ) -> anyhow::Result<Vec<TaskResult>> {
        self.call("finishBatch", json!({ "batch": batch, "end": end }))
            .await
    }

    pub async fn batch_capture_failed(
        &self,
        executor_name: &str,
        reason: &str,
    ) -> anyhow::Result<()> {
        self.call_unit(
            "batchCaptureFailed",
            json!({ "executorName": executor_name, "reason": reason }),
        )
        .await
    }

    /// `process.send`, for a child's message that isn't the batch protocol's,
    /// as the JSON it sent
    pub async fn send_to_parent(&self, message: &str) -> anyhow::Result<()> {
        self.call_unit("sendToParent", json!({ "message": message }))
            .await
    }

    pub async fn set_batch_status(&self, batch_id: &str, success: bool) -> anyhow::Result<()> {
        self.call_unit(
            "setBatchStatus",
            json!({ "batchId": batch_id, "success": success }),
        )
        .await
    }

    /// Kills the processes JS tracks itself: forked workers, batch workers
    /// and run-commands children other than `except` (killed as tasks)
    pub async fn cleanup_processes(&self, except: &[String]) -> anyhow::Result<()> {
        self.call_unit("cleanupProcesses", json!({ "exceptTaskIds": except }))
            .await
    }

    // region running tasks rows, through the process-wide service

    pub async fn service_get_running_tasks(
        &self,
        task_ids: &[String],
    ) -> anyhow::Result<Vec<String>> {
        self.call("serviceGetRunningTasks", json!({ "taskIds": task_ids }))
            .await
    }

    pub async fn service_add_running_task(&self, task_id: &str) -> anyhow::Result<()> {
        self.call_unit("serviceAddRunningTask", json!({ "taskId": task_id }))
            .await
    }

    pub async fn service_remove_running_task(&self, task_id: &str) -> anyhow::Result<()> {
        self.call_unit("serviceRemoveRunningTask", json!({ "taskId": task_id }))
            .await
    }

    pub async fn service_get_task_readiness(
        &self,
        task_id: &str,
    ) -> anyhow::Result<Option<TaskReadiness>> {
        let status: Option<u8> = self
            .call("serviceGetTaskReadiness", json!({ "taskId": task_id }))
            .await?;
        status.map(readiness_from_js).transpose()
    }

    /// Never fails: only other processes read the row
    pub async fn service_publish_readiness(
        &self,
        task_id: &str,
        status: TaskReadiness,
        url: Option<&str>,
    ) -> anyhow::Result<()> {
        self.call_unit(
            "servicePublishReadiness",
            json!({ "taskId": task_id, "status": status as u8, "url": url }),
        )
        .await
    }

    /// The url a producer another process runs reported with its readiness
    pub async fn read_ready_url(&self, task_id: &str) -> anyhow::Result<Option<String>> {
        self.call("readReadyUrl", json!({ "taskId": task_id }))
            .await
    }

    // endregion

    // region continuous tasks and readiness

    /// The life cycle's `setTaskReadiness`
    pub async fn set_task_readiness(
        &self,
        task_id: &str,
        status: TaskReadiness,
    ) -> anyhow::Result<()> {
        self.call_unit(
            "setTaskReadiness",
            json!({ "taskId": task_id, "status": status as u8 }),
        )
        .await
    }

    /// Works out the launch env and checks `readyWhen` as far as it can
    /// before the wait for producers
    pub async fn prepare_continuous_task(&self, task_id: &str) -> anyhow::Result<()> {
        self.call_unit("prepareContinuousTask", json!({ "taskId": task_id }))
            .await
    }

    /// Adds the producers' url and resolves the task's own readiness check
    pub async fn resolve_continuous_launch(
        &self,
        task_id: &str,
        ready_url_env: &HashMap<String, String>,
    ) -> anyhow::Result<LaunchCheck> {
        self.call(
            "resolveContinuousLaunch",
            json!({ "taskId": task_id, "readyUrlEnv": ready_url_env }),
        )
        .await
    }

    /// Starts a prepared continuous task's readiness probe, if it has one, and
    /// its process; with `may_plan` it returns the plan for this thread to run
    /// instead. The probe's verdict, and the exit of a process JS started, are
    /// reported back
    pub async fn start_continuous(
        &self,
        task_id: &str,
        is_last_task: bool,
        may_plan: bool,
    ) -> anyhow::Result<ContinuousStart> {
        self.call(
            "startContinuous",
            json!({ "taskId": task_id, "isLastTask": is_last_task, "mayPlan": may_plan }),
        )
        .await
    }

    /// What `launchTask` does when a continuous task it started exits: prints
    /// output that was not streamed and leaves it at the terminal output path
    pub async fn continuous_task_output(
        &self,
        task_id: &str,
        code: i32,
        terminal_output: &str,
    ) -> anyhow::Result<()> {
        self.call_unit(
            "continuousTaskOutput",
            json!({ "taskId": task_id, "code": code, "terminalOutput": terminal_output }),
        )
        .await
    }

    /// Follows a task another process runs; its exit is reported back
    pub async fn start_shared_task(&self, task_id: &str) -> anyhow::Result<()> {
        self.call_unit("startSharedTask", json!({ "taskId": task_id }))
            .await
    }

    pub async fn shared_readiness_check(&self, task_id: &str) -> anyhow::Result<SharedCheck> {
        self.call("sharedReadinessCheck", json!({ "taskId": task_id }))
            .await
    }

    pub async fn warn_unchecked_readiness(
        &self,
        task_id: &str,
        reason: &str,
    ) -> anyhow::Result<()> {
        self.call_unit(
            "warnUncheckedReadiness",
            json!({ "taskId": task_id, "reason": reason }),
        )
        .await
    }

    pub async fn abort_readiness_probe(&self, task_id: &str) -> anyhow::Result<()> {
        self.call_unit("abortReadinessProbe", json!({ "taskId": task_id }))
            .await
    }

    /// Aborts every probe and the ready-signal server; resolves once the
    /// probes have settled
    pub async fn stop_readiness_probes(&self) -> anyhow::Result<()> {
        self.call_unit("stopReadinessProbes", Value::Null).await
    }

    /// Prints why a producer failed its check and keeps it for its log
    pub async fn report_readiness_failure(
        &self,
        task_id: &str,
        message: &str,
    ) -> anyhow::Result<()> {
        self.call_unit(
            "reportReadinessFailure",
            json!({ "taskId": task_id, "message": message }),
        )
        .await
    }

    pub async fn set_end_time(&self, task_id: &str) -> anyhow::Result<()> {
        self.call_unit("setEndTime", json!({ "taskId": task_id }))
            .await
    }

    // endregion

    /// `output.warn`
    pub async fn warn(&self, title: &str, body_lines: &[String]) -> anyhow::Result<()> {
        self.call_unit("warn", json!({ "title": title, "bodyLines": body_lines }))
            .await
    }

    pub async fn log(&self, message: &str) -> anyhow::Result<()> {
        self.call_unit("log", json!({ "message": message, "error": false }))
            .await
    }

    pub async fn log_error(&self, message: &str) -> anyhow::Result<()> {
        self.call_unit("log", json!({ "message": message, "error": true }))
            .await
    }
}

/// `TaskReadiness` as napi numbers it
fn readiness_from_js(status: u8) -> anyhow::Result<TaskReadiness> {
    match status {
        0 => Ok(TaskReadiness::Pending),
        1 => Ok(TaskReadiness::Ready),
        2 => Ok(TaskReadiness::Failed),
        other => anyhow::bail!("Unknown task readiness {}", other),
    }
}
