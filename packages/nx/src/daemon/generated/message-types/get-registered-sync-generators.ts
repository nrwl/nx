// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const GET_REGISTERED_SYNC_GENERATORS = 'GET_REGISTERED_SYNC_GENERATORS' as const;

export type GetRegisteredSyncGeneratorsRequest = DaemonRequestOf<typeof GET_REGISTERED_SYNC_GENERATORS>;

export type GetRegisteredSyncGeneratorsResponse = DaemonResponseOf<typeof GET_REGISTERED_SYNC_GENERATORS>;

export function isGetRegisteredSyncGeneratorsRequest(message: unknown): message is GetRegisteredSyncGeneratorsRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === GET_REGISTERED_SYNC_GENERATORS
  );
}
