// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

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
