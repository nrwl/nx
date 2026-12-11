// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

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
