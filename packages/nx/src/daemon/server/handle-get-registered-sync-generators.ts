import { getCachedRegisteredSyncGenerators } from './sync-generators';
import type { HandlerResult } from './handler-result';
import type { DaemonResponseOf } from '../message-types/messages';

export async function handleGetRegisteredSyncGenerators(): Promise<
  HandlerResult<DaemonResponseOf<'GET_REGISTERED_SYNC_GENERATORS'>>
> {
  const syncGenerators = await getCachedRegisteredSyncGenerators();

  return {
    response: syncGenerators,
    description: 'handleGetSyncGeneratorChanges',
  };
}
