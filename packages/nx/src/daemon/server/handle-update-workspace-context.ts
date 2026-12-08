import { scheduleProjectGraphRecomputation } from './project-graph-incremental-recomputation';
import { EMPTY_RESPONSE, type RequestResult } from './handler-result';

export async function handleUpdateWorkspaceContext(
  createdFiles: string[],
  updatedFiles: string[],
  deletedFiles: string[]
): Promise<RequestResult<'UPDATE_WORKSPACE_CONTEXT'>> {
  scheduleProjectGraphRecomputation(createdFiles, updatedFiles, deletedFiles);

  return {
    response: EMPTY_RESPONSE,
    description: 'handleUpdateContextFiles',
  };
}
