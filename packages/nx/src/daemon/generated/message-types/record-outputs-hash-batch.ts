// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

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
