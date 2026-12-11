import { flushSyncGeneratorChangesToDisk } from './sync-generators';
import type { HandlerResult } from './handler-result';
import type { ClearCachedSyncGeneratorChangesResponse } from '../generated/message-types/clear-cached-sync-generator-changes';

export async function handleFlushSyncGeneratorChangesToDisk(
  generators: string[]
): Promise<HandlerResult<ClearCachedSyncGeneratorChangesResponse>> {
  const result = await flushSyncGeneratorChangesToDisk(generators);

  return {
    response: result,
    description: 'handleFlushSyncGeneratorChangesToDisk',
  };
}
