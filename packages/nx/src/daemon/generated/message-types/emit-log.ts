// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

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
