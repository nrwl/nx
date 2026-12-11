import { join } from 'path';

export interface PerfLoggingMode {
  /** Log each measure and native span as it completes. */
  enabled: boolean;
  /** Also write a `<pid>_<role>.json` report on exit. */
  report: boolean;
  /** Where reports go, when set to a directory rather than `true`. */
  reportDir?: string;
}

/**
 * `NX_PERF_LOGGING` is `log` to log, `true` to log and write per-process
 * reports into `<workspaceData>/perf-reports/<runId>`, or a directory to log
 * and write the reports there. Unset, empty, `false` and `0` are off.
 */
export function readPerfLoggingMode(
  value: string | undefined = process.env.NX_PERF_LOGGING
): PerfLoggingMode {
  if (!value || value === 'false' || value === '0') {
    return { enabled: false, report: false };
  }
  if (value === 'log') return { enabled: true, report: false };
  if (value === 'true' || value === '1') return { enabled: true, report: true };
  return { enabled: true, report: true, reportDir: value };
}

/**
 * Names the default report directory of this run. The first process to ask
 * sets `NX_PERF_RUN_ID`, so the processes it starts write beside it.
 */
export function getPerfRunId(env: NodeJS.ProcessEnv = process.env): string {
  env.NX_PERF_RUN_ID ||= `${new Date()
    .toISOString()
    .replace(/[:.]/g, '-')}_${process.pid}`;
  return env.NX_PERF_RUN_ID;
}

/**
 * The directory a report is written to. The default is read at call time, so
 * it sees the workspace `.env` files once the CLI has loaded them.
 */
export function getPerfReportDir(mode: PerfLoggingMode): string {
  if (mode.reportDir) return mode.reportDir;
  // Required lazily: loading cache-directory fixes the cache directory, which
  // must wait for the workspace `.env` files.
  const { workspaceDataDirectoryForWorkspace } =
    require('./cache-directory') as typeof import('./cache-directory');
  const { workspaceRoot } =
    require('./workspace-root') as typeof import('./workspace-root');
  return join(
    workspaceDataDirectoryForWorkspace(workspaceRoot),
    'perf-reports',
    getPerfRunId()
  );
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
