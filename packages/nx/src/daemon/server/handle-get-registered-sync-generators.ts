import { getCachedRegisteredSyncGenerators } from './sync-generators';
import type { RequestResult } from './handler-result';

export async function handleGetRegisteredSyncGenerators(): Promise<
  RequestResult<'GET_REGISTERED_SYNC_GENERATORS'>
> {
  const syncGenerators = await getCachedRegisteredSyncGenerators();

  return {
    response: syncGenerators,
    description: 'handleGetSyncGeneratorChanges',
  };
}
