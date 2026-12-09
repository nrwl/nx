//! The daemon protocol's messages. These definitions are the source for the TS
//! types in `daemon/generated/`: the shared `daemon-messages.ts` and one file
//! per request type under `message-types/`. The `generated_files_are_current`
//! test checks them, and regenerates them under `NX_UPDATE_GENERATED_TYPES=true`.
//!
//! Fields that carry a TS domain object (a project graph, a task graph, a
//! plugin context) stay JSON here and are named by their TS type.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashMap;
use ts_rs::TS;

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
/// `every_request_type_has_one_response` keeps the keys in step with
/// `DaemonRequest`.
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use strum::VariantNames;
    use ts_rs::{Config, TS};

    const GENERATED_DIR: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/src/daemon/generated");
    const MESSAGES_DIR: &str = "message-types";
    const UPDATE_VAR: &str = "NX_UPDATE_GENERATED_TYPES";

    const NOTICE: &str = "\
// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages
";

    const IMPORTS: &str = "
import type { TaskGraph, Task } from '../../config/task-graph';
import type { FileData, ProjectGraph } from '../../config/project-graph';
import type { Hash } from '../../hasher/task-hasher';
import type {
  NxWorkspaceFiles,
  PluginGlobs,
  TaskOutputs,
  TaskRun,
  TaskTarget,
} from '../../native';
import type { AffectedTasksRequest } from '../../project-graph/affected/affected-tasks';
import type { InternedExplanation } from '../../project-graph/affected/affected-reasons';
import type { NxPluginCapabilities } from '../../project-graph/plugins/nx-plugin-capabilities';
import type { PreTasksExecutionContext } from '../../project-graph/plugins';
import type { MaybeStubbedPostTasksExecutionContext } from '../../project-graph/plugins/task-results-stub';
import type { ConfigurationSourceMaps } from '../../project-graph/utils/project-configuration/source-maps';
import type { TaskSelection } from '../../tasks-runner/run-command';
import type {
  FlushSyncGeneratorChangesResult,
  SyncGeneratorRunResult,
} from '../../utils/sync-generators';
";

    const FOOTER: &str = "
export type DaemonMessage = DaemonRequest & DaemonEnvelope;

export type DaemonRequestType = DaemonRequest['type'];

export type DaemonRequestOf<T extends DaemonRequestType> = Extract<
  DaemonRequest,
  { type: T }
>;

export type DaemonResponseOf<T extends DaemonRequestType> = DaemonResponses[T];

export type DaemonPushType = DaemonPush['type'];

export type DaemonPushOf<T extends DaemonPushType> = Extract<DaemonPush, { type: T }>;
";

    /// The shared file, and the names it declares.
    fn render_typescript() -> (String, BTreeSet<String>) {
        let config = Config::default();
        macro_rules! declared {
            ($($t:ty),* $(,)?) => {
                [$((<$t as TS>::ident(&config), <$t as TS>::decl(&config))),*]
            };
        }
        let declarations = declared![
            DaemonRequest,
            HashTasksPayload,
            SharedTaskEnvs,
            UltracacheConfigurationVersion,
            FileWatcherConfig,
            WatchProjects,
            AllProjects,
            DaemonPush,
            EmitLogLevel,
            FileWatcherChanges,
            ChangedFile,
            ChangeType,
            NxConsoleStatusResponse,
            SetNxConsolePreferenceAndInstallResponse,
            AgentStatusInfo,
            ConfigureAiAgentsStatusResponse,
            RegisteredSyncGenerators,
            SelectAffectedTasksResponse,
            ResetConfigureAiAgentsStatusResponse,
            DaemonResponses,
            DaemonEnvelope,
        ];
        let mut out = format!("{NOTICE}{IMPORTS}");
        let mut names = BTreeSet::new();
        for (name, declaration) in declarations {
            out.push_str("\nexport ");
            out.push_str(&declaration);
            out.push('\n');
            names.insert(name);
        }
        out.push_str(FOOTER);
        (out, names)
    }

    fn pascal_case(request_type: &str) -> String {
        request_type
            .split('_')
            .map(|word| {
                let lower = word.to_lowercase();
                let mut chars = lower.chars();
                chars
                    .next()
                    .map(|first| first.to_uppercase().chain(chars).collect::<String>())
                    .unwrap_or_default()
            })
            .collect()
    }

    fn message_file_name(message_type: &str) -> String {
        format!("{}.ts", message_type.to_lowercase().replace('_', "-"))
    }

    fn guard(name: &str, message_type: &str) -> String {
        format!(
            "export function is{name}(message: unknown): message is {name} {{
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === {message_type}
  );
}}
"
        )
    }

    /// One push type's constant, type and guard. `UPDATE_PROGRESS_MESSAGE`
    /// already ends in `Message`, so it is not doubled.
    fn render_push_file(push_type: &str, shared: &BTreeSet<String>) -> String {
        let pascal = pascal_case(push_type);
        let name = if pascal.ends_with("Message") {
            pascal
        } else {
            format!("{pascal}Message")
        };
        assert!(
            !shared.contains(&name),
            "{name} is declared in daemon-messages.ts and would be shadowed"
        );
        format!(
            "{NOTICE}
import type {{ DaemonPushOf }} from '../daemon-messages';

export const {push_type} = '{push_type}' as const;

export type {name} = DaemonPushOf<typeof {push_type}>;

{guard}",
            guard = guard(&name, push_type)
        )
    }

    /// One request type's constant, types and guard. A response the shared
    /// file already declares under the same name is re-exported.
    fn render_request_file(request_type: &str, shared: &BTreeSet<String>) -> String {
        let name = pascal_case(request_type);
        let request = format!("{name}Request");
        let response = format!("{name}Response");
        assert!(
            !shared.contains(&request),
            "{request} is declared in daemon-messages.ts and would be shadowed"
        );
        let reexported = shared.contains(&response);
        let imports = if reexported {
            format!(
                "import type {{ DaemonRequestOf }} from '../daemon-messages';\n\n\
                 export type {{ {response} }} from '../daemon-messages';\n"
            )
        } else {
            "import type {\n  DaemonRequestOf,\n  DaemonResponseOf,\n} from '../daemon-messages';\n"
                .to_string()
        };
        let response_alias = if reexported {
            String::new()
        } else {
            format!("\nexport type {response} = DaemonResponseOf<typeof {request_type}>;\n")
        };
        format!(
            "{NOTICE}
{imports}
export const {request_type} = '{request_type}' as const;

export type {request} = DaemonRequestOf<typeof {request_type}>;
{response_alias}
{guard}",
            guard = guard(&request, request_type)
        )
    }

    fn updating() -> bool {
        std::env::var(UPDATE_VAR).is_ok_and(|v| v == "true")
    }

    fn check_or_update(file: &str, rendered: String) {
        let path = std::path::Path::new(GENERATED_DIR).join(file);
        if updating() {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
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
        let (shared, names) = render_typescript();
        check_or_update("daemon-messages.ts", shared);

        let mut expected = BTreeSet::new();
        for request_type in DaemonRequest::VARIANTS {
            let file = message_file_name(request_type);
            check_or_update(
                &format!("{MESSAGES_DIR}/{file}"),
                render_request_file(request_type, &names),
            );
            assert!(expected.insert(file), "{request_type} shares a file name");
        }
        for push_type in DaemonPush::VARIANTS {
            let file = message_file_name(push_type);
            check_or_update(
                &format!("{MESSAGES_DIR}/{file}"),
                render_push_file(push_type, &names),
            );
            assert!(expected.insert(file), "{push_type} shares a file name");
        }

        let dir = std::path::Path::new(GENERATED_DIR).join(MESSAGES_DIR);
        for entry in std::fs::read_dir(&dir).unwrap() {
            let path = entry.unwrap().path();
            let file = path.file_name().unwrap().to_string_lossy().to_string();
            if expected.contains(&file) {
                continue;
            }
            if updating() {
                std::fs::remove_file(&path).unwrap();
            } else {
                panic!(
                    "{} has no message type. Run {UPDATE_VAR}=true cargo test -p nx daemon::messages",
                    path.display()
                );
            }
        }
    }

    /// The generated modules take their names from strum, the wire from
    /// serde; the declaration ts-rs renders carries the serde names.
    #[test]
    fn generated_names_match_the_wire_names() {
        let config = Config::default();
        let wire_names = |declaration: String| -> BTreeSet<String> {
            declaration
                .split("\"type\": \"")
                .skip(1)
                .map(|rest| rest.split('"').next().unwrap().to_string())
                .collect()
        };
        let names = |variants: &[&str]| -> BTreeSet<String> {
            variants.iter().map(|v| v.to_string()).collect()
        };

        assert_eq!(
            wire_names(DaemonRequest::decl(&config)),
            names(DaemonRequest::VARIANTS)
        );
        assert_eq!(
            wire_names(DaemonPush::decl(&config)),
            names(DaemonPush::VARIANTS)
        );
    }

    #[test]
    fn every_request_type_has_one_response() {
        let responses = serde_json::to_value(DaemonResponses::default()).unwrap();
        let keyed: BTreeSet<String> = responses.as_object().unwrap().keys().cloned().collect();
        let declared: BTreeSet<String> = DaemonRequest::VARIANTS
            .iter()
            .map(|v| v.to_string())
            .collect();

        assert_eq!(keyed, declared);
    }
}
