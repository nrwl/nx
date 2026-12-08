import { getNxWorkspaceFilesFromContext } from '../../utils/workspace-context';
import { workspaceRoot } from '../../utils/workspace-root';
import type { HandlerResult } from './handler-result';
import type { GetNxWorkspaceFilesResponse } from '../generated/message-types/get-nx-workspace-files';

export async function handleNxWorkspaceFiles(
  projectRootMap: Record<string, string>
): Promise<HandlerResult<GetNxWorkspaceFilesResponse>> {
  const files = await getNxWorkspaceFilesFromContext(
    workspaceRoot,
    projectRootMap
  );
  return {
    response: files,
    description: 'handleNxWorkspaceFiles',
  };
}
