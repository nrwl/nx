// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const GET_NX_WORKSPACE_FILES = 'GET_NX_WORKSPACE_FILES' as const;

export type GetNxWorkspaceFilesRequest = DaemonRequestOf<typeof GET_NX_WORKSPACE_FILES>;

export type GetNxWorkspaceFilesResponse = DaemonResponseOf<typeof GET_NX_WORKSPACE_FILES>;

export function isGetNxWorkspaceFilesRequest(message: unknown): message is GetNxWorkspaceFilesRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === GET_NX_WORKSPACE_FILES
  );
}
