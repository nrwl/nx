// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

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
