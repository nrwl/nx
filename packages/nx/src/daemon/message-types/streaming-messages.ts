import type { DaemonPush } from '../generated/daemon-messages';

export type { EmitLogLevel } from '../generated/daemon-messages';

export const UPDATE_PROGRESS_MESSAGE = 'UPDATE_PROGRESS_MESSAGE' as const;

export type UpdateProgressMessage = Extract<
  DaemonPush,
  { type: typeof UPDATE_PROGRESS_MESSAGE }
>;

export function isUpdateProgressMessage(
  message: unknown
): message is UpdateProgressMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === UPDATE_PROGRESS_MESSAGE
  );
}

export const EMIT_LOG = 'EMIT_LOG' as const;

export type EmitLogMessage = Extract<DaemonPush, { type: typeof EMIT_LOG }>;

export function isEmitLogMessage(message: unknown): message is EmitLogMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === EMIT_LOG
  );
}
