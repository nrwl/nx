// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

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
