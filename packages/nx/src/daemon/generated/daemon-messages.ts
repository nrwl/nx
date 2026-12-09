// Generated from packages/nx/daemon-protocol. Do not edit; building the nx
// crate regenerates it.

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

export type DaemonRequest = { "type": "PING" } | { "type": "REQUEST_PROJECT_GRAPH" } | { "type": "REQUEST_SHUTDOWN" } | { "type": "FORCE_SHUTDOWN" } | { "type": "HASH_TASKS" } & HashTasksPayload | { "type": "HASH_TASKS_UPFRONT" } & HashTasksPayload | { "type": "PROCESS_IN_BACKGROUND", requirePath: string, data: any, } | { "type": "RECORD_OUTPUTS_HASH_BATCH", data: TaskOutputs[], } | { "type": "OUTPUTS_HASHES_MATCH_BATCH", data: TaskOutputs[], } | { "type": "GLOB", globs: Array<string>, exclude?: Array<string>, } | { "type": "MULTI_GLOB", globs: Array<string>, exclude?: Array<string>, } | { "type": "GLOB_PLUGIN_FILES", plugins: PluginGlobs[], } | { "type": "GET_CONTEXT_FILE_DATA" } | { "type": "GET_NX_WORKSPACE_FILES", projectRootMap: { [key in string]: string }, } | { "type": "GET_FILES_IN_DIRECTORY", dir: string, } | { "type": "HASH_GLOB", globs: Array<string>, exclude?: Array<string>, } | { "type": "HASH_MULTI_GLOB", globGroups: Array<Array<string>>, } | { "type": "GET_FLAKY_TASKS", hashes: Array<string>, } | { "type": "GET_ESTIMATED_TASK_TIMINGS", targets: TaskTarget[], } | { "type": "RECORD_TASK_RUNS", taskRuns: TaskRun[], } | { "type": "GET_SYNC_GENERATOR_CHANGES", generators: Array<string>, } | { "type": "CLEAR_CACHED_SYNC_GENERATOR_CHANGES", generators: Array<string>, } | { "type": "GET_REGISTERED_SYNC_GENERATORS" } | { "type": "GET_PLUGIN_CAPABILITIES" } | { "type": "SELECT_AFFECTED_TASKS", request: AffectedTasksRequest, } | { "type": "UPDATE_WORKSPACE_CONTEXT", createdFiles: Array<string>, updatedFiles: Array<string>, deletedFiles: Array<string>, } | { "type": "PRE_TASKS_EXECUTION", context: PreTasksExecutionContext, } | { "type": "POST_TASKS_EXECUTION", context: MaybeStubbedPostTasksExecutionContext, } | { "type": "SHOULD_RUN_POST_TASKS_EXECUTION" } | { "type": "GET_NX_CONSOLE_STATUS" } | { "type": "SET_NX_CONSOLE_PREFERENCE_AND_INSTALL", preference: boolean, } | { "type": "GET_CONFIGURE_AI_AGENTS_STATUS" } | { "type": "RESET_CONFIGURE_AI_AGENTS_STATUS" } | { "type": "REGISTER_FILE_WATCHER", config: FileWatcherConfig, registrationId?: string, } | { "type": "REGISTER_PROJECT_GRAPH_LISTENER" };

export type HashTasksPayload = { runnerOptions: any, taskEnvs: SharedTaskEnvs, tasks: Task[], taskGraph: TaskGraph, cwd: string, collectInputs?: boolean, ultracacheConfigurationsVersion?: UltracacheConfigurationVersion, };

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

export type ResetConfigureAiAgentsStatusResponse = { success: boolean, };

export type DaemonResponses = { PING: boolean, REQUEST_PROJECT_GRAPH: { projectGraph: ProjectGraph, sourceMaps: ConfigurationSourceMaps }, REQUEST_SHUTDOWN: void, FORCE_SHUTDOWN: void, HASH_TASKS: Hash[], HASH_TASKS_UPFRONT: Record<string, Hash>, PROCESS_IN_BACKGROUND: unknown, RECORD_OUTPUTS_HASH_BATCH: void, OUTPUTS_HASHES_MATCH_BATCH: Array<boolean>, GLOB: Array<string>, MULTI_GLOB: Array<Array<string>>, GLOB_PLUGIN_FILES: Array<Array<string>>, GET_CONTEXT_FILE_DATA: FileData[], GET_NX_WORKSPACE_FILES: NxWorkspaceFiles, GET_FILES_IN_DIRECTORY: Array<string>, HASH_GLOB: string, HASH_MULTI_GLOB: Array<string>, GET_FLAKY_TASKS: Array<string>, GET_ESTIMATED_TASK_TIMINGS: { [key in string]: number }, RECORD_TASK_RUNS: void, GET_SYNC_GENERATOR_CHANGES: SyncGeneratorRunResult[], CLEAR_CACHED_SYNC_GENERATOR_CHANGES: FlushSyncGeneratorChangesResult, GET_REGISTERED_SYNC_GENERATORS: RegisteredSyncGenerators, GET_PLUGIN_CAPABILITIES: NxPluginCapabilities[], SELECT_AFFECTED_TASKS: SelectAffectedTasksResponse, UPDATE_WORKSPACE_CONTEXT: void, PRE_TASKS_EXECUTION: NodeJS.ProcessEnv[], POST_TASKS_EXECUTION: void, SHOULD_RUN_POST_TASKS_EXECUTION: boolean, GET_NX_CONSOLE_STATUS: NxConsoleStatusResponse, SET_NX_CONSOLE_PREFERENCE_AND_INSTALL: SetNxConsolePreferenceAndInstallResponse, GET_CONFIGURE_AI_AGENTS_STATUS: ConfigureAiAgentsStatusResponse, RESET_CONFIGURE_AI_AGENTS_STATUS: ResetConfigureAiAgentsStatusResponse, 
/**
 * The acknowledgement, when the registration asks for one. Changes then
 * arrive as pushes.
 */
REGISTER_FILE_WATCHER: Extract<DaemonPush, { type: 'FILE_WATCHER_REGISTERED' | 'FILE_WATCHER_REGISTRATION_FAILED' }>, 
/**
 * Never answered; graph updates arrive as pushes.
 */
REGISTER_PROJECT_GRAPH_LISTENER: never, };

export type DaemonErrorCode = "DAEMON_NOT_RUNNING" | "DAEMON_VERSION_MISMATCH" | "DAEMON_MODE_MISMATCH" | "DAEMON_CONNECT_PERMISSION_DENIED" | "DAEMON_CONNECT_NOT_FOUND" | "DAEMON_CONNECT_REFUSED" | "DAEMON_CONNECT_RESET" | "DAEMON_CONNECT_FAILED" | "DAEMON_CONNECTION_CLOSED" | "DAEMON_FRAMING" | "DAEMON_DESERIALIZE" | "DAEMON_ERROR" | "DAEMON_TIMEOUT" | "DAEMON_START_REFUSED_BIND" | "DAEMON_START_FAILED" | "DAEMON_PLUGIN_WORKER_CANNOT_START" | "DAEMON_PLUGIN_CONNECTION_LOST" | "DAEMON_REGISTRATION_FAILED" | "DAEMON_IO" | "DAEMON_JSON" | "DAEMON_CALLBACK";

export type DaemonErrorDetails = { code: DaemonErrorCode, message: string, 
/**
 * The socket a connect failure was about.
 */
socketPath?: string, 
/**
 * The OS error behind a connect failure.
 */
detail?: string, 
/**
 * The end of a response that could not be read.
 */
tail?: string, };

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

export type DaemonRequestType = DaemonRequest['type'];

export type DaemonRequestOf<T extends DaemonRequestType> = Extract<
  DaemonRequest,
  { type: T }
>;

export type DaemonResponseOf<T extends DaemonRequestType> = DaemonResponses[T];

export type DaemonPushType = DaemonPush['type'];

export type DaemonPushOf<T extends DaemonPushType> = Extract<DaemonPush, { type: T }>;
