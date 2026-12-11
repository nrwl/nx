import { workspaceRoot } from '../../utils/workspace-root';
import type { PluginGlobs } from '../../native';
import {
  globPluginFilesWithWorkspaceContext,
  globWithWorkspaceContext,
  multiGlobWithWorkspaceContext,
} from '../../utils/workspace-context';
import type { HandlerResult } from './handler-result';
import type { GlobResponse } from '../generated/message-types/glob';
import type { GlobPluginFilesResponse } from '../generated/message-types/glob-plugin-files';
import type { MultiGlobResponse } from '../generated/message-types/multi-glob';

export async function handleGlob(
  globs: string[],
  exclude?: string[]
): Promise<HandlerResult<GlobResponse>> {
  const files = await globWithWorkspaceContext(workspaceRoot, globs, exclude);
  return {
    response: files,
    description: 'handleGlob',
  };
}

export async function handleMultiGlob(
  globs: string[],
  exclude?: string[]
): Promise<HandlerResult<MultiGlobResponse>> {
  const files = await multiGlobWithWorkspaceContext(
    workspaceRoot,
    globs,
    exclude
  );
  return {
    response: files,
    description: 'handleMultiGlob',
  };
}

export async function handleGlobPluginFiles(
  plugins: PluginGlobs[]
): Promise<HandlerResult<GlobPluginFilesResponse>> {
  const files = await globPluginFilesWithWorkspaceContext(
    workspaceRoot,
    plugins
  );
  return {
    response: files,
    description: 'handleGlobPluginFiles',
  };
}
