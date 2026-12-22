use std::collections::HashMap;

use indexmap::IndexMap;
use nx_core::tasks::types as core;
use nx_project_graph::config::project as config;

/// A representation of the invocation of an Executor
#[napi(object)]
pub struct Task {
    /// Unique ID
    pub id: String,
    /// Details about which project, target, and configuration to run.
    pub target: TaskTarget,
    /// Overrides for the configured options of the target
    #[napi(ts_type = "Record<string, unknown>")]
    pub overrides: serde_json::Value,
    /// The outputs the task may produce
    pub outputs: Vec<String>,
    /// Root of the project the task belongs to
    pub project_root: Option<String>,
    /// Hash of the task which is used for caching.
    pub hash: Option<String>,
    /// Details about the composition of the hash
    pub hash_details: Option<TaskHashDetails>,
    /// Unix timestamp of when a Batch Task starts
    pub start_time: Option<i64>,
    /// Unix timestamp of when a Batch Task ends
    pub end_time: Option<i64>,
    /// Determines if a given task should be cacheable.
    pub cache: bool,
    /// Determines if a given task should be parallelizable.
    pub parallelism: Option<bool>,
    /// This denotes if the task runs continuously
    pub continuous: Option<bool>,
    /// The target's Ultracache settings, if declared
    pub ultracache: Option<TaskUltracacheSettings>,
}

/// How a target's tasks participate in Ultracache. Nx Cloud only: nothing in
/// the OSS runner records or applies IO, so every mode behaves as `Off` without
/// it.
#[napi(string_enum = "lowercase")]
pub enum UltracacheMode {
    /// Record IO and let the recording stand in for the target's declared
    /// inputs and outputs. The default.
    On,
    /// Record IO and report undeclared reads and writes, but hash and cache
    /// from what the target declared.
    Warn,
    /// Reserved for failing the task on an undeclared read or write. Nothing
    /// enforces that per target yet, so it behaves as `Warn` today.
    Error,
    /// Record nothing, so no report is produced and nothing is applied.
    Off,
}

/// Ultracache settings of a task's target
#[napi(object)]
pub struct TaskUltracacheSettings {
    /// How this target's tasks participate. Defaults to `on`.
    #[napi(ts_type = "'on' | 'warn' | 'error' | 'off'")]
    pub mode: Option<UltracacheMode>,
    /// Collect successful stat metadata accesses as inputs. Defaults to `false`.
    /// Missing-path probes are tracked independently of this setting.
    pub collect_stats: Option<bool>,
    /// Workspace-relative glob patterns for reads that should be excluded
    /// from ultracache reports. The first path segment cannot contain `*`,
    /// and `?`, `!`, `[`, `]` and extglobs are not supported; anchor the
    /// pattern to a directory instead of leading with `**`.
    pub ignore_reads: Option<Vec<String>>,
    /// Workspace-relative glob patterns for writes that should be excluded
    /// from ultracache reports. The first path segment cannot contain `*`,
    /// and `?`, `!`, `[`, `]` and extglobs are not supported; anchor the
    /// pattern to a directory instead of leading with `**`.
    pub ignore_writes: Option<Vec<String>>,
    /// Hash recorded reads of unstable files too: those `.gitignore` or
    /// `.nxignore` exclude, such as dependency outputs. Defaults to the
    /// recording's setting, or `true` when the recording omits it.
    pub include_unstable_files: Option<bool>,
    /// Never hash the folder state of the task's project beside its
    /// Ultracache configuration, even when Nx Cloud asks for it. For projects
    /// where files come and go without changing what the task does. Defaults
    /// to `false`.
    pub exclude_folder_state_hash: Option<bool>,
}

/// Details about the composition of a task's hash
#[napi(object)]
pub struct TaskHashDetails {
    /// Command of the task
    pub command: String,
    /// Hashes of inputs used in the hash
    pub nodes: HashMap<String, String>,
    /// Hashes of implicit dependencies which are included in the hash
    pub implicit_deps: Option<HashMap<String, String>>,
    /// Hash of the runtime environment which the task was executed
    pub runtime: Option<HashMap<String, String>>,
}

#[napi(object)]
pub struct TaskTarget {
    /// The project for which the task belongs to
    pub project: String,
    /// The target name which the task should invoke
    pub target: String,
    /// The configuration of the target which the task invokes
    pub configuration: Option<String>,
}

/// The result of a completed Task.
///
/// Task timing information (start and end timestamps) is available
/// on the Task object itself via `Task.startTime` and `Task.endTime`.
#[napi(object)]
pub struct TaskResult {
    pub task: Task,
    #[napi(
        ts_type = "'success' | 'failure' | 'skipped' | 'stopped' | 'local-cache-kept-existing' | 'local-cache' | 'remote-cache'"
    )]
    pub status: String,
    pub code: i32,
    pub terminal_output: Option<String>,
}

/// An edge from a task to one of the tasks it depends on
#[napi(object)]
pub struct TaskGraphEdge {
    /// ID of the task depended on
    pub id: String,
    /// What the dependent waits for on a continuous dependency. Defaults to `started`.
    #[napi(ts_type = "'started' | 'ready'")]
    pub wait_for: Option<String>,
    /// `false` on a continuous dependency whose inputs the dependent does not hash
    #[napi(ts_type = "false")]
    pub inputs: Option<bool>,
}

/// Graph of Tasks to be executed
#[napi(object)]
pub struct TaskGraph {
    /// IDs of Tasks which do not have any dependencies and are thus ready to execute immediately
    pub roots: Vec<String>,
    /// Map of Task IDs to Tasks
    pub tasks: IndexMap<String, Task>,
    /// Map of Task IDs to the edges to tasks which the task depends on
    pub dependencies: HashMap<String, Vec<TaskGraphEdge>>,
    pub continuous_dependencies: HashMap<String, Vec<TaskGraphEdge>>,
}

impl From<Task> for core::Task {
    fn from(task: Task) -> Self {
        Self {
            id: task.id,
            target: task.target.into(),
            overrides: task.overrides,
            outputs: task.outputs,
            project_root: task.project_root,
            hash: task.hash,
            hash_details: task.hash_details.map(Into::into),
            start_time: task.start_time,
            end_time: task.end_time,
            cache: task.cache,
            parallelism: task.parallelism,
            continuous: task.continuous,
            ultracache: task.ultracache.map(Into::into),
        }
    }
}

impl From<core::Task> for Task {
    fn from(task: core::Task) -> Self {
        Self {
            id: task.id,
            target: task.target.into(),
            overrides: task.overrides,
            outputs: task.outputs,
            project_root: task.project_root,
            hash: task.hash,
            hash_details: task.hash_details.map(Into::into),
            start_time: task.start_time,
            end_time: task.end_time,
            cache: task.cache,
            parallelism: task.parallelism,
            continuous: task.continuous,
            ultracache: task.ultracache.map(Into::into),
        }
    }
}

impl From<UltracacheMode> for config::UltracacheMode {
    fn from(mode: UltracacheMode) -> Self {
        match mode {
            UltracacheMode::On => Self::On,
            UltracacheMode::Warn => Self::Warn,
            UltracacheMode::Error => Self::Error,
            UltracacheMode::Off => Self::Off,
        }
    }
}

impl From<config::UltracacheMode> for UltracacheMode {
    fn from(mode: config::UltracacheMode) -> Self {
        match mode {
            config::UltracacheMode::On => Self::On,
            config::UltracacheMode::Warn => Self::Warn,
            config::UltracacheMode::Error => Self::Error,
            config::UltracacheMode::Off => Self::Off,
        }
    }
}

impl From<TaskUltracacheSettings> for config::TaskUltracacheSettings {
    fn from(settings: TaskUltracacheSettings) -> Self {
        Self {
            mode: settings.mode.map(Into::into),
            collect_stats: settings.collect_stats,
            ignore_reads: settings.ignore_reads,
            ignore_writes: settings.ignore_writes,
            include_unstable_files: settings.include_unstable_files,
            exclude_folder_state_hash: settings.exclude_folder_state_hash,
        }
    }
}

impl From<config::TaskUltracacheSettings> for TaskUltracacheSettings {
    fn from(settings: config::TaskUltracacheSettings) -> Self {
        Self {
            mode: settings.mode.map(Into::into),
            collect_stats: settings.collect_stats,
            ignore_reads: settings.ignore_reads,
            ignore_writes: settings.ignore_writes,
            include_unstable_files: settings.include_unstable_files,
            exclude_folder_state_hash: settings.exclude_folder_state_hash,
        }
    }
}

impl From<TaskHashDetails> for core::TaskHashDetails {
    fn from(details: TaskHashDetails) -> Self {
        Self {
            command: details.command,
            nodes: details.nodes,
            implicit_deps: details.implicit_deps,
            runtime: details.runtime,
        }
    }
}

impl From<core::TaskHashDetails> for TaskHashDetails {
    fn from(details: core::TaskHashDetails) -> Self {
        Self {
            command: details.command,
            nodes: details.nodes,
            implicit_deps: details.implicit_deps,
            runtime: details.runtime,
        }
    }
}

impl From<TaskTarget> for core::TaskTarget {
    fn from(target: TaskTarget) -> Self {
        Self {
            project: target.project,
            target: target.target,
            configuration: target.configuration,
        }
    }
}

impl From<core::TaskTarget> for TaskTarget {
    fn from(target: core::TaskTarget) -> Self {
        Self {
            project: target.project,
            target: target.target,
            configuration: target.configuration,
        }
    }
}

impl From<TaskResult> for core::TaskResult {
    fn from(result: TaskResult) -> Self {
        Self {
            task: result.task.into(),
            status: result.status,
            code: result.code,
            terminal_output: result.terminal_output,
        }
    }
}

impl From<core::TaskResult> for TaskResult {
    fn from(result: core::TaskResult) -> Self {
        Self {
            task: result.task.into(),
            status: result.status,
            code: result.code,
            terminal_output: result.terminal_output,
        }
    }
}

impl From<TaskGraphEdge> for core::TaskGraphEdge {
    fn from(edge: TaskGraphEdge) -> Self {
        Self {
            id: edge.id,
            wait_for: edge.wait_for,
            inputs: edge.inputs,
        }
    }
}

impl From<core::TaskGraphEdge> for TaskGraphEdge {
    fn from(edge: core::TaskGraphEdge) -> Self {
        Self {
            id: edge.id,
            wait_for: edge.wait_for,
            inputs: edge.inputs,
        }
    }
}

fn edges<A, B: From<A>>(edges: HashMap<String, Vec<A>>) -> HashMap<String, Vec<B>> {
    edges
        .into_iter()
        .map(|(id, edges)| (id, edges.into_iter().map(Into::into).collect()))
        .collect()
}

impl From<TaskGraph> for core::TaskGraph {
    fn from(graph: TaskGraph) -> Self {
        Self {
            roots: graph.roots,
            tasks: graph
                .tasks
                .into_iter()
                .map(|(id, task)| (id, task.into()))
                .collect(),
            dependencies: edges(graph.dependencies),
            continuous_dependencies: edges(graph.continuous_dependencies),
        }
    }
}

impl From<core::TaskGraph> for TaskGraph {
    fn from(graph: core::TaskGraph) -> Self {
        Self {
            roots: graph.roots,
            tasks: graph
                .tasks
                .into_iter()
                .map(|(id, task)| (id, task.into()))
                .collect(),
            dependencies: edges(graph.dependencies),
            continuous_dependencies: edges(graph.continuous_dependencies),
        }
    }
}
