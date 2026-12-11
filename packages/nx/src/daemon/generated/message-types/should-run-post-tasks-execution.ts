// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const SHOULD_RUN_POST_TASKS_EXECUTION = 'SHOULD_RUN_POST_TASKS_EXECUTION' as const;

export type ShouldRunPostTasksExecutionRequest = DaemonRequestOf<typeof SHOULD_RUN_POST_TASKS_EXECUTION>;

export type ShouldRunPostTasksExecutionResponse = DaemonResponseOf<typeof SHOULD_RUN_POST_TASKS_EXECUTION>;

export function isShouldRunPostTasksExecutionRequest(message: unknown): message is ShouldRunPostTasksExecutionRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === SHOULD_RUN_POST_TASKS_EXECUTION
  );
}
