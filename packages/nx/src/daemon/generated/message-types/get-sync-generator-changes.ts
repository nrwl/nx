// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const GET_SYNC_GENERATOR_CHANGES = 'GET_SYNC_GENERATOR_CHANGES' as const;

export type GetSyncGeneratorChangesRequest = DaemonRequestOf<typeof GET_SYNC_GENERATOR_CHANGES>;

export type GetSyncGeneratorChangesResponse = DaemonResponseOf<typeof GET_SYNC_GENERATOR_CHANGES>;

export function isGetSyncGeneratorChangesRequest(message: unknown): message is GetSyncGeneratorChangesRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === GET_SYNC_GENERATOR_CHANGES
  );
}
