// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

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
