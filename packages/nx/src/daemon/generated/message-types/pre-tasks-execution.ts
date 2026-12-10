// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const PRE_TASKS_EXECUTION = 'PRE_TASKS_EXECUTION' as const;

export type PreTasksExecutionRequest = DaemonRequestOf<typeof PRE_TASKS_EXECUTION>;

export type PreTasksExecutionResponse = DaemonResponseOf<typeof PRE_TASKS_EXECUTION>;

export function isPreTasksExecutionRequest(message: unknown): message is PreTasksExecutionRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === PRE_TASKS_EXECUTION
  );
}
