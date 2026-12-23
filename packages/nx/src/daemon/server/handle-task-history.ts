import { getTaskHistory } from '../../utils/task-history';
import type { TaskRun, TaskTarget } from '../../native-bindings';
import { EMPTY_RESPONSE, type HandlerResult } from './handler-result';
import type { DaemonResponseOf } from '../message-types/messages';

export async function handleRecordTaskRuns(
  taskRuns: TaskRun[]
): Promise<HandlerResult<DaemonResponseOf<'RECORD_TASK_RUNS'>>> {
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
): Promise<HandlerResult<DaemonResponseOf<'GET_FLAKY_TASKS'>>> {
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
): Promise<HandlerResult<DaemonResponseOf<'GET_ESTIMATED_TASK_TIMINGS'>>> {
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
