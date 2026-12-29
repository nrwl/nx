import { scheduleProjectGraphRecomputation } from './project-graph-incremental-recomputation';
import { EMPTY_RESPONSE, type HandlerResult } from './handler-result';
import type { DaemonResponseOf } from '../message-types/messages';

export async function handleUpdateWorkspaceContext(
  createdFiles: string[],
  updatedFiles: string[],
  deletedFiles: string[]
): Promise<HandlerResult<DaemonResponseOf<'UPDATE_WORKSPACE_CONTEXT'>>> {
  scheduleProjectGraphRecomputation(createdFiles, updatedFiles, deletedFiles);

  return {
    response: EMPTY_RESPONSE,
    description: 'handleUpdateContextFiles',
  };
}
