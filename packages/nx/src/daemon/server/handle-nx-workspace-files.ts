import { getNxWorkspaceFilesFromContext } from '../../utils/workspace-context';
import { workspaceRoot } from '../../utils/workspace-root';
import type { HandlerResult } from './handler-result';
import type { DaemonResponseOf } from '../message-types/messages';

export async function handleNxWorkspaceFiles(
  projectRootMap: Record<string, string>
): Promise<HandlerResult<DaemonResponseOf<'GET_NX_WORKSPACE_FILES'>>> {
  const files = await getNxWorkspaceFilesFromContext(
    workspaceRoot,
    projectRootMap
  );
  return {
    response: files,
    description: 'handleNxWorkspaceFiles',
  };
}
