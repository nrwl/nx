import type { PreTasksExecutionContext } from '../../project-graph/plugins/public-api';
import type { MaybeStubbedPostTasksExecutionContext } from '../../project-graph/plugins/task-results-stub';
import {
  runPostTasksExecution,
  runPreTasksExecution,
  shouldRunPostTasksExecution,
} from '../../project-graph/plugins/tasks-execution-hooks';
import { EMPTY_RESPONSE, type HandlerResult } from './handler-result';
import type { DaemonResponseOf } from '../message-types/messages';

export async function handleRunPreTasksExecution(
  context: PreTasksExecutionContext
): Promise<HandlerResult<DaemonResponseOf<'PRE_TASKS_EXECUTION'>>> {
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
): Promise<HandlerResult<DaemonResponseOf<'POST_TASKS_EXECUTION'>>> {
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
  HandlerResult<DaemonResponseOf<'SHOULD_RUN_POST_TASKS_EXECUTION'>>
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
