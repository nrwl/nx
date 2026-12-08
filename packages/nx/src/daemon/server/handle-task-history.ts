import { getTaskHistory } from '../../utils/task-history';
import type { TaskRun, TaskTarget } from '../../native';
import { EMPTY_RESPONSE, type HandlerResult } from './handler-result';
import type { GetEstimatedTaskTimingsResponse } from '../generated/message-types/get-estimated-task-timings';
import type { GetFlakyTasksResponse } from '../generated/message-types/get-flaky-tasks';
import type { RecordTaskRunsResponse } from '../generated/message-types/record-task-runs';

export async function handleRecordTaskRuns(
  taskRuns: TaskRun[]
): Promise<HandlerResult<RecordTaskRunsResponse>> {
  const taskHistory = getTaskHistory();
  if (!taskHistory) {
    throw new Error('Task history is not available');
  }
  await taskHistory.recordTaskRuns(taskRuns);
  return {
    response: EMPTY_RESPONSE,
    description: 'handleRecordTaskRuns',
  };
}

export async function handleGetFlakyTasks(
  hashes: string[]
): Promise<HandlerResult<GetFlakyTasksResponse>> {
  const taskHistory = getTaskHistory();
  if (!taskHistory) {
    throw new Error('Task history is not available');
  }
  const history = await taskHistory.getFlakyTasks(hashes);
  return {
    response: history,
    description: 'handleGetFlakyTasks',
  };
}

export async function handleGetEstimatedTaskTimings(
  targets: TaskTarget[]
): Promise<HandlerResult<GetEstimatedTaskTimingsResponse>> {
  const taskHistory = getTaskHistory();
  if (!taskHistory) {
    throw new Error('Task history is not available');
  }
  const history = await taskHistory.getEstimatedTaskTimings(targets);
  return {
    response: history,
    description: 'handleGetEstimatedTaskTimings',
  };
}
