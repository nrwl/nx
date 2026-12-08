import type { Task } from '../config/task-graph';
import {
  hasTaskInputSubscribers,
  hasTaskPidSubscribers,
  notifyTaskInputs,
  notifyTaskOutputs,
  notifyTaskPid,
  subscribeToTaskInputs,
  subscribeToTaskOutputs,
  subscribeToTaskPids,
  type HashInputs,
  type TaskInputInfo,
  type TaskOutputsUpdate,
  type TaskPidUpdate,
} from '../native';
import { getProcessMetricsService } from './process-metrics-service';

export type { TaskInputInfo, TaskOutputsUpdate, TaskPidUpdate };

export type TaskPidCallback = (update: TaskPidUpdate) => void;
export type TaskInputCallback = (taskInputInfo: TaskInputInfo) => void;
export type TaskOutputsCallback = (update: TaskOutputsUpdate) => void;

// The native orchestrator fails a task whose subscriber throws or returns a value
const silenced =
  <T>(callback: (value: T) => void) =>
  (value: T): void => {
    try {
      callback(value);
    } catch {}
  };

/**
 * Each task's pid, hash inputs and outputs, for whoever subscribes (Nx Cloud).
 * The subscribers live in Rust, where the native orchestrator's thread reaches
 * them too; a notify from JS reaches them before it returns.
 */
class TaskIOService {
  subscribeToTaskPids(callback: TaskPidCallback): void {
    subscribeToTaskPids(silenced(callback));
  }

  hasTaskPidSubscribers(): boolean {
    return hasTaskPidSubscribers();
  }

  /** Lets the hasher skip collecting inputs nobody reads */
  hasTaskInputSubscribers(): boolean {
    return hasTaskInputSubscribers();
  }

  subscribeToTaskInputs(callback: TaskInputCallback): void {
    subscribeToTaskInputs(silenced(callback));
  }

  subscribeToTaskOutputs(callback: TaskOutputsCallback): void {
    subscribeToTaskOutputs(silenced(callback));
  }

  notifyTaskInputs(taskId: string, inputs: HashInputs): void {
    notifyTaskInputs(taskId, inputs);
  }

  notifyTaskOutputs(taskId: string, outputs: string[]): void {
    notifyTaskOutputs(taskId, outputs);
  }

  notifyPidUpdate({ taskId, pid }: TaskPidUpdate): void {
    notifyTaskPid(taskId, pid);
  }
}

// Singleton
let instance: TaskIOService | null = null;

/**
 * Get or create the singleton TaskIOService instance.
 */
export function getTaskIOService(): TaskIOService {
  if (!instance) {
    instance = new TaskIOService();
  }
  return instance;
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
    getTaskIOService().notifyPidUpdate({ taskId: task.id, pid });
  }
  getProcessMetricsService().registerTaskProcess(task.id, pid);
}
