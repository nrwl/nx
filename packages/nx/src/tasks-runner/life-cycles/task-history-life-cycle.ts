import { readNxJson } from '../../config/nx-json';
import { Task } from '../../config/task-graph';
import { IS_WASM, type TaskRun as NativeTaskRun } from '../../native';
import { isNxCloudUsed } from '../../utils/nx-cloud-utils';
import { output } from '../../utils/output';
import { serializeTarget } from '../../utils/serialize-target';
import { getTaskHistory, TaskHistory } from '../../utils/task-history';
import { isTuiEnabled } from '../is-tui-enabled';
import { LifeCycle, TaskResult } from '../life-cycle';
import { getTaskHash } from '../utils';
import { LegacyTaskHistoryLifeCycle } from './task-history-life-cycle-old';

interface TaskRun extends NativeTaskRun {
  target: Task['target'];
  cacheable: boolean;
}

let tasksHistoryLifeCycle: TaskHistoryLifeCycle | LegacyTaskHistoryLifeCycle;

export function getTasksHistoryLifeCycle():
  | TaskHistoryLifeCycle
  | LegacyTaskHistoryLifeCycle {
  if (!tasksHistoryLifeCycle) {
    tasksHistoryLifeCycle = !IS_WASM
      ? new TaskHistoryLifeCycle()
      : new LegacyTaskHistoryLifeCycle();
  }

  return tasksHistoryLifeCycle;
}

export class TaskHistoryLifeCycle implements LifeCycle {
  private startTimings: Record<string, number> = {};
  // Holds no terminalOutput: this singleton outlives every run in the
  // process, and agents complete thousands of tasks in one process.
  private pendingResults = new Map<
    string,
    Pick<TaskResult, 'task' | 'code' | 'status'>
  >();
  private taskRuns = new Map<string, TaskRun>();
  private taskHistory: TaskHistory | null = getTaskHistory();
  private flakyTasks: string[] | undefined;

  constructor() {
    if (tasksHistoryLifeCycle) {
      throw new Error(
        'TaskHistoryLifeCycle is a singleton and should not be instantiated multiple times'
      );
    }
    tasksHistoryLifeCycle = this;
  }

  startTasks(tasks: Task[]): void {
    for (let task of tasks) {
      this.startTimings[task.id] = new Date().getTime();
    }
  }

  async endTasks(taskResults: TaskResult[]) {
    for (const { task, code, status } of taskResults) {
      this.pendingResults.set(task.id, { task, code, status });
    }
  }

  async endCommand() {
    const pendingResults = Array.from(this.pendingResults.values());
    this.pendingResults.clear();

    if (!this.taskHistory) {
      return;
    }

    // Build TaskRun objects now — task.hash is guaranteed to be set by this point
    for (const { task, code, status } of pendingResults) {
      const hash = getTaskHash(task);
      this.taskRuns.set(hash, {
        hash,
        target: task.target,
        code,
        status,
        start: task.startTime ?? this.startTimings[task.id],
        end: task.endTime ?? Date.now(),
        cacheable: task.cache === true,
      });
      delete this.startTimings[task.id];
    }

    const runs = [];

    // Only check for flaky tasks among cacheable tasks
    const cacheableHashes: string[] = [];
    const iterator = this.taskRuns.entries();
    for (const [hash, run] of iterator) {
      runs.push(run);
      if (run.cacheable) {
        cacheableHashes.push(hash);
      }
    }
    await this.taskHistory.recordTaskRuns(runs);

    this.flakyTasks =
      cacheableHashes.length > 0
        ? await this.taskHistory.getFlakyTasks(cacheableHashes)
        : [];
    // Do not directly print output when using the TUI
    if (isTuiEnabled()) {
      return;
    }
    this.printFlakyTasksMessage();
  }

  printFlakyTasksMessage() {
    printFlakyTasksMessage(this.flakyTasks ?? [], (hash) => {
      const taskRun = this.taskRuns.get(hash);
      if (!taskRun) {
        throw new Error(`No task run was recorded for hash ${hash}`);
      }
      return serializeTarget(
        taskRun.target.project,
        taskRun.target.target,
        taskRun.target.configuration
      );
    });
  }
}

/** Warns of the flaky tasks; `target` names each one shown */
/** The native orchestrator's flaky tasks, for the TUI summary to print once the TUI is gone */
let nativeFlakyTasks: string[] = [];

export function setNativeFlakyTasks(targets: string[]) {
  nativeFlakyTasks = targets;
}

export function printNativeFlakyTasksMessage() {
  printFlakyTasksMessage(nativeFlakyTasks, (target) => target);
}

export function printFlakyTasksMessage<T>(
  flakyTasks: T[],
  target: (flakyTask: T) => string
) {
  if (flakyTasks.length > 0) {
    const MAX_VISIBLE_FLAKY = 5;
    const visibleFlaky =
      flakyTasks.length > MAX_VISIBLE_FLAKY + 1
        ? flakyTasks.slice(0, MAX_VISIBLE_FLAKY)
        : flakyTasks;
    const hiddenCount = flakyTasks.length - visibleFlaky.length;
    const flakyRows = visibleFlaky.map((flaky) => `  ${target(flaky)}`);
    if (hiddenCount > 0) {
      flakyRows.push(`  ${hiddenCount} more...`);
    }
    output.warn({
      title: `Nx detected ${
        flakyTasks.length === 1
          ? 'a flaky task'
          : `${flakyTasks.length} flaky tasks`
      }`,
      bodyLines: [
        ...flakyRows,
        ...(isNxCloudUsed(readNxJson())
          ? []
          : [
              '',
              `Flaky tasks can disrupt your CI pipeline. Automatically retry them with Nx Cloud. Learn more at https://nx.dev/ci/features/flaky-tasks`,
            ]),
      ],
    });
  }
}
