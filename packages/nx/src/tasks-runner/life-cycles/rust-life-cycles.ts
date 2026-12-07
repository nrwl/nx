import { join, parse, resolve } from 'path';
import { performance } from 'perf_hooks';
import { customDimensions } from '../../analytics';
import { NativeLifeCycles } from '../../native';
import { cacheDir } from '../../utils/cache-directory';
import { getDbConnection } from '../../utils/db-connection';
import { readPerfLoggingMode } from '../../utils/perf-logging-mode';
import { isTuiEnabled } from '../is-tui-enabled';
import type { LifeCycle } from '../life-cycle';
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

/** What the TUI summary prints once the TUI is gone */
let flakyTasksForTui: string[] = [];

export function printNativeFlakyTasksMessage() {
  printFlakyTasksMessage(flakyTasksForTui, (target) => target);
}

/**
 * What the native orchestrator runs in place of `StoreRunInformationLifeCycle`,
 * `TaskTimingsLifeCycle`, `TaskProfilingLifeCycle`, `PerformanceLifeCycle`,
 * `TaskTelemetryLifeCycle` and `TaskHistoryLifeCycle`. It hears of each task
 * from the orchestrator itself; JS calls only the command's start and end, and
 * the performance report reads its summary.
 */
export class RustLifeCycles implements LifeCycle, PerformanceSource {
  readonly native = new NativeLifeCycles(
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

  constructor(
    private readonly performanceOptions: PerformanceLifeCycleOptions = {}
  ) {
    setActivePerformanceSource(this);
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
