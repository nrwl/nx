import type { DaemonRequest } from './generated/daemon-messages';

export const GET_FLAKY_TASKS = 'GET_FLAKY_TASKS' as const;
export const GET_ESTIMATED_TASK_TIMINGS = 'GET_ESTIMATED_TASK_TIMINGS' as const;
export const RECORD_TASK_RUNS = 'RECORD_TASK_RUNS' as const;

export type HandleGetFlakyTasks = Extract<
  DaemonRequest,
  { type: typeof GET_FLAKY_TASKS }
>;
export type HandleGetEstimatedTaskTimings = Extract<
  DaemonRequest,
  { type: typeof GET_ESTIMATED_TASK_TIMINGS }
>;
export type HandleRecordTaskRunsMessage = Extract<
  DaemonRequest,
  { type: typeof RECORD_TASK_RUNS }
>;

export function isHandleGetFlakyTasksMessage(
  message: unknown
): message is HandleGetFlakyTasks {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === GET_FLAKY_TASKS
  );
}

export function isHandleGetEstimatedTaskTimings(
  message: unknown
): message is HandleGetEstimatedTaskTimings {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === GET_ESTIMATED_TASK_TIMINGS
  );
}

export function isHandleWriteTaskRunsToHistoryMessage(
  message: unknown
): message is HandleRecordTaskRunsMessage {
  return (
    typeof message === 'object' &&
    message !== null &&
    'type' in message &&
    message['type'] === RECORD_TASK_RUNS
  );
}
