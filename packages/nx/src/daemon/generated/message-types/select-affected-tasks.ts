// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type { DaemonRequestOf } from '../daemon-messages';

export type { SelectAffectedTasksResponse } from '../daemon-messages';

export const SELECT_AFFECTED_TASKS = 'SELECT_AFFECTED_TASKS' as const;

export type SelectAffectedTasksRequest = DaemonRequestOf<typeof SELECT_AFFECTED_TASKS>;

export function isSelectAffectedTasksRequest(message: unknown): message is SelectAffectedTasksRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === SELECT_AFFECTED_TASKS
  );
}
