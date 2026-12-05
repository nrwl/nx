import type { DaemonRequest } from './generated/daemon-messages';

export const GET_NX_WORKSPACE_FILES = 'GET_NX_WORKSPACE_FILES' as const;

export type HandleNxWorkspaceFilesMessage = Extract<
  DaemonRequest,
  { type: typeof GET_NX_WORKSPACE_FILES }
>;

export function isHandleNxWorkspaceFilesMessage(
  message: unknown
): message is HandleNxWorkspaceFilesMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === GET_NX_WORKSPACE_FILES
  );
}
