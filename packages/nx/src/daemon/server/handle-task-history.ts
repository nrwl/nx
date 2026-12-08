import { getTaskHistory } from '../../utils/task-history';
import type { TaskRun, TaskTarget } from '../../native';
import { EMPTY_RESPONSE, type RequestResult } from './handler-result';

export async function handleRecordTaskRuns(
  taskRuns: TaskRun[]
): Promise<RequestResult<'RECORD_TASK_RUNS'>> {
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
): Promise<RequestResult<'GET_FLAKY_TASKS'>> {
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
): Promise<RequestResult<'GET_ESTIMATED_TASK_TIMINGS'>> {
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
