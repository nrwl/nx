// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const GET_FILES_IN_DIRECTORY = 'GET_FILES_IN_DIRECTORY' as const;

export type GetFilesInDirectoryRequest = DaemonRequestOf<typeof GET_FILES_IN_DIRECTORY>;

export type GetFilesInDirectoryResponse = DaemonResponseOf<typeof GET_FILES_IN_DIRECTORY>;

export function isGetFilesInDirectoryRequest(message: unknown): message is GetFilesInDirectoryRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === GET_FILES_IN_DIRECTORY
  );
}
