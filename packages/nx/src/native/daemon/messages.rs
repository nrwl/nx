//! The Nx daemon protocol: every message a client and the daemon exchange.
//! napi renders the types into `native/index.d.ts`; the TS helpers over them
//! are in `daemon/message-types/messages.ts`.
//!
//! The types describe JSON-shaped values, which the native client sends as
//! MessagePack. napi renders their TS, and converts only the few that cross
//! the binding as values. Fields that carry a TS domain object (a project
//! graph, a task graph, a plugin context) stay untyped and are named by their
//! TS type.

use crate::native::ipc::js::Js;
use crate::native::ipc::value::DaemonValue;
use crate::native::tasks::types::TaskTarget;
use crate::native::workspace::outputs_tracking::TaskOutputs;
use napi::bindgen_prelude::{Result, ToNapiValue};
use napi::sys;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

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
#[napi(
    discriminant = "type",
    discriminant_case = "UPPER_SNAKE",
    object_to_js = false,
    object_from_js = false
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
        #[napi(ts_type = "any")]
        runner_options: DaemonValue,
        task_envs: SharedTaskEnvs,
        #[napi(ts_type = "import('../config/task-graph').Task[]")]
        tasks: DaemonValue,
        #[napi(ts_type = "import('../config/task-graph').TaskGraph")]
        task_graph: DaemonValue,
        cwd: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        collect_inputs: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ultracache_configurations_version: Option<UltracacheConfigurationVersion>,
    },
    HashTasksUpfront {
        #[napi(ts_type = "any")]
        runner_options: DaemonValue,
        task_envs: SharedTaskEnvs,
        #[napi(ts_type = "import('../config/task-graph').Task[]")]
        tasks: DaemonValue,
        #[napi(ts_type = "import('../config/task-graph').TaskGraph")]
        task_graph: DaemonValue,
        cwd: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        collect_inputs: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ultracache_configurations_version: Option<UltracacheConfigurationVersion>,
    },
    /// `HASH_TASKS`, answering each task with its hash or its error
    HashTasksSettled {
        #[napi(ts_type = "any")]
        runner_options: DaemonValue,
        task_envs: SharedTaskEnvs,
        #[napi(ts_type = "import('../config/task-graph').Task[]")]
        tasks: DaemonValue,
        #[napi(ts_type = "import('../config/task-graph').TaskGraph")]
        task_graph: DaemonValue,
        cwd: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        collect_inputs: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ultracache_configurations_version: Option<UltracacheConfigurationVersion>,
    },
    ProcessInBackground {
        require_path: String,
        #[napi(ts_type = "any")]
        #[serde(default, skip_serializing_if = "Option::is_none")]
        data: Option<DaemonValue>,
    },
    RecordOutputsHashBatch {
        data: Vec<TaskOutputs>,
    },
    OutputsHashesMatchBatch {
        data: Vec<TaskOutputs>,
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
        #[napi(ts_type = "PluginGlobs[]")]
        plugins: DaemonValue,
    },
    GetContextFileData,
    GetNxWorkspaceFiles {
        project_root_map: HashMap<String, String>,
    },
    GetFilesInDirectory {
        dir: String,
    },
    ExpandFilesInput {
        globs: Vec<String>,
        project_roots: Vec<String>,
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
        targets: Vec<TaskTarget>,
    },
    RecordTaskRuns {
        #[napi(ts_type = "TaskRun[]")]
        task_runs: DaemonValue,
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
        #[napi(
            ts_type = "import('../project-graph/affected/affected-tasks').AffectedTasksRequest"
        )]
        request: DaemonValue,
    },
    UpdateWorkspaceContext {
        created_files: Vec<String>,
        updated_files: Vec<String>,
        deleted_files: Vec<String>,
    },
    PreTasksExecution {
        #[napi(ts_type = "import('../project-graph/plugins').PreTasksExecutionContext")]
        context: DaemonValue,
    },
    PostTasksExecution {
        #[napi(
            ts_type = "import('../project-graph/plugins/task-results-stub').MaybeStubbedPostTasksExecutionContext"
        )]
        context: DaemonValue,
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
#[napi(object, object_to_js = false)]
#[serde(rename_all = "camelCase")]
pub struct SharedTaskEnvs {
    pub envs: Vec<HashMap<String, String>>,
    pub env_index_by_task: HashMap<String, u32>,
}

/// One stored version of a commit's Ultracache configurations, sent in place
/// of the handle that cannot cross the socket.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[napi(object, object_to_js = false)]
#[serde(rename_all = "camelCase")]
pub struct UltracacheConfigurationVersion {
    pub commit: String,
    pub fetched_at: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[napi(object, object_to_js = false, object_from_js = false)]
#[serde(rename_all = "camelCase")]
pub struct FileWatcherConfig {
    #[napi(ts_type = "'all' | string[]")]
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
#[napi(
    discriminant = "type",
    discriminant_case = "UPPER_SNAKE",
    object_to_js = false,
    object_from_js = false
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
        #[napi(ts_type = "'log' | 'warn' | 'error'")]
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

impl ToNapiValue for EmitLogLevel {
    unsafe fn to_napi_value(env: sys::napi_env, level: Self) -> Result<sys::napi_value> {
        unsafe { Js::to_napi_value(env, Js(level)) }
    }
}

/// A log line that the daemon or a plugin worker sent this process to print.
#[napi(object, object_from_js = false)]
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct EmitLog {
    #[napi(ts_type = "'log' | 'warn' | 'error'")]
    #[serde(default)]
    pub level: EmitLogLevel,
    #[serde(default)]
    pub message: String,
}

/// What a file watcher registration receives when files change.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[napi(object, object_to_js = false, object_from_js = false)]
#[serde(rename_all = "camelCase")]
pub struct FileWatcherChanges {
    pub changed_projects: Vec<String>,
    pub changed_files: Vec<ChangedFile>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[napi(object, object_to_js = false, object_from_js = false)]
pub struct ChangedFile {
    pub path: String,
    #[serde(rename = "type")]
    #[napi(js_name = "type", ts_type = "'create' | 'update' | 'delete'")]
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
#[napi(object, object_from_js = false)]
#[serde(rename_all = "camelCase")]
pub struct NxConsoleStatusResponse {
    pub should_prompt: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[napi(object, object_from_js = false)]
#[serde(rename_all = "camelCase")]
pub struct SetNxConsolePreferenceAndInstallResponse {
    pub installed: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[napi(object, object_from_js = false)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatusInfo {
    pub name: String,
    pub display_name: String,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[napi(object, object_from_js = false)]
#[serde(rename_all = "camelCase")]
pub struct ConfigureAiAgentsStatusResponse {
    pub fully_configured_agents: Vec<AgentStatusInfo>,
    pub outdated_agents: Vec<AgentStatusInfo>,
    pub partially_configured_agents: Vec<AgentStatusInfo>,
    pub non_configured_agents: Vec<AgentStatusInfo>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[napi(object, object_from_js = false)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredSyncGenerators {
    pub global_generators: Vec<String>,
    pub task_generators: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[napi(object, object_to_js = false, object_from_js = false)]
#[serde(rename_all = "camelCase")]
pub struct SelectAffectedTasksResponse {
    #[napi(ts_type = "import('../config/project-graph').ProjectGraph")]
    pub project_graph: DaemonValue,
    pub affected_task_ids: Vec<String>,
    #[napi(ts_type = "import('../config/task-graph').TaskGraph")]
    pub task_graph: DaemonValue,
    #[napi(ts_type = "import('../tasks-runner/run-command').TaskSelection")]
    pub task_selection: DaemonValue,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[napi(ts_type = "import('../project-graph/affected/affected-reasons').InternedExplanation")]
    pub explanation: Option<DaemonValue>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[napi(object, object_from_js = false)]
#[serde(rename_all = "camelCase")]
pub struct ResetConfigureAiAgentsStatusResponse {
    pub success: bool,
}

/// The response to each request, keyed by request type. A test keeps the
/// keys in step with `DaemonRequest`.
#[derive(Debug, Default, Serialize)]
#[napi(object, object_to_js = false, object_from_js = false)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub struct DaemonResponses {
    #[napi(js_name = "PING")]
    pub ping: bool,
    #[napi(
        js_name = "REQUEST_PROJECT_GRAPH",
        ts_type = "{ projectGraph: import('../config/project-graph').ProjectGraph, sourceMaps: import('../project-graph/utils/project-configuration/source-maps').ConfigurationSourceMaps }"
    )]
    pub request_project_graph: DaemonValue,
    #[napi(js_name = "REQUEST_SHUTDOWN", ts_type = "void")]
    pub request_shutdown: (),
    #[napi(js_name = "FORCE_SHUTDOWN", ts_type = "void")]
    pub force_shutdown: (),
    #[napi(
        js_name = "HASH_TASKS",
        ts_type = "import('../hasher/task-hasher').Hash[]"
    )]
    pub hash_tasks: DaemonValue,
    #[napi(
        js_name = "HASH_TASKS_UPFRONT",
        ts_type = "Record<string, import('../hasher/task-hasher').Hash>"
    )]
    pub hash_tasks_upfront: DaemonValue,
    #[napi(
        js_name = "HASH_TASKS_SETTLED",
        ts_type = "Array<import('../hasher/task-hasher').Hash | { error: string }>"
    )]
    pub hash_tasks_settled: DaemonValue,
    #[napi(js_name = "PROCESS_IN_BACKGROUND", ts_type = "unknown")]
    pub process_in_background: DaemonValue,
    #[napi(js_name = "RECORD_OUTPUTS_HASH_BATCH", ts_type = "void")]
    pub record_outputs_hash_batch: (),
    #[napi(js_name = "OUTPUTS_HASHES_MATCH_BATCH")]
    pub outputs_hashes_match_batch: Vec<bool>,
    #[napi(js_name = "GLOB")]
    pub glob: Vec<String>,
    #[napi(js_name = "MULTI_GLOB")]
    pub multi_glob: Vec<Vec<String>>,
    #[napi(js_name = "GLOB_PLUGIN_FILES")]
    pub glob_plugin_files: Vec<Vec<String>>,
    #[napi(
        js_name = "GET_CONTEXT_FILE_DATA",
        ts_type = "import('../config/project-graph').FileData[]"
    )]
    pub get_context_file_data: DaemonValue,
    #[napi(js_name = "GET_NX_WORKSPACE_FILES", ts_type = "NxWorkspaceFiles")]
    pub get_nx_workspace_files: DaemonValue,
    #[napi(js_name = "GET_FILES_IN_DIRECTORY")]
    pub get_files_in_directory: Vec<String>,
    #[napi(js_name = "EXPAND_FILES_INPUT")]
    pub expand_files_input: Vec<String>,
    #[napi(js_name = "HASH_GLOB")]
    pub hash_glob: String,
    #[napi(js_name = "HASH_MULTI_GLOB")]
    pub hash_multi_glob: Vec<String>,
    #[napi(js_name = "GET_FLAKY_TASKS")]
    pub get_flaky_tasks: Vec<String>,
    #[napi(js_name = "GET_ESTIMATED_TASK_TIMINGS")]
    pub get_estimated_task_timings: HashMap<String, f64>,
    #[napi(js_name = "RECORD_TASK_RUNS", ts_type = "void")]
    pub record_task_runs: (),
    #[napi(
        js_name = "GET_SYNC_GENERATOR_CHANGES",
        ts_type = "import('../utils/sync-generators').SyncGeneratorRunResult[]"
    )]
    pub get_sync_generator_changes: DaemonValue,
    #[napi(
        js_name = "CLEAR_CACHED_SYNC_GENERATOR_CHANGES",
        ts_type = "import('../utils/sync-generators').FlushSyncGeneratorChangesResult"
    )]
    pub clear_cached_sync_generator_changes: DaemonValue,
    #[napi(js_name = "GET_REGISTERED_SYNC_GENERATORS")]
    pub get_registered_sync_generators: RegisteredSyncGenerators,
    #[napi(
        js_name = "GET_PLUGIN_CAPABILITIES",
        ts_type = "import('../project-graph/plugins/nx-plugin-capabilities').NxPluginCapabilities[]"
    )]
    pub get_plugin_capabilities: DaemonValue,
    #[napi(js_name = "SELECT_AFFECTED_TASKS")]
    pub select_affected_tasks: SelectAffectedTasksResponse,
    #[napi(js_name = "UPDATE_WORKSPACE_CONTEXT", ts_type = "void")]
    pub update_workspace_context: (),
    #[napi(js_name = "PRE_TASKS_EXECUTION", ts_type = "NodeJS.ProcessEnv[]")]
    pub pre_tasks_execution: DaemonValue,
    #[napi(js_name = "POST_TASKS_EXECUTION", ts_type = "void")]
    pub post_tasks_execution: (),
    #[napi(js_name = "SHOULD_RUN_POST_TASKS_EXECUTION")]
    pub should_run_post_tasks_execution: bool,
    #[napi(js_name = "GET_NX_CONSOLE_STATUS")]
    pub get_nx_console_status: NxConsoleStatusResponse,
    #[napi(js_name = "SET_NX_CONSOLE_PREFERENCE_AND_INSTALL")]
    pub set_nx_console_preference_and_install: SetNxConsolePreferenceAndInstallResponse,
    #[napi(js_name = "GET_CONFIGURE_AI_AGENTS_STATUS")]
    pub get_configure_ai_agents_status: ConfigureAiAgentsStatusResponse,
    #[napi(js_name = "RESET_CONFIGURE_AI_AGENTS_STATUS")]
    pub reset_configure_ai_agents_status: ResetConfigureAiAgentsStatusResponse,
    /// The acknowledgement, when the registration asks for one. Changes then
    /// arrive as pushes.
    #[napi(
        js_name = "REGISTER_FILE_WATCHER",
        ts_type = "Extract<DaemonPush, { type: 'FILE_WATCHER_REGISTERED' | 'FILE_WATCHER_REGISTRATION_FAILED' }>"
    )]
    pub register_file_watcher: (),
    /// Never answered; graph updates arrive as pushes.
    #[napi(js_name = "REGISTER_PROJECT_GRAPH_LISTENER", ts_type = "never")]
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
#[napi(string_enum = "UPPER_SNAKE")]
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

/// The fields of the error a failed native daemon client call rejects with.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[napi(object, object_to_js = false, object_from_js = false)]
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
    /// The error the daemon answered with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[napi(ts_type = "unknown")]
    pub daemon_error: Option<DaemonValue>,
}

/// The fields every message carries beside its `type`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[napi(object, object_to_js = false, object_from_js = false)]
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use strum::{IntoEnumIterator, VariantNames};

    #[test]
    fn strum_names_match_the_wire() {
        for request in DaemonRequest::iter() {
            let wire = serde_json::to_value(&request).unwrap()["type"].clone();
            assert_eq!(wire.as_str(), Some(<&str>::from(&request)));
        }
        for push in DaemonPush::iter() {
            let wire = serde_json::to_value(&push).unwrap()["type"].clone();
            assert_eq!(wire.as_str(), Some(<&str>::from(&push)));
        }
        // Subscription events stringify a code with strum, error details with
        // serde.
        for name in DaemonErrorCode::VARIANTS {
            let code: DaemonErrorCode = serde_json::from_value(serde_json::json!(name)).unwrap();
            assert_eq!(<&str>::from(code), *name);
        }
    }

    #[test]
    fn every_request_has_one_response() {
        let responses = serde_json::to_value(DaemonResponses::default()).unwrap();
        let keyed: BTreeSet<&str> = responses
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        let declared: BTreeSet<&str> = DaemonRequest::VARIANTS.iter().copied().collect();
        assert_eq!(keyed, declared);
    }
}
