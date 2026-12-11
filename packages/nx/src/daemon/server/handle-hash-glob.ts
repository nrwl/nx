import { workspaceRoot } from '../../utils/workspace-root';
import {
  hashMultiGlobWithWorkspaceContext,
  hashWithWorkspaceContext,
} from '../../utils/workspace-context';
import { serialized, type HandlerResult } from './handler-result';
import type { HashGlobResponse } from '../generated/message-types/hash-glob';
import type { HashMultiGlobResponse } from '../generated/message-types/hash-multi-glob';

export async function handleHashGlob(
  globs: string[],
  exclude?: string[]
): Promise<HandlerResult<HashGlobResponse>> {
  const files = await hashWithWorkspaceContext(workspaceRoot, globs, exclude);
  return {
    response: serialized(files),
    description: 'handleHashGlob',
  };
}

export async function handleHashMultiGlob(
  globs: string[][]
): Promise<HandlerResult<HashMultiGlobResponse>> {
  const files = await hashMultiGlobWithWorkspaceContext(workspaceRoot, globs);
  return {
    response: serialized(files),
    description: 'handleHashMultiGlob',
  };
}
