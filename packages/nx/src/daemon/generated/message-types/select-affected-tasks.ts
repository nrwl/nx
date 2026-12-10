// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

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
