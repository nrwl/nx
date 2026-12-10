// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const UPDATE_WORKSPACE_CONTEXT = 'UPDATE_WORKSPACE_CONTEXT' as const;

export type UpdateWorkspaceContextRequest = DaemonRequestOf<typeof UPDATE_WORKSPACE_CONTEXT>;

export type UpdateWorkspaceContextResponse = DaemonResponseOf<typeof UPDATE_WORKSPACE_CONTEXT>;

export function isUpdateWorkspaceContextRequest(message: unknown): message is UpdateWorkspaceContextRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === UPDATE_WORKSPACE_CONTEXT
  );
}
