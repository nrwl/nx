import { getAllFileDataInContext } from '../../utils/workspace-context';
import { workspaceRoot } from '../../utils/workspace-root';
import type { HandlerResult } from './handler-result';
import type { DaemonResponseOf } from '../message-types/messages';

export async function handleContextFileData(): Promise<
  HandlerResult<DaemonResponseOf<'GET_CONTEXT_FILE_DATA'>>
> {
  const files = await getAllFileDataInContext(workspaceRoot);
  return {
    response: files,
    description: 'handleContextFileData',
  };
}
