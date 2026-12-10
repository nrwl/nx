// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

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
