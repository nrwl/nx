import type {
  ChangedFile,
  DaemonEnvelope,
  DaemonPush,
  DaemonRequest,
  DaemonResponses,
} from '../../native-bindings';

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
} from '../../native-bindings';

export type DaemonMessage = DaemonRequest & DaemonEnvelope;

export type DaemonRequestType = DaemonRequest['type'];

export type DaemonRequestOf<T extends DaemonRequestType> = Extract<
  DaemonRequest,
  { type: T }
>;

export type DaemonResponseOf<T extends DaemonRequestType> = DaemonResponses[T];

export type DaemonPushType = DaemonPush['type'];

export type DaemonPushOf<T extends DaemonPushType> = Extract<
  DaemonPush,
  { type: T }
>;

export type HashTasksPayload = Omit<DaemonRequestOf<'HASH_TASKS'>, 'type'>;

export type EmitLogLevel = DaemonPushOf<'EMIT_LOG'>['level'];

export type ChangeType = ChangedFile['type'];

function hasType(message: unknown, type: string): boolean {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === type
  );
}

export function isDaemonRequest<T extends DaemonRequestType>(
  message: unknown,
  type: T
): message is DaemonRequestOf<T> {
  return hasType(message, type);
}

export function isDaemonPush<T extends DaemonPushType>(
  message: unknown,
  type: T
): message is DaemonPushOf<T> {
  return hasType(message, type);
}
