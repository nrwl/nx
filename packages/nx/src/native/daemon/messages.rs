//! The Nx daemon protocol: the messages a client and the daemon exchange.
//!
//! The types describe JSON-shaped values, which the native client sends as
//! MessagePack. Fields that carry a TS domain object (a project graph, a task
//! graph, a plugin context) stay untyped.

use crate::ipc::value::DaemonValue;
use crate::tasks::types::TaskTarget;
use crate::workspace::outputs_tracking::TaskOutputs;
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
        runner_options: DaemonValue,
        task_envs: SharedTaskEnvs,
        tasks: DaemonValue,
        task_graph: DaemonValue,
        cwd: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        collect_inputs: Option<bool>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ultracache_configurations_version: Option<UltracacheConfigurationVersion>,
    },
    HashTasksUpfront {
        runner_options: DaemonValue,
        task_envs: SharedTaskEnvs,
        tasks: DaemonValue,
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
        request: DaemonValue,
    },
    UpdateWorkspaceContext {
        created_files: Vec<String>,
        updated_files: Vec<String>,
        deleted_files: Vec<String>,
    },
    PreTasksExecution {
        context: DaemonValue,
    },
    PostTasksExecution {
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
#[serde(rename_all = "camelCase")]
pub struct SharedTaskEnvs {
    pub envs: Vec<HashMap<String, String>>,
    pub env_index_by_task: HashMap<String, u32>,
}

/// One stored version of a commit's Ultracache configurations, sent in place
/// of the handle that cannot cross the socket.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UltracacheConfigurationVersion {
    pub commit: String,
    pub fetched_at: f64,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileWatcherConfig {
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

impl EmitLogLevel {
    pub fn as_str(self) -> &'static str {
        match self {
            EmitLogLevel::Log => "log",
            EmitLogLevel::Warn => "warn",
            EmitLogLevel::Error => "error",
        }
    }
}

/// A log line that the daemon or a plugin worker sent this process to print.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct EmitLog {
    #[serde(default)]
    pub level: EmitLogLevel,
    #[serde(default)]
    pub message: String,
}

/// Why a native daemon client call failed.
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

/// The fields every message carries beside its `type`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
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
        for name in DaemonErrorCode::VARIANTS {
            let code: DaemonErrorCode = serde_json::from_value(serde_json::json!(name)).unwrap();
            assert_eq!(<&str>::from(code), *name);
        }
    }
}
