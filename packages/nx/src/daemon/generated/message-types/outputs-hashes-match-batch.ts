// Generated from packages/nx/src/native/daemon/messages.rs. Do not edit.
// Regenerate: NX_UPDATE_GENERATED_TYPES=true cargo test -p nx daemon::messages

import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../daemon-messages';

export const OUTPUTS_HASHES_MATCH_BATCH = 'OUTPUTS_HASHES_MATCH_BATCH' as const;

export type OutputsHashesMatchBatchRequest = DaemonRequestOf<typeof OUTPUTS_HASHES_MATCH_BATCH>;

export type OutputsHashesMatchBatchResponse = DaemonResponseOf<typeof OUTPUTS_HASHES_MATCH_BATCH>;

export function isOutputsHashesMatchBatchRequest(message: unknown): message is OutputsHashesMatchBatchRequest {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message.type === OUTPUTS_HASHES_MATCH_BATCH
  );
}
