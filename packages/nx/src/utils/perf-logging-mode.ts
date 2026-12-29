export interface PerfLoggingMode {
  /** Log each measure and native span as it completes. */
  enabled: boolean;
  /** Also write a `<pid>_<role>.json` report here on exit. */
  reportDir?: string;
}

/**
 * `NX_PERF_LOGGING` is `true` to log, or a directory to log and write
 * per-process reports into it. Unset, empty, `false` and `0` are off.
 */
export function readPerfLoggingMode(
  value: string | undefined = process.env.NX_PERF_LOGGING
): PerfLoggingMode {
  if (!value || value === 'false' || value === '0') return { enabled: false };
  if (value === 'true' || value === '1') return { enabled: true };
  return { enabled: true, reportDir: value };
}

export type ProcessRole = 'main' | 'plugin-worker' | 'task-worker' | 'daemon';

/** The role a profile report files this process under. */
export function getProcessRole(
  onDaemon: boolean,
  env: NodeJS.ProcessEnv = process.env,
  entryScript: string | undefined = process.argv[1]
): ProcessRole {
  if (onDaemon) return 'daemon';
  if (env.NX_TASK_TARGET_PROJECT) return 'task-worker';
  // The worker's socket argument is a named pipe on Windows, so go by its
  // entry script.
  if (/[\\/]plugin-worker\.[jt]s$/.test(entryScript ?? '')) {
    return 'plugin-worker';
  }
  return 'main';
}
