import type { DaemonRequest } from '../message-types/generated/daemon-messages';
import { HandlerResult } from './server';
import {
  outputsHashesMatchBatch,
  recordOutputsHashBatch,
} from './outputs-tracking';

export async function handleRecordOutputsHashBatch(
  payload: Extract<DaemonRequest, { type: 'RECORD_OUTPUTS_HASH_BATCH' }>
): Promise<HandlerResult> {
  try {
    recordOutputsHashBatch(payload.data);
    return {
      description: 'recordOutputsHashBatch',
      response: '{}',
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
  payload: Extract<DaemonRequest, { type: 'OUTPUTS_HASHES_MATCH_BATCH' }>
): Promise<HandlerResult> {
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
