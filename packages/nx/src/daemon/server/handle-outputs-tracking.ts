import type { DaemonRequestOf } from '../generated/daemon-messages';
import {
  outputsHashesMatchBatch,
  recordOutputsHashBatch,
} from './outputs-tracking';
import { EMPTY_RESPONSE, type HandlerResult } from './handler-result';
import type {
  OutputsHashesMatchBatchRequest,
  OutputsHashesMatchBatchResponse,
} from '../generated/message-types/outputs-hashes-match-batch';
import type {
  RecordOutputsHashBatchRequest,
  RecordOutputsHashBatchResponse,
} from '../generated/message-types/record-outputs-hash-batch';

export async function handleRecordOutputsHashBatch(
  payload: RecordOutputsHashBatchRequest
): Promise<HandlerResult<RecordOutputsHashBatchResponse>> {
  try {
    recordOutputsHashBatch(payload.data);
    return {
      description: 'recordOutputsHashBatch',
      response: EMPTY_RESPONSE,
    };
  } catch (e) {
    return {
      description: 'recordOutputsHashBatch failed',
      error: new Error(
        `Critical error when recording metadata about outputs: '${e instanceof Error ? e.message : String(e)}'.`
      ),
    };
  }
}

export async function handleOutputsHashesMatchBatch(
  payload: OutputsHashesMatchBatchRequest
): Promise<HandlerResult<OutputsHashesMatchBatchResponse>> {
  try {
    const results = outputsHashesMatchBatch(payload.data);
    return {
      response: results,
      description: 'outputsHashesMatchBatch',
    };
  } catch (e) {
    return {
      description: 'outputsHashesMatchBatch failed',
      error: new Error(
        `Critical error when verifying the contents of the outputs haven't changed: '${e instanceof Error ? e.message : String(e)}'.`
      ),
    };
  }
}
