//! The Nx daemon protocol: every message a client and the daemon exchange.
//! With the `napi` feature, which the nx crate enables, the types reach
//! `native/index.d.ts`; the nx build script renders the helpers in
//! `packages/nx/src/daemon/generated/` from them (see `typescript`).
//!
//! The types only describe JSON on the wire, so napi renders their TS and
//! converts none of them. Fields that carry a TS domain object (a project
//! graph, a task graph, a plugin context) stay JSON and are named by their TS
//! type.

#[cfg(feature = "napi")]
#[macro_use]
extern crate napi_derive;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;

pub mod typescript;

/// Every message a client sends the daemon, discriminated by `type`.
#[derive(
    Debug,
    Clone,
    PartialEq,
    Serialize,
    Deserialize,
    strum::VariantNames,
    strum::IntoStaticStr,
    strum::EnumIter,
)]
#[cfg_attr(
    feature = "napi",
    napi(
        discriminant = "type",
        discriminant_case = "UPPER_SNAKE",
        object_to_js = false,
        object_from_js = false
    )
)]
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
    HashTasks {
        #[cfg_attr(feature = "napi", napi(ts_type = "any"))]
        runner_options: Value,
        task_envs: SharedTaskEnvs,
        #[cfg_attr(
            feature = "napi",
            napi(ts_type = "import('../config/task-graph').Task[]")
        )]
        tasks: Value,
        #[cfg_attr(
            feature = "napi",
            napi(ts_type = "import('../config/task-graph').TaskGraph")
        )]
        task_graph: Value,
        cwd: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        collect_inputs: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ultracache_configurations_version: Option<UltracacheConfigurationVersion>,
    },
    HashTasksUpfront {
        #[cfg_attr(feature = "napi", napi(ts_type = "any"))]
        runner_options: Value,
        task_envs: SharedTaskEnvs,
        #[cfg_attr(
            feature = "napi",
            napi(ts_type = "import('../config/task-graph').Task[]")
        )]
        tasks: Value,
        #[cfg_attr(
            feature = "napi",
            napi(ts_type = "import('../config/task-graph').TaskGraph")
        )]
        task_graph: Value,
        cwd: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        collect_inputs: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ultracache_configurations_version: Option<UltracacheConfigurationVersion>,
    },
    ProcessInBackground {
        require_path: String,
        #[cfg_attr(feature = "napi", napi(ts_type = "any"))]
        data: Value,
    },
    RecordOutputsHashBatch {
        #[cfg_attr(feature = "napi", napi(ts_type = "TaskOutputs[]"))]
        data: Value,
    },
    OutputsHashesMatchBatch {
        #[cfg_attr(feature = "napi", napi(ts_type = "TaskOutputs[]"))]
        data: Value,
    },
    Glob {
        globs: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exclude: Option<Vec<String>>,
    },
    MultiGlob {
        globs: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exclude: Option<Vec<String>>,
    },
    GlobPluginFiles {
        #[cfg_attr(feature = "napi", napi(ts_type = "PluginGlobs[]"))]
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
        exclude: Option<Vec<String>>,
    },
    HashMultiGlob {
        glob_groups: Vec<Vec<String>>,
    },
    GetFlakyTasks {
        hashes: Vec<String>,
    },
    GetEstimatedTaskTimings {
        #[cfg_attr(feature = "napi", napi(ts_type = "TaskTarget[]"))]
        targets: Value,
    },
    RecordTaskRuns {
        #[cfg_attr(feature = "napi", napi(ts_type = "TaskRun[]"))]
        task_runs: Value,
    },
    GetSyncGeneratorChanges {
        generators: Vec<String>,
    },
    ClearCachedSyncGeneratorChanges {
        generators: Vec<String>,
    },
    GetRegisteredSyncGenerators,
    GetPluginCapabilities,
    SelectAffectedTasks {
        #[cfg_attr(
            feature = "napi",
            napi(
                ts_type = "import('../project-graph/affected/affected-tasks').AffectedTasksRequest"
            )
        )]
        request: Value,
    },
    UpdateWorkspaceContext {
        created_files: Vec<String>,
        updated_files: Vec<String>,
        deleted_files: Vec<String>,
    },
    PreTasksExecution {
        #[cfg_attr(
            feature = "napi",
            napi(ts_type = "import('../project-graph/plugins').PreTasksExecutionContext")
        )]
        context: Value,
    },
    PostTasksExecution {
        #[cfg_attr(
            feature = "napi",
            napi(
                ts_type = "import('../project-graph/plugins/task-results-stub').MaybeStubbedPostTasksExecutionContext"
            )
        )]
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
        registration_id: Option<String>,
    },
    RegisterProjectGraphListener,
}

/// The env of every task, with each distinct env held once.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "napi",
    napi(object, object_to_js = false, object_from_js = false)
)]
#[serde(rename_all = "camelCase")]
pub struct SharedTaskEnvs {
    pub envs: Vec<HashMap<String, String>>,
    pub env_index_by_task: HashMap<String, u32>,
}

/// One stored version of a commit's Ultracache configurations, sent in place
/// of the handle that cannot cross the socket.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "napi",
    napi(object, object_to_js = false, object_from_js = false)
)]
#[serde(rename_all = "camelCase")]
pub struct UltracacheConfigurationVersion {
    pub commit: String,
    pub fetched_at: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "napi",
    napi(object, object_to_js = false, object_from_js = false)
)]
#[serde(rename_all = "camelCase")]
pub struct FileWatcherConfig {
    #[cfg_attr(feature = "napi", napi(ts_type = "'all' | string[]"))]
    pub watch_projects: WatchProjects,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_global_workspace_files: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_dependencies: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub allow_partial_graph: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_files: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exclude_files: Option<Vec<String>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum WatchProjects {
    All(AllProjects),
    Named(Vec<String>),
}

impl Default for WatchProjects {
    fn default() -> Self {
        Self::Named(Vec::new())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum AllProjects {
    #[serde(rename = "all")]
    All,
}

/// Messages the daemon pushes that do not answer a request, discriminated by
/// `type`.
#[derive(
    Debug,
    Clone,
    PartialEq,
    Serialize,
    Deserialize,
    strum::VariantNames,
    strum::IntoStaticStr,
    strum::EnumIter,
)]
#[cfg_attr(
    feature = "napi",
    napi(
        discriminant = "type",
        discriminant_case = "UPPER_SNAKE",
        object_to_js = false,
        object_from_js = false
    )
)]
#[serde(
    tag = "type",
    rename_all = "SCREAMING_SNAKE_CASE",
    rename_all_fields = "camelCase"
)]
#[strum(serialize_all = "SCREAMING_SNAKE_CASE")]
pub enum DaemonPush {
    UpdateProgressMessage {
        message: String,
    },
    EmitLog {
        #[cfg_attr(feature = "napi", napi(ts_type = "'log' | 'warn' | 'error'"))]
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

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EmitLogLevel {
    #[default]
    Log,
    Warn,
    Error,
}

/// What a file watcher registration receives when files change.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "napi",
    napi(object, object_to_js = false, object_from_js = false)
)]
#[serde(rename_all = "camelCase")]
pub struct FileWatcherChanges {
    pub changed_projects: Vec<String>,
    pub changed_files: Vec<ChangedFile>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "napi",
    napi(object, object_to_js = false, object_from_js = false)
)]
pub struct ChangedFile {
    pub path: String,
    #[serde(rename = "type")]
    #[cfg_attr(
        feature = "napi",
        napi(js_name = "type", ts_type = "'create' | 'update' | 'delete'")
    )]
    pub change: ChangeType,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChangeType {
    Create,
    Update,
    Delete,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "napi",
    napi(object, object_to_js = false, object_from_js = false)
)]
#[serde(rename_all = "camelCase")]
pub struct NxConsoleStatusResponse {
    pub should_prompt: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "napi",
    napi(object, object_to_js = false, object_from_js = false)
)]
#[serde(rename_all = "camelCase")]
pub struct SetNxConsolePreferenceAndInstallResponse {
    pub installed: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "napi",
    napi(object, object_to_js = false, object_from_js = false)
)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatusInfo {
    pub name: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "napi",
    napi(object, object_to_js = false, object_from_js = false)
)]
#[serde(rename_all = "camelCase")]
pub struct ConfigureAiAgentsStatusResponse {
    pub fully_configured_agents: Vec<AgentStatusInfo>,
    pub outdated_agents: Vec<AgentStatusInfo>,
    pub partially_configured_agents: Vec<AgentStatusInfo>,
    pub non_configured_agents: Vec<AgentStatusInfo>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "napi",
    napi(object, object_to_js = false, object_from_js = false)
)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredSyncGenerators {
    pub global_generators: Vec<String>,
    pub task_generators: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "napi",
    napi(object, object_to_js = false, object_from_js = false)
)]
#[serde(rename_all = "camelCase")]
pub struct SelectAffectedTasksResponse {
    #[cfg_attr(
        feature = "napi",
        napi(ts_type = "import('../config/project-graph').ProjectGraph")
    )]
    pub project_graph: Value,
    pub affected_task_ids: Vec<String>,
    #[cfg_attr(
        feature = "napi",
        napi(ts_type = "import('../config/task-graph').TaskGraph")
    )]
    pub task_graph: Value,
    #[cfg_attr(
        feature = "napi",
        napi(ts_type = "import('../tasks-runner/run-command').TaskSelection")
    )]
    pub task_selection: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(
        feature = "napi",
        napi(ts_type = "import('../project-graph/affected/affected-reasons').InternedExplanation")
    )]
    pub explanation: Option<Value>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "napi",
    napi(object, object_to_js = false, object_from_js = false)
)]
#[serde(rename_all = "camelCase")]
pub struct ResetConfigureAiAgentsStatusResponse {
    pub success: bool,
}

/// The response to each request, keyed by request type.
/// `typescript::check_responses` keeps the keys in step with
/// `DaemonRequest`; the build fails when they differ.
#[derive(Debug, Default, Serialize)]
#[cfg_attr(
    feature = "napi",
    napi(object, object_to_js = false, object_from_js = false)
)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub struct DaemonResponses {
    #[cfg_attr(feature = "napi", napi(js_name = "PING"))]
    pub ping: bool,
    #[cfg_attr(
        feature = "napi",
        napi(
            js_name = "REQUEST_PROJECT_GRAPH",
            ts_type = "{ projectGraph: import('../config/project-graph').ProjectGraph, sourceMaps: import('../project-graph/utils/project-configuration/source-maps').ConfigurationSourceMaps }"
        )
    )]
    pub request_project_graph: Value,
    #[cfg_attr(feature = "napi", napi(js_name = "REQUEST_SHUTDOWN", ts_type = "void"))]
    pub request_shutdown: (),
    #[cfg_attr(feature = "napi", napi(js_name = "FORCE_SHUTDOWN", ts_type = "void"))]
    pub force_shutdown: (),
    #[cfg_attr(
        feature = "napi",
        napi(
            js_name = "HASH_TASKS",
            ts_type = "import('../hasher/task-hasher').Hash[]"
        )
    )]
    pub hash_tasks: Value,
    #[cfg_attr(
        feature = "napi",
        napi(
            js_name = "HASH_TASKS_UPFRONT",
            ts_type = "Record<string, import('../hasher/task-hasher').Hash>"
        )
    )]
    pub hash_tasks_upfront: Value,
    #[cfg_attr(
        feature = "napi",
        napi(js_name = "PROCESS_IN_BACKGROUND", ts_type = "unknown")
    )]
    pub process_in_background: Value,
    #[cfg_attr(
        feature = "napi",
        napi(js_name = "RECORD_OUTPUTS_HASH_BATCH", ts_type = "void")
    )]
    pub record_outputs_hash_batch: (),
    #[cfg_attr(feature = "napi", napi(js_name = "OUTPUTS_HASHES_MATCH_BATCH"))]
    pub outputs_hashes_match_batch: Vec<bool>,
    #[cfg_attr(feature = "napi", napi(js_name = "GLOB"))]
    pub glob: Vec<String>,
    #[cfg_attr(feature = "napi", napi(js_name = "MULTI_GLOB"))]
    pub multi_glob: Vec<Vec<String>>,
    #[cfg_attr(feature = "napi", napi(js_name = "GLOB_PLUGIN_FILES"))]
    pub glob_plugin_files: Vec<Vec<String>>,
    #[cfg_attr(
        feature = "napi",
        napi(
            js_name = "GET_CONTEXT_FILE_DATA",
            ts_type = "import('../config/project-graph').FileData[]"
        )
    )]
    pub get_context_file_data: Value,
    #[cfg_attr(
        feature = "napi",
        napi(js_name = "GET_NX_WORKSPACE_FILES", ts_type = "NxWorkspaceFiles")
    )]
    pub get_nx_workspace_files: Value,
    #[cfg_attr(feature = "napi", napi(js_name = "GET_FILES_IN_DIRECTORY"))]
    pub get_files_in_directory: Vec<String>,
    #[cfg_attr(feature = "napi", napi(js_name = "HASH_GLOB"))]
    pub hash_glob: String,
    #[cfg_attr(feature = "napi", napi(js_name = "HASH_MULTI_GLOB"))]
    pub hash_multi_glob: Vec<String>,
    #[cfg_attr(feature = "napi", napi(js_name = "GET_FLAKY_TASKS"))]
    pub get_flaky_tasks: Vec<String>,
    #[cfg_attr(feature = "napi", napi(js_name = "GET_ESTIMATED_TASK_TIMINGS"))]
    pub get_estimated_task_timings: HashMap<String, f64>,
    #[cfg_attr(feature = "napi", napi(js_name = "RECORD_TASK_RUNS", ts_type = "void"))]
    pub record_task_runs: (),
    #[cfg_attr(
        feature = "napi",
        napi(
            js_name = "GET_SYNC_GENERATOR_CHANGES",
            ts_type = "import('../utils/sync-generators').SyncGeneratorRunResult[]"
        )
    )]
    pub get_sync_generator_changes: Value,
    #[cfg_attr(
        feature = "napi",
        napi(
            js_name = "CLEAR_CACHED_SYNC_GENERATOR_CHANGES",
            ts_type = "import('../utils/sync-generators').FlushSyncGeneratorChangesResult"
        )
    )]
    pub clear_cached_sync_generator_changes: Value,
    #[cfg_attr(feature = "napi", napi(js_name = "GET_REGISTERED_SYNC_GENERATORS"))]
    pub get_registered_sync_generators: RegisteredSyncGenerators,
    #[cfg_attr(
        feature = "napi",
        napi(
            js_name = "GET_PLUGIN_CAPABILITIES",
            ts_type = "import('../project-graph/plugins/nx-plugin-capabilities').NxPluginCapabilities[]"
        )
    )]
    pub get_plugin_capabilities: Value,
    #[cfg_attr(feature = "napi", napi(js_name = "SELECT_AFFECTED_TASKS"))]
    pub select_affected_tasks: SelectAffectedTasksResponse,
    #[cfg_attr(
        feature = "napi",
        napi(js_name = "UPDATE_WORKSPACE_CONTEXT", ts_type = "void")
    )]
    pub update_workspace_context: (),
    #[cfg_attr(
        feature = "napi",
        napi(js_name = "PRE_TASKS_EXECUTION", ts_type = "NodeJS.ProcessEnv[]")
    )]
    pub pre_tasks_execution: Value,
    #[cfg_attr(
        feature = "napi",
        napi(js_name = "POST_TASKS_EXECUTION", ts_type = "void")
    )]
    pub post_tasks_execution: (),
    #[cfg_attr(feature = "napi", napi(js_name = "SHOULD_RUN_POST_TASKS_EXECUTION"))]
    pub should_run_post_tasks_execution: bool,
    #[cfg_attr(feature = "napi", napi(js_name = "GET_NX_CONSOLE_STATUS"))]
    pub get_nx_console_status: NxConsoleStatusResponse,
    #[cfg_attr(
        feature = "napi",
        napi(js_name = "SET_NX_CONSOLE_PREFERENCE_AND_INSTALL")
    )]
    pub set_nx_console_preference_and_install: SetNxConsolePreferenceAndInstallResponse,
    #[cfg_attr(feature = "napi", napi(js_name = "GET_CONFIGURE_AI_AGENTS_STATUS"))]
    pub get_configure_ai_agents_status: ConfigureAiAgentsStatusResponse,
    #[cfg_attr(feature = "napi", napi(js_name = "RESET_CONFIGURE_AI_AGENTS_STATUS"))]
    pub reset_configure_ai_agents_status: ResetConfigureAiAgentsStatusResponse,
    /// The acknowledgement, when the registration asks for one. Changes then
    /// arrive as pushes.
    #[cfg_attr(
        feature = "napi",
        napi(
            js_name = "REGISTER_FILE_WATCHER",
            ts_type = "Extract<DaemonPush, { type: 'FILE_WATCHER_REGISTERED' | 'FILE_WATCHER_REGISTRATION_FAILED' }>"
        )
    )]
    pub register_file_watcher: (),
    /// Never answered; graph updates arrive as pushes.
    #[cfg_attr(
        feature = "napi",
        napi(js_name = "REGISTER_PROJECT_GRAPH_LISTENER", ts_type = "never")
    )]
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
    strum::IntoStaticStr,
    strum::VariantNames,
)]
#[cfg_attr(feature = "napi", napi(string_enum = "UPPER_SNAKE"))]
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
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "napi",
    napi(object, object_to_js = false, object_from_js = false)
)]
#[serde(rename_all = "camelCase")]
pub struct DaemonErrorDetails {
    pub code: DaemonErrorCode,
    pub message: String,
    /// The socket a connect failure was about.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub socket_path: Option<String>,
    /// The OS error behind a connect failure.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    /// The end of a response that could not be read.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tail: Option<String>,
}

/// The fields every message carries beside its `type`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(
    feature = "napi",
    napi(object, object_to_js = false, object_from_js = false)
)]
#[serde(rename_all = "camelCase")]
pub struct DaemonEnvelope {
    /// The sender's workspace root. The daemon refuses a message from another
    /// workspace; an unstamped message is accepted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_root: Option<String>,
    /// The client environment, sent on a client's first message.
    #[serde(default, skip_serializing_if = "Option::is_none")]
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
