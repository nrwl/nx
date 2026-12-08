import { getNxWorkspaceFilesFromContext } from '../../utils/workspace-context';
import { workspaceRoot } from '../../utils/workspace-root';
import type { RequestResult } from './handler-result';

export async function handleNxWorkspaceFiles(
  projectRootMap: Record<string, string>
): Promise<RequestResult<'GET_NX_WORKSPACE_FILES'>> {
  const files = await getNxWorkspaceFilesFromContext(
    workspaceRoot,
    projectRootMap
  );
  return {
    response: files,
    description: 'handleNxWorkspaceFiles',
  };
}
