import type { DaemonRequest } from './generated/daemon-messages';

export type { SelectAffectedTasksResponse } from './generated/daemon-messages';

export const SELECT_AFFECTED_TASKS = 'SELECT_AFFECTED_TASKS' as const;

export type HandleSelectAffectedTasksMessage = Extract<
  DaemonRequest,
  { type: typeof SELECT_AFFECTED_TASKS }
>;

export function isHandleSelectAffectedTasksMessage(
  message: unknown
): message is HandleSelectAffectedTasksMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === SELECT_AFFECTED_TASKS
  );
}
