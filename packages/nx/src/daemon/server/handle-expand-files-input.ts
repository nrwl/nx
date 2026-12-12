import { expandFilesInputUsingContext } from '../../utils/workspace-context';
import { workspaceRoot } from '../../utils/workspace-root';
import type { HandlerResult } from './handler-result';
import type { DaemonResponseOf } from '../message-types/messages';

export async function handleExpandFilesInput(
  globs: string[],
  projectRoots: string[]
): Promise<HandlerResult<DaemonResponseOf<'EXPAND_FILES_INPUT'>>> {
  const files = await expandFilesInputUsingContext(
    workspaceRoot,
    globs,
    projectRoots
  );
  return {
    response: files,
    description: 'handleExpandFilesInput',
  };
}
