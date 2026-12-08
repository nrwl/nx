// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const GET_FLAKY_TASKS = 'GET_FLAKY_TASKS' as const;

export type GetFlakyTasksRequest = DaemonRequestOf<typeof GET_FLAKY_TASKS>;

export type GetFlakyTasksResponse = DaemonResponseOf<typeof GET_FLAKY_TASKS>;

export function isGetFlakyTasksRequest(message: unknown): message is GetFlakyTasksRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === GET_FLAKY_TASKS
  );
}
