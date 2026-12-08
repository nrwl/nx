import { getAllFileDataInContext } from '../../utils/workspace-context';
import { workspaceRoot } from '../../utils/workspace-root';
import type { HandlerResult } from './handler-result';
import type { GetContextFileDataResponse } from '../generated/message-types/get-context-file-data';

export async function handleContextFileData(): Promise<
  HandlerResult<GetContextFileDataResponse>
> {
  const files = await getAllFileDataInContext(workspaceRoot);
  return {
    response: files,
    description: 'handleContextFileData',
  };
}
