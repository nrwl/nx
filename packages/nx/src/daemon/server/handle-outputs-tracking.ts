import {
  outputsHashesMatchBatch,
  recordOutputsHashBatch,
} from './outputs-tracking';
import { EMPTY_RESPONSE, type HandlerResult } from './handler-result';
import type {
  DaemonRequestOf,
  DaemonResponseOf,
} from '../message-types/messages';

export async function handleRecordOutputsHashBatch(
  payload: DaemonRequestOf<'RECORD_OUTPUTS_HASH_BATCH'>
): Promise<HandlerResult<DaemonResponseOf<'RECORD_OUTPUTS_HASH_BATCH'>>> {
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
  payload: DaemonRequestOf<'OUTPUTS_HASHES_MATCH_BATCH'>
): Promise<HandlerResult<DaemonResponseOf<'OUTPUTS_HASHES_MATCH_BATCH'>>> {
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
