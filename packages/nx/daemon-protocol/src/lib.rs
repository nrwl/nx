//! The Nx daemon protocol: every message a client and the daemon exchange.
//! The nx crate's client uses these types, and its build script renders them
//! as the TS types in `packages/nx/src/daemon/generated/` (see `typescript`).
//!
//! Fields that carry a TS domain object (a project graph, a task graph, a
//! plugin context) stay JSON here and are named by their TS type.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use ts_rs::TS;

pub mod typescript;

/// Every message a client sends the daemon, discriminated by `type`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, strum::VariantNames)]
#[serde(
    tag = "type",
    rename_all = "SCREAMING_SNAKE_CASE",
    rename_all_fields = "camelCase"
)]
#[strum(serialize_all = "SCREAMING_SNAKE_CASE")]
pub enum DaemonRequest {
    Ping,
    RequestProjectGraph,
    RequestShutdown,
    ForceShutdown,
    HashTasks(HashTasksPayload),
    HashTasksUpfront(HashTasksPayload),
    ProcessInBackground {
        require_path: String,
        #[ts(type = "any")]
        data: Value,
    },
    RecordOutputsHashBatch {
        #[ts(type = "TaskOutputs[]")]
        data: Value,
    },
    OutputsHashesMatchBatch {
        #[ts(type = "TaskOutputs[]")]
        data: Value,
    },
    Glob {
        globs: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        exclude: Option<Vec<String>>,
    },
    MultiGlob {
        globs: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        exclude: Option<Vec<String>>,
    },
    GlobPluginFiles {
        #[ts(type = "PluginGlobs[]")]
        plugins: Value,
    },
    GetContextFileData,
    GetNxWorkspaceFiles {
        project_root_map: HashMap<String, String>,
    },
    GetFilesInDirectory {
        dir: String,
    },
    HashGlob {
        globs: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        exclude: Option<Vec<String>>,
    },
    HashMultiGlob {
        glob_groups: Vec<Vec<String>>,
    },
    GetFlakyTasks {
        hashes: Vec<String>,
    },
    GetEstimatedTaskTimings {
        #[ts(type = "TaskTarget[]")]
        targets: Value,
    },
    RecordTaskRuns {
        #[ts(type = "TaskRun[]")]
        task_runs: Value,
    },
    GetSyncGeneratorChanges {
        generators: Vec<String>,
    },
    #[serde(rename = "CLEAR_CACHED_SYNC_GENERATOR_CHANGES")]
    #[strum(serialize = "CLEAR_CACHED_SYNC_GENERATOR_CHANGES")]
    FlushSyncGeneratorChangesToDisk {
        generators: Vec<String>,
    },
    GetRegisteredSyncGenerators,
    GetPluginCapabilities,
    SelectAffectedTasks {
        #[ts(type = "AffectedTasksRequest")]
        request: Value,
    },
    UpdateWorkspaceContext {
        created_files: Vec<String>,
        updated_files: Vec<String>,
        deleted_files: Vec<String>,
    },
    PreTasksExecution {
        #[ts(type = "PreTasksExecutionContext")]
        context: Value,
    },
    PostTasksExecution {
        #[ts(type = "MaybeStubbedPostTasksExecutionContext")]
        context: Value,
    },
    ShouldRunPostTasksExecution,
    GetNxConsoleStatus,
    SetNxConsolePreferenceAndInstall {
        preference: bool,
    },
    GetConfigureAiAgentsStatus,
    ResetConfigureAiAgentsStatus,
    RegisterFileWatcher {
        config: FileWatcherConfig,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        registration_id: Option<String>,
    },
    RegisterProjectGraphListener,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct HashTasksPayload {
    #[ts(type = "any")]
    pub runner_options: Value,
    pub task_envs: SharedTaskEnvs,
    #[ts(type = "Task[]")]
    pub tasks: Value,
    #[ts(type = "TaskGraph")]
    pub task_graph: Value,
    pub cwd: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub collect_inputs: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ultracache_configurations_version: Option<UltracacheConfigurationVersion>,
}

/// The env of every task, with each distinct env held once.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SharedTaskEnvs {
    pub envs: Vec<HashMap<String, String>>,
    pub env_index_by_task: HashMap<String, u32>,
}

/// One stored version of a commit's Ultracache configurations, sent in place
/// of the handle that cannot cross the socket.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct UltracacheConfigurationVersion {
    pub commit: String,
    pub fetched_at: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileWatcherConfig {
    pub watch_projects: WatchProjects,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub include_global_workspace_files: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub include_dependencies: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub allow_partial_graph: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub include_files: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub exclude_files: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum WatchProjects {
    All(AllProjects),
    Named(Vec<String>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
pub enum AllProjects {
    #[serde(rename = "all")]
    All,
}

/// Messages the daemon pushes that do not answer a request, discriminated by
/// `type`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, strum::VariantNames)]
#[serde(
    tag = "type",
    rename_all = "SCREAMING_SNAKE_CASE",
    rename_all_fields = "camelCase"
)]
#[strum(serialize_all = "SCREAMING_SNAKE_CASE")]
pub enum DaemonPush {
    #[serde(rename = "UPDATE_PROGRESS_MESSAGE")]
    #[strum(serialize = "UPDATE_PROGRESS_MESSAGE")]
    UpdateProgress {
        message: String,
    },
    EmitLog {
        level: EmitLogLevel,
        message: String,
    },
    FileWatcherRegistered {
        registration_id: String,
    },
    FileWatcherRegistrationFailed {
        registration_id: String,
        message: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum EmitLogLevel {
    Log,
    Warn,
    Error,
}

/// What a file watcher registration receives when files change.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FileWatcherChanges {
    pub changed_projects: Vec<String>,
    pub changed_files: Vec<ChangedFile>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ChangedFile {
    pub path: String,
    #[serde(rename = "type")]
    pub change: ChangeType,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum ChangeType {
    Create,
    Update,
    Delete,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct NxConsoleStatusResponse {
    pub should_prompt: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SetNxConsolePreferenceAndInstallResponse {
    pub installed: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatusInfo {
    pub name: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConfigureAiAgentsStatusResponse {
    pub fully_configured_agents: Vec<AgentStatusInfo>,
    pub outdated_agents: Vec<AgentStatusInfo>,
    pub partially_configured_agents: Vec<AgentStatusInfo>,
    pub non_configured_agents: Vec<AgentStatusInfo>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredSyncGenerators {
    pub global_generators: Vec<String>,
    pub task_generators: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SelectAffectedTasksResponse {
    #[ts(type = "ProjectGraph")]
    pub project_graph: Value,
    pub affected_task_ids: Vec<String>,
    #[ts(type = "TaskGraph")]
    pub task_graph: Value,
    #[ts(type = "TaskSelection")]
    pub task_selection: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "InternedExplanation")]
    pub explanation: Option<Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ResetConfigureAiAgentsStatusResponse {
    pub success: bool,
}

/// The response to each request, keyed by request type.
/// `typescript::check_responses` keeps the keys in step with
/// `DaemonRequest`; the build fails when they differ.
#[derive(Debug, Default, Serialize, TS)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub struct DaemonResponses {
    pub ping: bool,
    #[ts(type = "{ projectGraph: ProjectGraph, sourceMaps: ConfigurationSourceMaps }")]
    pub request_project_graph: Value,
    #[ts(type = "void")]
    pub request_shutdown: (),
    #[ts(type = "void")]
    pub force_shutdown: (),
    #[ts(type = "Hash[]")]
    pub hash_tasks: Value,
    #[ts(type = "Record<string, Hash>")]
    pub hash_tasks_upfront: Value,
    #[ts(type = "unknown")]
    pub process_in_background: Value,
    #[ts(type = "void")]
    pub record_outputs_hash_batch: (),
    pub outputs_hashes_match_batch: Vec<bool>,
    pub glob: Vec<String>,
    pub multi_glob: Vec<Vec<String>>,
    pub glob_plugin_files: Vec<Vec<String>>,
    #[ts(type = "FileData[]")]
    pub get_context_file_data: Value,
    #[ts(type = "NxWorkspaceFiles")]
    pub get_nx_workspace_files: Value,
    pub get_files_in_directory: Vec<String>,
    pub hash_glob: String,
    pub hash_multi_glob: Vec<String>,
    pub get_flaky_tasks: Vec<String>,
    pub get_estimated_task_timings: HashMap<String, f64>,
    #[ts(type = "void")]
    pub record_task_runs: (),
    #[ts(type = "SyncGeneratorRunResult[]")]
    pub get_sync_generator_changes: Value,
    #[ts(type = "FlushSyncGeneratorChangesResult")]
    pub clear_cached_sync_generator_changes: Value,
    pub get_registered_sync_generators: RegisteredSyncGenerators,
    #[ts(type = "NxPluginCapabilities[]")]
    pub get_plugin_capabilities: Value,
    pub select_affected_tasks: SelectAffectedTasksResponse,
    #[ts(type = "void")]
    pub update_workspace_context: (),
    #[ts(type = "NodeJS.ProcessEnv[]")]
    pub pre_tasks_execution: Value,
    #[ts(type = "void")]
    pub post_tasks_execution: (),
    pub should_run_post_tasks_execution: bool,
    pub get_nx_console_status: NxConsoleStatusResponse,
    pub set_nx_console_preference_and_install: SetNxConsolePreferenceAndInstallResponse,
    pub get_configure_ai_agents_status: ConfigureAiAgentsStatusResponse,
    pub reset_configure_ai_agents_status: ResetConfigureAiAgentsStatusResponse,
    /// The acknowledgement, when the registration asks for one. Changes then
    /// arrive as pushes.
    #[ts(
        type = "Extract<DaemonPush, { type: 'FILE_WATCHER_REGISTERED' | 'FILE_WATCHER_REGISTRATION_FAILED' }>"
    )]
    pub register_file_watcher: (),
    /// Never answered; graph updates arrive as pushes.
    #[ts(type = "never")]
    pub register_project_graph_listener: (),
}

/// Why a native daemon client call failed. The TS client rebuilds the error
/// it would have thrown from this code.
#[derive(
    Debug,
    Clone,
    Copy,
    PartialEq,
    Eq,
    Serialize,
    Deserialize,
    TS,
    strum::IntoStaticStr,
    strum::VariantNames,
)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
#[strum(serialize_all = "SCREAMING_SNAKE_CASE")]
#[allow(clippy::enum_variant_names)]
pub enum DaemonErrorCode {
    DaemonNotRunning,
    DaemonVersionMismatch,
    DaemonModeMismatch,
    DaemonConnectPermissionDenied,
    DaemonConnectNotFound,
    DaemonConnectRefused,
    DaemonConnectReset,
    DaemonConnectFailed,
    DaemonConnectionClosed,
    DaemonFraming,
    DaemonDeserialize,
    DaemonError,
    DaemonTimeout,
    DaemonStartRefusedBind,
    DaemonStartFailed,
    DaemonPluginWorkerCannotStart,
    DaemonPluginConnectionLost,
    DaemonRegistrationFailed,
    DaemonIo,
    DaemonJson,
    DaemonCallback,
}

/// A failed call, as the native binding reports it in its error message.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DaemonErrorDetails {
    pub code: DaemonErrorCode,
    pub message: String,
    /// The socket a connect failure was about.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub socket_path: Option<String>,
    /// The OS error behind a connect failure.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub detail: Option<String>,
    /// The end of a response that could not be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub tail: Option<String>,
}

/// The fields every message carries beside its `type`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DaemonEnvelope {
    /// The sender's workspace root. The daemon refuses a message from another
    /// workspace; an unstamped message is accepted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub workspace_root: Option<String>,
    /// The client environment, sent on a client's first message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub env: Option<HashMap<String, String>>,
}

/// A request as it crosses the socket.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct DaemonMessage {
    #[serde(flatten)]
    pub request: DaemonRequest,
    #[serde(flatten)]
    pub envelope: DaemonEnvelope,
}
