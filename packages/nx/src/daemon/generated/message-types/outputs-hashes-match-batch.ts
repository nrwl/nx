// Generated from packages/nx/src/native/crates/daemon-protocol. Do not edit;
// building the nx crate regenerates it.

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
