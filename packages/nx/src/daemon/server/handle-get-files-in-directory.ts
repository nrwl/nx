import { getFilesInDirectoryUsingContext } from '../../utils/workspace-context';
import { workspaceRoot } from '../../utils/workspace-root';
import type { HandlerResult } from './handler-result';
import type { GetFilesInDirectoryResponse } from '../generated/message-types/get-files-in-directory';

export async function handleGetFilesInDirectory(
  dir: string
): Promise<HandlerResult<GetFilesInDirectoryResponse>> {
  const files = await getFilesInDirectoryUsingContext(workspaceRoot, dir);
  return {
    response: files,
    description: 'handleNxWorkspaceFiles',
  };
}
