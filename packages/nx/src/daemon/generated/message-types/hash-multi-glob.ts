// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const HASH_MULTI_GLOB = 'HASH_MULTI_GLOB' as const;

export type HashMultiGlobRequest = DaemonRequestOf<typeof HASH_MULTI_GLOB>;

export type HashMultiGlobResponse = DaemonResponseOf<typeof HASH_MULTI_GLOB>;

export function isHashMultiGlobRequest(message: unknown): message is HashMultiGlobRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === HASH_MULTI_GLOB
  );
}
