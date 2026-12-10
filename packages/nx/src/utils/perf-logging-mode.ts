import { join } from 'path';

export interface PerfLoggingMode {
  /** Log each measure and native span as it completes. */
  enabled: boolean;
  /** Also write a `<pid>_<role>.json` report here on exit. */
  reportDir?: string;
}

/**
 * `NX_PERF_LOGGING` is `log` to log, `true` to log and write per-process
 * reports into `<workspaceData>/perf-reports`, or a directory to log and write
 * the reports there. Unset, empty, `false` and `0` are off.
 */
export function readPerfLoggingMode(
  value: string | undefined = process.env.NX_PERF_LOGGING,
  defaultReportDir: () => string = workspacePerfReportDir
): PerfLoggingMode {
  if (!value || value === 'false' || value === '0') return { enabled: false };
  if (value === 'log') return { enabled: true };
  if (value === 'true' || value === '1') {
    return { enabled: true, reportDir: defaultReportDir() };
  }
  return { enabled: true, reportDir: value };
}

function workspacePerfReportDir(): string {
  // Required lazily: cache-directory reads nx.json on load, and the CLI loads
  // this module first.
  const { workspaceDataDirectory } =
    require('./cache-directory') as typeof import('./cache-directory');
  return join(workspaceDataDirectory, 'perf-reports');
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
