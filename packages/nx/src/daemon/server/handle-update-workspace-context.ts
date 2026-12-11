import { scheduleProjectGraphRecomputation } from './project-graph-incremental-recomputation';
import { EMPTY_RESPONSE, type HandlerResult } from './handler-result';
import type { UpdateWorkspaceContextResponse } from '../generated/message-types/update-workspace-context';

export async function handleUpdateWorkspaceContext(
  createdFiles: string[],
  updatedFiles: string[],
  deletedFiles: string[]
): Promise<HandlerResult<UpdateWorkspaceContextResponse>> {
  scheduleProjectGraphRecomputation(createdFiles, updatedFiles, deletedFiles);

  return {
    response: EMPTY_RESPONSE,
    description: 'handleUpdateContextFiles',
  };
}
