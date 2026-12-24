import { getCachedSyncGeneratorChanges } from './sync-generators';
import type { HandlerResult } from './handler-result';
import type { DaemonResponseOf } from '../message-types/messages';

export async function handleGetSyncGeneratorChanges(
  generators: string[]
): Promise<HandlerResult<DaemonResponseOf<'GET_SYNC_GENERATOR_CHANGES'>>> {
  const changes = await getCachedSyncGeneratorChanges(generators);

  const result = changes.map((change) =>
    'error' in change
      ? change
      : // strip out the content of the changes and any potential callback
        {
          generatorName: change.generatorName,
          changes: change.changes.map((c) => ({ ...c, content: null })),
          outOfSyncMessage: change.outOfSyncMessage,
          outOfSyncDetails: change.outOfSyncDetails,
        }
  );

  return {
    response: result,
    description: 'handleGetSyncGeneratorChanges',
  };
}
