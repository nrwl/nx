// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const RECORD_TASK_RUNS = 'RECORD_TASK_RUNS' as const;

export type RecordTaskRunsRequest = DaemonRequestOf<typeof RECORD_TASK_RUNS>;

export type RecordTaskRunsResponse = DaemonResponseOf<typeof RECORD_TASK_RUNS>;

export function isRecordTaskRunsRequest(message: unknown): message is RecordTaskRunsRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === RECORD_TASK_RUNS
  );
}
