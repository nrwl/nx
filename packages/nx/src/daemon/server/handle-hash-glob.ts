import { workspaceRoot } from '../../utils/workspace-root';
import {
  hashMultiGlobWithWorkspaceContext,
  hashWithWorkspaceContext,
} from '../../utils/workspace-context';
import { serialized, type HandlerResult } from './handler-result';
import type { DaemonResponseOf } from '../message-types/messages';

export async function handleHashGlob(
  globs: string[],
  exclude?: string[]
): Promise<HandlerResult<DaemonResponseOf<'HASH_GLOB'>>> {
  const files = await hashWithWorkspaceContext(workspaceRoot, globs, exclude);
  return {
    response: serialized(files),
    description: 'handleHashGlob',
  };
}

export async function handleHashMultiGlob(
  globs: string[][]
): Promise<HandlerResult<DaemonResponseOf<'HASH_MULTI_GLOB'>>> {
  const files = await hashMultiGlobWithWorkspaceContext(workspaceRoot, globs);
  return {
    response: serialized(files),
    description: 'handleHashMultiGlob',
  };
}
