// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const HASH_TASKS = 'HASH_TASKS' as const;

export type HashTasksRequest = DaemonRequestOf<typeof HASH_TASKS>;

export type HashTasksResponse = DaemonResponseOf<typeof HASH_TASKS>;

export function isHashTasksRequest(message: unknown): message is HashTasksRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === HASH_TASKS
  );
}
