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

export type DaemonRequest = { "type": "PING" } | { "type": "REQUEST_PROJECT_GRAPH" } | { "type": "REQUEST_SHUTDOWN" } | { "type": "FORCE_SHUTDOWN" } | { "type": "HASH_TASKS" } & HashTasksRequest | { "type": "HASH_TASKS_UPFRONT" } & HashTasksRequest | { "type": "PROCESS_IN_BACKGROUND", requirePath: string, data: any, } | { "type": "RECORD_OUTPUTS_HASH_BATCH", data: TaskOutputs[], } | { "type": "OUTPUTS_HASHES_MATCH_BATCH", data: TaskOutputs[], } | { "type": "GLOB", globs: Array<string>, exclude?: Array<string>, } | { "type": "MULTI_GLOB", globs: Array<string>, exclude?: Array<string>, } | { "type": "GLOB_PLUGIN_FILES", plugins: PluginGlobs[], } | { "type": "GET_CONTEXT_FILE_DATA" } | { "type": "GET_NX_WORKSPACE_FILES", projectRootMap: { [key in string]: string }, } | { "type": "GET_FILES_IN_DIRECTORY", dir: string, } | { "type": "HASH_GLOB", globs: Array<string>, exclude?: Array<string>, } | { "type": "HASH_MULTI_GLOB", globGroups: Array<Array<string>>, } | { "type": "GET_FLAKY_TASKS", hashes: Array<string>, } | { "type": "GET_ESTIMATED_TASK_TIMINGS", targets: TaskTarget[], } | { "type": "RECORD_TASK_RUNS", taskRuns: TaskRun[], } | { "type": "GET_SYNC_GENERATOR_CHANGES", generators: Array<string>, } | { "type": "CLEAR_CACHED_SYNC_GENERATOR_CHANGES", generators: Array<string>, } | { "type": "GET_REGISTERED_SYNC_GENERATORS" } | { "type": "GET_PLUGIN_CAPABILITIES" } | { "type": "SELECT_AFFECTED_TASKS", request: AffectedTasksRequest, } | { "type": "UPDATE_WORKSPACE_CONTEXT", createdFiles: Array<string>, updatedFiles: Array<string>, deletedFiles: Array<string>, } | { "type": "PRE_TASKS_EXECUTION", context: PreTasksExecutionContext, } | { "type": "POST_TASKS_EXECUTION", context: MaybeStubbedPostTasksExecutionContext, } | { "type": "SHOULD_RUN_POST_TASKS_EXECUTION" } | { "type": "GET_NX_CONSOLE_STATUS" } | { "type": "SET_NX_CONSOLE_PREFERENCE_AND_INSTALL", preference: boolean, } | { "type": "GET_CONFIGURE_AI_AGENTS_STATUS" } | { "type": "RESET_CONFIGURE_AI_AGENTS_STATUS" } | { "type": "REGISTER_FILE_WATCHER", config: FileWatcherConfig, registrationId?: string, } | { "type": "REGISTER_PROJECT_GRAPH_LISTENER" };

export type HashTasksRequest = { runnerOptions: any, taskEnvs: SharedTaskEnvs, tasks: Task[], taskGraph: TaskGraph, cwd: string, collectInputs?: boolean, ultracacheConfigurationsVersion?: UltracacheConfigurationVersion, };

export type SharedTaskEnvs = { envs: Array<{ [key in string]: string }>, envIndexByTask: { [key in string]: number }, };

export type UltracacheConfigurationVersion = { commit: string, fetchedAt: number, };

export type FileWatcherConfig = { watchProjects: WatchProjects, includeGlobalWorkspaceFiles?: boolean, includeDependencies?: boolean, allowPartialGraph?: boolean, includeFiles?: Array<string>, excludeFiles?: Array<string>, };

export type WatchProjects = AllProjects | Array<string>;

export type AllProjects = "all";

export type DaemonPush = { "type": "UPDATE_PROGRESS_MESSAGE", message: string, } | { "type": "EMIT_LOG", level: EmitLogLevel, message: string, } | { "type": "FILE_WATCHER_REGISTERED", registrationId: string, } | { "type": "FILE_WATCHER_REGISTRATION_FAILED", registrationId: string, message: string, };

export type EmitLogLevel = "log" | "warn" | "error";

export type FileWatcherChanges = { changedProjects: Array<string>, changedFiles: Array<ChangedFile>, };

export type ChangedFile = { path: string, type: ChangeType, };

export type ChangeType = "create" | "update" | "delete";

export type NxConsoleStatusResponse = { shouldPrompt: boolean, };

export type SetNxConsolePreferenceAndInstallResponse = { installed: boolean, };

export type AgentStatusInfo = { name: string, displayName: string, };

export type ConfigureAiAgentsStatusResponse = { fullyConfiguredAgents: Array<AgentStatusInfo>, outdatedAgents: Array<AgentStatusInfo>, partiallyConfiguredAgents: Array<AgentStatusInfo>, nonConfiguredAgents: Array<AgentStatusInfo>, };

export type RegisteredSyncGenerators = { globalGenerators: Array<string>, taskGenerators: Array<string>, };

export type SelectAffectedTasksResponse = { projectGraph: ProjectGraph, affectedTaskIds: Array<string>, taskGraph: TaskGraph, taskSelection: TaskSelection, explanation?: InternedExplanation, };

export type DaemonEnvelope = { 
/**
 * The sender's workspace root. The daemon refuses a message from another
 * workspace; an unstamped message is accepted.
 */
workspaceRoot?: string, 
/**
 * The client environment, sent on a client's first message.
 */
env?: { [key in string]: string }, };

export type DaemonMessage = DaemonRequest & DaemonEnvelope;
