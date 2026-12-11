// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const PING = 'PING' as const;

export type PingRequest = DaemonRequestOf<typeof PING>;

export type PingResponse = DaemonResponseOf<typeof PING>;

export function isPingRequest(message: unknown): message is PingRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === PING
  );
}
