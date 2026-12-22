import type { LifeCycle } from '../life-cycle';

// endCommand is left out on purpose: the run waits for it to close the TUI, so
// swallowing a failure there would hang the run.
const GUARDED_CALLBACKS = [
  'scheduleTask',
  'startTasks',
  'endTasks',
  'printTaskTerminalOutput',
  'registerRunningTask',
  'registerRunningTaskWithEmptyParser',
  'appendTaskOutput',
  'setTaskStatus',
  'setTaskReadiness',
  'setTaskTiming',
  'setEstimatedTaskTimings',
  'registerRunningBatch',
  'appendBatchOutput',
  'batchOutputAvailable',
  'setBatchStatus',
] as const satisfies (keyof LifeCycle)[];

/**
 * Replaces the synchronous progress callbacks on `lifeCycle` with ones that
 * pass a thrown error to `onError` instead of the caller. Many are called from
 * child process output handlers, where a throw ends the whole process.
 */
export function guardLifeCycleCallbacks(
  lifeCycle: LifeCycle,
  onError: (error: unknown) => void
): LifeCycle {
  const callbacks = lifeCycle as Record<
    string,
    ((...args: unknown[]) => unknown) | undefined
  >;
  for (const name of GUARDED_CALLBACKS) {
    const callback = callbacks[name];
    if (!callback) continue;
    callbacks[name] = (...args) => {
      try {
        return callback.apply(lifeCycle, args);
      } catch (e) {
        onError(e);
      }
    };
  }
  return lifeCycle;
}
