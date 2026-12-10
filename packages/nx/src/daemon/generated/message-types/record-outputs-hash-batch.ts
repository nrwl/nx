// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const RECORD_OUTPUTS_HASH_BATCH = 'RECORD_OUTPUTS_HASH_BATCH' as const;

export type RecordOutputsHashBatchRequest = DaemonRequestOf<typeof RECORD_OUTPUTS_HASH_BATCH>;

export type RecordOutputsHashBatchResponse = DaemonResponseOf<typeof RECORD_OUTPUTS_HASH_BATCH>;

export function isRecordOutputsHashBatchRequest(message: unknown): message is RecordOutputsHashBatchRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === RECORD_OUTPUTS_HASH_BATCH
  );
}
