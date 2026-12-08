import { getAllFileDataInContext } from '../../utils/workspace-context';
import { workspaceRoot } from '../../utils/workspace-root';
import type { RequestResult } from './handler-result';

export async function handleContextFileData(): Promise<
  RequestResult<'GET_CONTEXT_FILE_DATA'>
> {
  const files = await getAllFileDataInContext(workspaceRoot);
  return {
    response: files,
    description: 'handleContextFileData',
  };
}
