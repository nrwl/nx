import { flushSyncGeneratorChangesToDisk } from './sync-generators';
import type { HandlerResult } from './handler-result';
import type { DaemonResponseOf } from '../message-types/messages';

export async function handleFlushSyncGeneratorChangesToDisk(
  generators: string[]
): Promise<
  HandlerResult<DaemonResponseOf<'CLEAR_CACHED_SYNC_GENERATOR_CHANGES'>>
> {
  const result = await flushSyncGeneratorChangesToDisk(generators);

  return {
    response: result,
    description: 'handleFlushSyncGeneratorChangesToDisk',
  };
}
