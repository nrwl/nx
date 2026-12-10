// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const POST_TASKS_EXECUTION = 'POST_TASKS_EXECUTION' as const;

export type PostTasksExecutionRequest = DaemonRequestOf<typeof POST_TASKS_EXECUTION>;

export type PostTasksExecutionResponse = DaemonResponseOf<typeof POST_TASKS_EXECUTION>;

export function isPostTasksExecutionRequest(message: unknown): message is PostTasksExecutionRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === POST_TASKS_EXECUTION
  );
}
