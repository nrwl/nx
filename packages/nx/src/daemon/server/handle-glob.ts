import { workspaceRoot } from '../../utils/workspace-root';
import type { PluginGlobs } from '../../native-bindings';
import {
  globPluginFilesWithWorkspaceContext,
  globWithWorkspaceContext,
  multiGlobWithWorkspaceContext,
} from '../../utils/workspace-context';
import type { HandlerResult } from './handler-result';
import type { DaemonResponseOf } from '../message-types/messages';

export async function handleGlob(
  globs: string[],
  exclude?: string[]
): Promise<HandlerResult<DaemonResponseOf<'GLOB'>>> {
  const files = await globWithWorkspaceContext(workspaceRoot, globs, exclude);
  return {
    response: files,
    description: 'handleGlob',
  };
}

export async function handleMultiGlob(
  globs: string[],
  exclude?: string[]
): Promise<HandlerResult<DaemonResponseOf<'MULTI_GLOB'>>> {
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
): Promise<HandlerResult<DaemonResponseOf<'GLOB_PLUGIN_FILES'>>> {
  const files = await globPluginFilesWithWorkspaceContext(
    workspaceRoot,
    plugins
  );
  return {
    response: files,
    description: 'handleGlobPluginFiles',
  };
}
