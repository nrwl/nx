// Generated from packages/nx/daemon-protocol. Do not edit; building the nx
// crate regenerates it.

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
