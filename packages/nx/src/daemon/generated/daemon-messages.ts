// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

import type {
  ChangedFile,
  DaemonEnvelope,
  DaemonPush,
  DaemonRequest,
  DaemonResponses,
} from '../../native';

export type {
  AgentStatusInfo,
  ChangedFile,
  ConfigureAiAgentsStatusResponse,
  DaemonEnvelope,
  DaemonErrorCode,
  DaemonErrorDetails,
  DaemonPush,
  DaemonRequest,
  DaemonResponses,
  FileWatcherChanges,
  FileWatcherConfig,
  NxConsoleStatusResponse,
  RegisteredSyncGenerators,
  ResetConfigureAiAgentsStatusResponse,
  SelectAffectedTasksResponse,
  SetNxConsolePreferenceAndInstallResponse,
  SharedTaskEnvs,
  UltracacheConfigurationVersion,
} from '../../native';

export type DaemonMessage = DaemonRequest & DaemonEnvelope;

export type DaemonRequestType = DaemonRequest['type'];

export type DaemonRequestOf<T extends DaemonRequestType> = Extract<
  DaemonRequest,
  { type: T }
>;

export type DaemonResponseOf<T extends DaemonRequestType> = DaemonResponses[T];

export type DaemonPushType = DaemonPush['type'];

export type DaemonPushOf<T extends DaemonPushType> = Extract<DaemonPush, { type: T }>;

export type HashTasksPayload = Omit<DaemonRequestOf<'HASH_TASKS'>, 'type'>;

export type EmitLogLevel = DaemonPushOf<'EMIT_LOG'>['level'];

export type ChangeType = ChangedFile['type'];

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Expect<T extends true> = T;

/** Fails to compile when napi's request names differ from the modules'. */
export type RequestTypesMatch = Expect<
  Same<DaemonRequestType,
  | 'PING'
  | 'REQUEST_PROJECT_GRAPH'
  | 'REQUEST_SHUTDOWN'
  | 'FORCE_SHUTDOWN'
  | 'HASH_TASKS'
  | 'HASH_TASKS_UPFRONT'
  | 'PROCESS_IN_BACKGROUND'
  | 'RECORD_OUTPUTS_HASH_BATCH'
  | 'OUTPUTS_HASHES_MATCH_BATCH'
  | 'GLOB'
  | 'MULTI_GLOB'
  | 'GLOB_PLUGIN_FILES'
  | 'GET_CONTEXT_FILE_DATA'
  | 'GET_NX_WORKSPACE_FILES'
  | 'GET_FILES_IN_DIRECTORY'
  | 'HASH_GLOB'
  | 'HASH_MULTI_GLOB'
  | 'GET_FLAKY_TASKS'
  | 'GET_ESTIMATED_TASK_TIMINGS'
  | 'RECORD_TASK_RUNS'
  | 'GET_SYNC_GENERATOR_CHANGES'
  | 'CLEAR_CACHED_SYNC_GENERATOR_CHANGES'
  | 'GET_REGISTERED_SYNC_GENERATORS'
  | 'GET_PLUGIN_CAPABILITIES'
  | 'SELECT_AFFECTED_TASKS'
  | 'UPDATE_WORKSPACE_CONTEXT'
  | 'PRE_TASKS_EXECUTION'
  | 'POST_TASKS_EXECUTION'
  | 'SHOULD_RUN_POST_TASKS_EXECUTION'
  | 'GET_NX_CONSOLE_STATUS'
  | 'SET_NX_CONSOLE_PREFERENCE_AND_INSTALL'
  | 'GET_CONFIGURE_AI_AGENTS_STATUS'
  | 'RESET_CONFIGURE_AI_AGENTS_STATUS'
  | 'REGISTER_FILE_WATCHER'
  | 'REGISTER_PROJECT_GRAPH_LISTENER'>
>;

/** Fails to compile when napi's push names differ from the modules'. */
export type PushTypesMatch = Expect<
  Same<DaemonPushType,
  | 'UPDATE_PROGRESS_MESSAGE'
  | 'EMIT_LOG'
  | 'FILE_WATCHER_REGISTERED'
  | 'FILE_WATCHER_REGISTRATION_FAILED'>
>;
