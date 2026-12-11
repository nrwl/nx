import { getCachedRegisteredSyncGenerators } from './sync-generators';
import type { HandlerResult } from './handler-result';
import type { GetRegisteredSyncGeneratorsResponse } from '../generated/message-types/get-registered-sync-generators';

export async function handleGetRegisteredSyncGenerators(): Promise<
  HandlerResult<GetRegisteredSyncGeneratorsResponse>
> {
  const syncGenerators = await getCachedRegisteredSyncGenerators();

  return {
    response: syncGenerators,
    description: 'handleGetSyncGeneratorChanges',
  };
}
