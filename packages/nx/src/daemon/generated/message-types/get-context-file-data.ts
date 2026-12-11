// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const GET_CONTEXT_FILE_DATA = 'GET_CONTEXT_FILE_DATA' as const;

export type GetContextFileDataRequest = DaemonRequestOf<typeof GET_CONTEXT_FILE_DATA>;

export type GetContextFileDataResponse = DaemonResponseOf<typeof GET_CONTEXT_FILE_DATA>;

export function isGetContextFileDataRequest(message: unknown): message is GetContextFileDataRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === GET_CONTEXT_FILE_DATA
  );
}
