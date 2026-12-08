import { workspaceRoot } from '../../utils/workspace-root';
import {
  hashMultiGlobWithWorkspaceContext,
  hashWithWorkspaceContext,
} from '../../utils/workspace-context';
import { serialized, type RequestResult } from './handler-result';

export async function handleHashGlob(
  globs: string[],
  exclude?: string[]
): Promise<RequestResult<'HASH_GLOB'>> {
  const files = await hashWithWorkspaceContext(workspaceRoot, globs, exclude);
  return {
    response: serialized(files),
    description: 'handleHashGlob',
  };
}

export async function handleHashMultiGlob(
  globs: string[][]
): Promise<RequestResult<'HASH_MULTI_GLOB'>> {
  const files = await hashMultiGlobWithWorkspaceContext(workspaceRoot, globs);
  return {
    response: serialized(files),
    description: 'handleHashMultiGlob',
  };
}
