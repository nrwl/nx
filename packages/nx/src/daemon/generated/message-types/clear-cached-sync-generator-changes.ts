// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const CLEAR_CACHED_SYNC_GENERATOR_CHANGES = 'CLEAR_CACHED_SYNC_GENERATOR_CHANGES' as const;

export type ClearCachedSyncGeneratorChangesRequest = DaemonRequestOf<typeof CLEAR_CACHED_SYNC_GENERATOR_CHANGES>;

export type ClearCachedSyncGeneratorChangesResponse = DaemonResponseOf<typeof CLEAR_CACHED_SYNC_GENERATOR_CHANGES>;

export function isClearCachedSyncGeneratorChangesRequest(message: unknown): message is ClearCachedSyncGeneratorChangesRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === CLEAR_CACHED_SYNC_GENERATOR_CHANGES
  );
}
