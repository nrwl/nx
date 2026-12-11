import type { PreTasksExecutionContext } from '../../project-graph/plugins/public-api';
import type { MaybeStubbedPostTasksExecutionContext } from '../../project-graph/plugins/task-results-stub';
import {
  runPostTasksExecution,
  runPreTasksExecution,
  shouldRunPostTasksExecution,
} from '../../project-graph/plugins/tasks-execution-hooks';
import { EMPTY_RESPONSE, type RequestResult } from './handler-result';

export async function handleRunPreTasksExecution(
  context: PreTasksExecutionContext
): Promise<RequestResult<'PRE_TASKS_EXECUTION'>> {
  try {
    const envs = await runPreTasksExecution(context);
    return {
      response: envs,
      description: 'handleRunPreTasksExecution',
    };
  } catch (e) {
    return {
      error: e,
      description: `Error when running preTasksExecution.`,
    };
  }
}
export async function handleRunPostTasksExecution(
  context: MaybeStubbedPostTasksExecutionContext
): Promise<RequestResult<'POST_TASKS_EXECUTION'>> {
  try {
    await runPostTasksExecution(context);
    return {
      response: EMPTY_RESPONSE,
      description: 'handleRunPostTasksExecution',
    };
  } catch (e) {
    return {
      error: e,
      description: `Error when running postTasksExecution.`,
    };
  }
}
export async function handleShouldRunPostTasksExecution(): Promise<
  RequestResult<'SHOULD_RUN_POST_TASKS_EXECUTION'>
> {
  try {
    return {
      response: await shouldRunPostTasksExecution(),
      description: 'handleShouldRunPostTasksExecution',
    };
  } catch (e) {
    return {
      error: e,
      description: `Error when selecting the postTasksExecution plugins.`,
    };
  }
}
