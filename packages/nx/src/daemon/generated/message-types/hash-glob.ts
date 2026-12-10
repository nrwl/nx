// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const HASH_GLOB = 'HASH_GLOB' as const;

export type HashGlobRequest = DaemonRequestOf<typeof HASH_GLOB>;

export type HashGlobResponse = DaemonResponseOf<typeof HASH_GLOB>;

export function isHashGlobRequest(message: unknown): message is HashGlobRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === HASH_GLOB
  );
}
