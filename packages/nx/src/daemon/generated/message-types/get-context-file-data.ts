// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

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
