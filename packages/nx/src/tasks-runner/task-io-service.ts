import type { Task } from '../config/task-graph';
import {
  notifyTaskPid,
  subscribeToTaskInputs,
  subscribeToTaskOutputs,
  subscribeToTaskPids,
} from '../native';
import { getProcessMetricsService } from './process-metrics-service';

export type {
  TaskInputInfo,
  TaskOutputsUpdate,
  TaskPidUpdate,
} from '../native';

/** Nx Cloud's client requires this module by path; the subscribers live in Rust */
export function getTaskIOService() {
  return { subscribeToTaskPids, subscribeToTaskInputs, subscribeToTaskOutputs };
}

/**
 * Register a task process start with both IO and metrics services.
 * This is the standard way to notify the system that a task process has started.
 *
 * A target on `ultracache: { mode: 'off' }` reports no PID, which suppresses IO
 * tracing and therefore its report. Every other mode records — they differ in
 * what is done with the recording, not in whether it is taken. Metrics are
 * registered either way: the opt-out covers reporting, not the process
 * management that cleanup and orphan reaping depend on.
 *
 * Narrower than a whole `Task` because `run-commands` can synthesize an id for
 * a task that is not in any graph.
 */
export function registerTaskProcessStart(
  task: Pick<Task, 'id' | 'ultracache'>,
  pid: number
): void {
  if (task.ultracache?.mode !== 'off') {
    notifyTaskPid(task.id, pid);
  }
  getProcessMetricsService().registerTaskProcess(task.id, pid);
}
