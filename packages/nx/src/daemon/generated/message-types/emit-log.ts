// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type { DaemonPushOf } from '../daemon-messages';

export const EMIT_LOG = 'EMIT_LOG' as const;

export type EmitLogMessage = DaemonPushOf<typeof EMIT_LOG>;

export function isEmitLogMessage(message: unknown): message is EmitLogMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === EMIT_LOG
  );
}
