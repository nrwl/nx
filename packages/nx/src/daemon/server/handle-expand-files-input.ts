import { expandFilesInputUsingContext } from '../../utils/workspace-context';
import { workspaceRoot } from '../../utils/workspace-root';
import { HandlerResult } from './server';

export async function handleExpandFilesInput(
  globs: string[],
  projectRoots: string[]
): Promise<HandlerResult> {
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
