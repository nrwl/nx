import { flushSyncGeneratorChangesToDisk } from './sync-generators';
import type { RequestResult } from './handler-result';

export async function handleFlushSyncGeneratorChangesToDisk(
  generators: string[]
): Promise<RequestResult<'CLEAR_CACHED_SYNC_GENERATOR_CHANGES'>> {
  const result = await flushSyncGeneratorChangesToDisk(generators);

  return {
    response: result,
    description: 'handleFlushSyncGeneratorChangesToDisk',
  };
}
