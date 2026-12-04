//! The daemon protocol's messages. These definitions are the source for the TS
//! types in `daemon/message-types/generated/` and for its JSON Schema; the
//! `generated_files_are_current` test writes both.
//!
//! Fields that carry a TS domain object (a project graph, a task graph, a
//! plugin context) stay JSON here and are named by their TS type.

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use ts_rs::TS;

/// Every message a client sends the daemon, discriminated by `type`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum DaemonRequest {
    #[serde(rename = "PING")]
    Ping,
    #[serde(rename = "REQUEST_PROJECT_GRAPH")]
    RequestProjectGraph,
    #[serde(rename = "REQUEST_SHUTDOWN")]
    RequestShutdown,
    #[serde(rename = "FORCE_SHUTDOWN")]
    ForceShutdown,
    #[serde(rename = "HASH_TASKS")]
    HashTasks(HashTasksRequest),
    #[serde(rename = "HASH_TASKS_UPFRONT")]
    HashTasksUpfront(HashTasksRequest),
    #[serde(rename = "PROCESS_IN_BACKGROUND")]
    ProcessInBackground {
        require_path: String,
        #[ts(type = "any")]
        data: Value,
    },
    #[serde(rename = "RECORD_OUTPUTS_HASH_BATCH")]
    RecordOutputsHashBatch {
        #[ts(type = "TaskOutputs[]")]
        data: Value,
    },
    #[serde(rename = "OUTPUTS_HASHES_MATCH_BATCH")]
    OutputsHashesMatchBatch {
        #[ts(type = "TaskOutputs[]")]
        data: Value,
    },
    #[serde(rename = "GLOB")]
    Glob {
        globs: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        exclude: Option<Vec<String>>,
    },
    #[serde(rename = "MULTI_GLOB")]
    MultiGlob {
        globs: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        exclude: Option<Vec<String>>,
    },
    #[serde(rename = "GLOB_PLUGIN_FILES")]
    GlobPluginFiles {
        #[ts(type = "PluginGlobs[]")]
        plugins: Value,
    },
    #[serde(rename = "GET_CONTEXT_FILE_DATA")]
    GetContextFileData,
    #[serde(rename = "GET_NX_WORKSPACE_FILES")]
    GetNxWorkspaceFiles {
        project_root_map: HashMap<String, String>,
    },
    #[serde(rename = "GET_FILES_IN_DIRECTORY")]
    GetFilesInDirectory { dir: String },
    #[serde(rename = "HASH_GLOB")]
    HashGlob {
        globs: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        exclude: Option<Vec<String>>,
    },
    #[serde(rename = "HASH_MULTI_GLOB")]
    HashMultiGlob { glob_groups: Vec<Vec<String>> },
    #[serde(rename = "GET_FLAKY_TASKS")]
    GetFlakyTasks { hashes: Vec<String> },
    #[serde(rename = "GET_ESTIMATED_TASK_TIMINGS")]
    GetEstimatedTaskTimings {
        #[ts(type = "TaskTarget[]")]
        targets: Value,
    },
    #[serde(rename = "RECORD_TASK_RUNS")]
    RecordTaskRuns {
        #[ts(type = "TaskRun[]")]
        task_runs: Value,
    },
    #[serde(rename = "GET_SYNC_GENERATOR_CHANGES")]
    GetSyncGeneratorChanges { generators: Vec<String> },
    #[serde(rename = "CLEAR_CACHED_SYNC_GENERATOR_CHANGES")]
    FlushSyncGeneratorChangesToDisk { generators: Vec<String> },
    #[serde(rename = "GET_REGISTERED_SYNC_GENERATORS")]
    GetRegisteredSyncGenerators,
    #[serde(rename = "GET_PLUGIN_CAPABILITIES")]
    GetPluginCapabilities,
    #[serde(rename = "SELECT_AFFECTED_TASKS")]
    SelectAffectedTasks {
        #[ts(type = "AffectedTasksRequest")]
        request: Value,
    },
    #[serde(rename = "UPDATE_WORKSPACE_CONTEXT")]
    UpdateWorkspaceContext {
        created_files: Vec<String>,
        updated_files: Vec<String>,
        deleted_files: Vec<String>,
    },
    #[serde(rename = "PRE_TASKS_EXECUTION")]
    PreTasksExecution {
        #[ts(type = "PreTasksExecutionContext")]
        context: Value,
    },
    #[serde(rename = "POST_TASKS_EXECUTION")]
    PostTasksExecution {
        #[ts(type = "MaybeStubbedPostTasksExecutionContext")]
        context: Value,
    },
    #[serde(rename = "SHOULD_RUN_POST_TASKS_EXECUTION")]
    ShouldRunPostTasksExecution,
    #[serde(rename = "GET_NX_CONSOLE_STATUS")]
    GetNxConsoleStatus,
    #[serde(rename = "SET_NX_CONSOLE_PREFERENCE_AND_INSTALL")]
    SetNxConsolePreferenceAndInstall { preference: bool },
    #[serde(rename = "GET_CONFIGURE_AI_AGENTS_STATUS")]
    GetConfigureAiAgentsStatus,
    #[serde(rename = "RESET_CONFIGURE_AI_AGENTS_STATUS")]
    ResetConfigureAiAgentsStatus,
    #[serde(rename = "REGISTER_FILE_WATCHER")]
    RegisterFileWatcher {
        config: FileWatcherConfig,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        registration_id: Option<String>,
    },
    #[serde(rename = "REGISTER_PROJECT_GRAPH_LISTENER")]
    RegisterProjectGraphListener,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct HashTasksRequest {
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
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SharedTaskEnvs {
    pub envs: Vec<HashMap<String, String>>,
    pub env_index_by_task: HashMap<String, u32>,
}

/// One stored version of a commit's Ultracache configurations, sent in place
/// of the handle that cannot cross the socket.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct UltracacheConfigurationVersion {
    pub commit: String,
    pub fetched_at: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(untagged)]
pub enum WatchProjects {
    All(AllProjects),
    Named(Vec<String>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
pub enum AllProjects {
    #[serde(rename = "all")]
    All,
}

/// Messages the daemon pushes that do not answer a request, discriminated by
/// `type`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(tag = "type", rename_all_fields = "camelCase")]
pub enum DaemonPush {
    #[serde(rename = "UPDATE_PROGRESS_MESSAGE")]
    UpdateProgress { message: String },
    #[serde(rename = "EMIT_LOG")]
    EmitLog {
        level: EmitLogLevel,
        message: String,
    },
    #[serde(rename = "FILE_WATCHER_REGISTERED")]
    FileWatcherRegistered { registration_id: String },
    #[serde(rename = "FILE_WATCHER_REGISTRATION_FAILED")]
    FileWatcherRegistrationFailed {
        registration_id: String,
        message: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum EmitLogLevel {
    Log,
    Warn,
    Error,
}

/// What a file watcher registration receives when files change.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileWatcherChanges {
    pub changed_projects: Vec<String>,
    pub changed_files: Vec<ChangedFile>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
pub struct ChangedFile {
    pub path: String,
    #[serde(rename = "type")]
    pub change: ChangeType,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum ChangeType {
    Create,
    Update,
    Delete,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct NxConsoleStatusResponse {
    pub should_prompt: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct SetNxConsolePreferenceAndInstallResponse {
    pub installed: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct AgentStatusInfo {
    pub name: String,
    pub display_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct ConfigureAiAgentsStatusResponse {
    pub fully_configured_agents: Vec<AgentStatusInfo>,
    pub outdated_agents: Vec<AgentStatusInfo>,
    pub partially_configured_agents: Vec<AgentStatusInfo>,
    pub non_configured_agents: Vec<AgentStatusInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct RegisteredSyncGenerators {
    pub global_generators: Vec<String>,
    pub task_generators: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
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

/// The fields every message carries beside its `type`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS, JsonSchema)]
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

#[cfg(test)]
mod tests {
    use super::*;
    use schemars::schema_for;
    use std::collections::BTreeSet;
    use ts_rs::{Config, TS};

    const GENERATED_DIR: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/daemon/message-types/generated"
    );
    const FIXTURE: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/src/daemon/message-types/__fixtures__/daemon-messages.json"
    );
    const UPDATE_VAR: &str = "NX_UPDATE_GENERATED_TYPES";

    const HEADER: &str = "\
// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type { TaskGraph, Task } from '../../../config/task-graph';
import type { ProjectGraph } from '../../../config/project-graph';
import type {
  PluginGlobs,
  TaskOutputs,
  TaskRun,
  TaskTarget,
} from '../../../native';
import type { AffectedTasksRequest } from '../../../project-graph/affected/affected-tasks';
import type { InternedExplanation } from '../../../project-graph/affected/affected-reasons';
import type { PreTasksExecutionContext } from '../../../project-graph/plugins';
import type { MaybeStubbedPostTasksExecutionContext } from '../../../project-graph/plugins/task-results-stub';
import type { TaskSelection } from '../../../tasks-runner/run-command';
";

    fn render_typescript() -> String {
        let config = Config::default();
        let declarations = [
            DaemonRequest::decl(&config),
            HashTasksRequest::decl(&config),
            SharedTaskEnvs::decl(&config),
            UltracacheConfigurationVersion::decl(&config),
            FileWatcherConfig::decl(&config),
            WatchProjects::decl(&config),
            AllProjects::decl(&config),
            DaemonPush::decl(&config),
            EmitLogLevel::decl(&config),
            FileWatcherChanges::decl(&config),
            ChangedFile::decl(&config),
            ChangeType::decl(&config),
            NxConsoleStatusResponse::decl(&config),
            SetNxConsolePreferenceAndInstallResponse::decl(&config),
            AgentStatusInfo::decl(&config),
            ConfigureAiAgentsStatusResponse::decl(&config),
            RegisteredSyncGenerators::decl(&config),
            SelectAffectedTasksResponse::decl(&config),
            DaemonEnvelope::decl(&config),
        ];
        let mut out = String::from(HEADER);
        for declaration in declarations {
            out.push('\n');
            out.push_str("export ");
            out.push_str(&declaration);
            out.push('\n');
        }
        out.push_str("\nexport type DaemonMessage = DaemonRequest & DaemonEnvelope;\n");
        out
    }

    fn render_schema() -> String {
        let schemas = serde_json::json!({
            "DaemonRequest": schema_for!(DaemonRequest),
            "DaemonEnvelope": schema_for!(DaemonEnvelope),
            "DaemonPush": schema_for!(DaemonPush),
            "FileWatcherChanges": schema_for!(FileWatcherChanges),
        });
        format!("{}\n", serde_json::to_string_pretty(&schemas).unwrap())
    }

    fn check_or_update(file: &str, rendered: String) {
        let path = std::path::Path::new(GENERATED_DIR).join(file);
        if std::env::var(UPDATE_VAR).is_ok_and(|v| v == "true") {
            std::fs::create_dir_all(GENERATED_DIR).unwrap();
            std::fs::write(&path, rendered).unwrap();
            return;
        }
        let committed = std::fs::read_to_string(&path).unwrap_or_default();
        assert!(
            committed == rendered,
            "{} is stale. Run {UPDATE_VAR}=true cargo test -p nx daemon::messages",
            path.display()
        );
    }

    #[test]
    fn generated_files_are_current() {
        check_or_update("daemon-messages.ts", render_typescript());
        check_or_update("daemon-messages.schema.json", render_schema());
    }

    fn fixture() -> Vec<Value> {
        serde_json::from_str(&std::fs::read_to_string(FIXTURE).unwrap()).unwrap()
    }

    #[test]
    fn every_fixture_message_round_trips() {
        for sample in fixture() {
            let message: DaemonMessage = serde_json::from_value(sample.clone())
                .unwrap_or_else(|e| panic!("{sample} did not parse: {e}"));
            assert_eq!(serde_json::to_value(&message).unwrap(), sample);
        }
    }

    #[test]
    fn the_fixture_covers_every_request_type() {
        let schema = serde_json::to_value(schema_for!(DaemonRequest)).unwrap();
        let declared: BTreeSet<String> = schema["oneOf"]
            .as_array()
            .unwrap()
            .iter()
            .map(|variant| {
                variant["properties"]["type"]["const"]
                    .as_str()
                    .unwrap()
                    .to_string()
            })
            .collect();
        let sampled: BTreeSet<String> = fixture()
            .iter()
            .map(|sample| sample["type"].as_str().unwrap().to_string())
            .collect();

        assert_eq!(sampled, declared);
    }
}
