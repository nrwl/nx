import { join, parse, resolve } from 'path';
import { performance } from 'perf_hooks';
import { customDimensions } from '../../analytics';
import { NativeLifeCycles } from '../../native';
import { cacheDir } from '../../utils/cache-directory';
import { readPerfLoggingMode } from '../../utils/perf-logging-mode';
import type { LifeCycle } from '../life-cycle';

/**
 * What the native orchestrator runs in place of `StoreRunInformationLifeCycle`,
 * `TaskTimingsLifeCycle`, `TaskProfilingLifeCycle` and `TaskTelemetryLifeCycle`.
 * It hears of each task from the orchestrator itself; JS calls only the
 * command's start and end.
 */
export class RustLifeCycles implements LifeCycle {
  readonly native = new NativeLifeCycles({
    runInformationPath: join(cacheDir, 'run.json'),
    command: `${parse(process.argv[1]).name} ${process.argv.slice(2).join(' ')}`,
    verbose: process.env.NX_VERBOSE_LOGGING === 'true',
    timings: readPerfLoggingMode().enabled,
    profileFile: process.env.NX_PROFILE
      ? resolve(process.cwd(), process.env.NX_PROFILE)
      : undefined,
  });

  startCommand(): void {
    this.native.startCommand();
    performance.mark('task-execution-lifecycle:start');
  }

  endCommand(): void {
    const { writes, telemetry, error } = this.native.endCommand();
    for (const { text, stderr } of writes) {
      (stderr ? process.stderr : process.stdout).write(text);
    }
    if (telemetry) {
      performance.mark('task-execution-lifecycle:end');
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
    if (error) {
      throw new Error(error);
    }
  }
}
