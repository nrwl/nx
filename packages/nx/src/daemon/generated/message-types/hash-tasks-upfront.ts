// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const HASH_TASKS_UPFRONT = 'HASH_TASKS_UPFRONT' as const;

export type HashTasksUpfrontRequest = DaemonRequestOf<typeof HASH_TASKS_UPFRONT>;

export type HashTasksUpfrontResponse = DaemonResponseOf<typeof HASH_TASKS_UPFRONT>;

export function isHashTasksUpfrontRequest(message: unknown): message is HashTasksUpfrontRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === HASH_TASKS_UPFRONT
  );
}
