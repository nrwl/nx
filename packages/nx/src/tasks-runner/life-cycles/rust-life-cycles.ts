import { join, parse, resolve } from 'path';
import { NativeLifeCycles } from '../../native';
import { cacheDir } from '../../utils/cache-directory';
import { readPerfLoggingMode } from '../../utils/perf-logging-mode';
import type { LifeCycle } from '../life-cycle';

/**
 * What the native orchestrator runs in place of `StoreRunInformationLifeCycle`,
 * `TaskTimingsLifeCycle` and `TaskProfilingLifeCycle`. It hears of each task
 * from the orchestrator itself; JS calls only the command's start and end.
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
  }

  endCommand(): void {
    const { writes, error } = this.native.endCommand();
    for (const { text, stderr } of writes) {
      (stderr ? process.stderr : process.stdout).write(text);
    }
    if (error) {
      throw new Error(error);
    }
  }
}
