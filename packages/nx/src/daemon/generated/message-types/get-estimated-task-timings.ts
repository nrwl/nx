// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const GET_ESTIMATED_TASK_TIMINGS = 'GET_ESTIMATED_TASK_TIMINGS' as const;

export type GetEstimatedTaskTimingsRequest = DaemonRequestOf<typeof GET_ESTIMATED_TASK_TIMINGS>;

export type GetEstimatedTaskTimingsResponse = DaemonResponseOf<typeof GET_ESTIMATED_TASK_TIMINGS>;

export function isGetEstimatedTaskTimingsRequest(message: unknown): message is GetEstimatedTaskTimingsRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === GET_ESTIMATED_TASK_TIMINGS
  );
}
