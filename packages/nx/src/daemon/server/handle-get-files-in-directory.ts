import { getFilesInDirectoryUsingContext } from '../../utils/workspace-context';
import { workspaceRoot } from '../../utils/workspace-root';
import type { RequestResult } from './handler-result';

export async function handleGetFilesInDirectory(
  dir: string
): Promise<RequestResult<'GET_FILES_IN_DIRECTORY'>> {
  const files = await getFilesInDirectoryUsingContext(workspaceRoot, dir);
  return {
    response: files,
    description: 'handleNxWorkspaceFiles',
  };
}
