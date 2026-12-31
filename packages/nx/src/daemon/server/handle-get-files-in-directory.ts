import { getFilesInDirectoryUsingContext } from '../../utils/workspace-context';
import { workspaceRoot } from '../../utils/workspace-root';
import type { HandlerResult } from './handler-result';
import type { DaemonResponseOf } from '../message-types/messages';

export async function handleGetFilesInDirectory(
  dir: string
): Promise<HandlerResult<DaemonResponseOf<'GET_FILES_IN_DIRECTORY'>>> {
  const files = await getFilesInDirectoryUsingContext(workspaceRoot, dir);
  return {
    response: files,
    description: 'handleNxWorkspaceFiles',
  };
}
