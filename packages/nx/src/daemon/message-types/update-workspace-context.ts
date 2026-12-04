import type { DaemonRequest } from './generated/daemon-messages';

export const UPDATE_WORKSPACE_CONTEXT = 'UPDATE_WORKSPACE_CONTEXT' as const;

export type HandleUpdateWorkspaceContextMessage = Extract<
  DaemonRequest,
  { type: typeof UPDATE_WORKSPACE_CONTEXT }
>;

export function isHandleUpdateWorkspaceContextMessage(
  message: unknown
): message is HandleUpdateWorkspaceContextMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === UPDATE_WORKSPACE_CONTEXT
  );
}
