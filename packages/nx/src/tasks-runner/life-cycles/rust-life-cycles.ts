import { join, parse, resolve } from 'path';
import { performance } from 'perf_hooks';
import { customDimensions } from '../../analytics';
import { LifeCycles } from '../../native';
import { cacheDir } from '../../utils/cache-directory';
import { getDbConnection } from '../../utils/db-connection';
import { readPerfLoggingMode } from '../../utils/perf-logging-mode';
import { isTuiEnabled } from '../is-tui-enabled';
import type { Task } from '../../config/task-graph';
import type { LifeCycle, TaskResult } from '../life-cycle';
import type { TaskStatus } from '../tasks-runner';
import {
  performanceEnv,
  type PerformanceLifeCycleOptions,
  type PerformanceSummary,
} from './performance-analysis';
import {
  setActivePerformanceSource,
  type PerformanceSource,
} from './performance-life-cycle';
import { printFlakyTasksMessage } from './task-history-life-cycle';
import { TaskResultsLifeCycle } from './task-results-life-cycle';

let active: RustLifeCycles | null = null;

/** The latest command's set: the orchestrator reports to it however a runner wraps the life cycle */
export function activeRustLifeCycles(): RustLifeCycles | null {
  return active;
}

/** What the TUI summary prints once the TUI is gone */
let flakyTasksForTui: string[] = [];

export function printNativeFlakyTasksMessage() {
  printFlakyTasksMessage(flakyTasksForTui, (target) => target);
}

/**
 * What the native orchestrator runs in place of `StoreRunInformationLifeCycle`,
 * `TaskTimingsLifeCycle`, `TaskProfilingLifeCycle`, `PerformanceLifeCycle`,
 * `TaskTelemetryLifeCycle`, `TaskHistoryLifeCycle` and `TaskResultsLifeCycle`.
 * It hears of each task from the orchestrator itself. JS calls the command's
 * start and end, and `endTasks`, which, once asked to collect, keeps the
 * results Rust cannot hear; it reads the performance summary and the task results.
 */
export class RustLifeCycles implements LifeCycle, PerformanceSource {
  readonly native = new LifeCycles(
    {
      runInformationPath: join(cacheDir, 'run.json'),
      command: `${parse(process.argv[1]).name} ${process.argv.slice(2).join(' ')}`,
      verbose: process.env.NX_VERBOSE_LOGGING === 'true',
      timings: readPerfLoggingMode().enabled,
      profileFile: process.env.NX_PROFILE
        ? resolve(process.cwd(), process.env.NX_PROFILE)
        : undefined,
    },
    getDbConnection()
  );

  private collecting = false;
  // Rust hears no task before an orchestrator attaches, as when a custom
  // runner never makes one, nor after the orchestrator is disposed
  private attached = false;
  private disposed = false;
  private readonly jsResults = new TaskResultsLifeCycle();

  constructor(
    private readonly performanceOptions: PerformanceLifeCycleOptions = {}
  ) {
    setActivePerformanceSource(this);
    active = this;
  }

  attach(): LifeCycles {
    this.attached = true;
    return this.native;
  }

  /** Disposed: a late result lands in the map `getTaskResults` returned, as in JS */
  orchestratorDisposed(): void {
    this.disposed = true;
    if (active === this) {
      active = null;
    }
  }

  collectTaskResults(): void {
    this.collecting = true;
    this.native.collectTaskResults();
  }

  endTasks(results: TaskResult[]): void {
    if (this.collecting && (!this.attached || this.disposed)) {
      this.jsResults.endTasks(results);
    }
  }

  getTaskResults(tasks: Record<string, Task>): Record<string, TaskResult> {
    const results = this.jsResults.getTaskResults();
    if (this.attached) {
      for (const r of this.native.takeTaskResults()) {
        results[r.taskId] = {
          task: tasks[r.taskId],
          status: r.status as TaskStatus,
          code: r.code,
          terminalOutput: r.terminalOutput,
        };
      }
    }
    return results;
  }

  getSummary(): PerformanceSummary | null {
    return this.native.performanceSummary(
      performanceEnv(this.performanceOptions)
    );
  }

  startCommand(): void {
    this.native.startCommand();
    performance.mark('task-execution-lifecycle:start');
  }

  endCommand(): void {
    const { writes, telemetry, flakyTasks, error } = this.native.endCommand();
    for (const { text, stderr } of writes) {
      (stderr ? process.stderr : process.stdout).write(text);
    }
    if (telemetry) {
      // Telemetry's turn, as TaskTelemetryLifeCycle marked it, before history's work
      performance.mark('task-execution-lifecycle:end', {
        startTime: performance.now() - telemetry.sinceTurn,
      });
      performance.measure('task-execution', {
        start: 'task-execution-lifecycle:start',
        end: 'task-execution-lifecycle:end',
        detail: {
          track: true,
          ...(customDimensions && {
            [customDimensions.taskCount]: telemetry.taskCount,
            [customDimensions.cachedTaskCount]: telemetry.cachedTaskCount,
            [customDimensions.projectCount]: telemetry.projectCount,
          }),
        },
      });
    }
    if (flakyTasks) {
      if (isTuiEnabled()) {
        flakyTasksForTui = flakyTasks;
      } else {
        printFlakyTasksMessage(flakyTasks, (target) => target);
      }
    }
    if (error) {
      throw new Error(error);
    }
  }
}
