import type { ProjectGraph } from '../../config/project-graph';
import type { Task, TaskGraph } from '../../config/task-graph';
import {
  isDaemonProjectGraphError,
  ProjectGraphError,
} from '../../project-graph/error-types';
import { preventRecursionInGraphConstruction } from '../../project-graph/prevent-recursion';
import type { ConfigurationSourceMaps } from '../../project-graph/utils/project-configuration/source-maps';
import { pruneTaskGraph } from '../../tasks-runner/prune-task-graph';
import type { DelayedSpinner } from '../../utils/delayed-spinner';
import { handleImport } from '../../utils/handle-import';
import type {
  FileWatcherConfig,
  HashTasksPayload,
  UltracacheConfigurationVersion,
} from '../message-types/messages';
import { shareTaskEnvs } from '../message-types/task-envs';

// Task results get written back onto these task objects as the run
// progresses — hash/hashDetails/timestamps by hashing and the orchestrator,
// terminalOutput by the Nx Cloud life cycle (untyped) — so a later message
// would otherwise re-ship every earlier result.
function withoutTaskResults(
  tasks: Task[],
  taskGraph: TaskGraph
): { tasks: Task[]; taskGraph: TaskGraph } {
  const pruned = pruneTaskGraph(taskGraph);
  return { tasks: tasks.map((t) => pruned.tasks[t.id]), taskGraph: pruned };
}

/** What `HASH_TASKS` and `HASH_TASKS_UPFRONT` send. */
export function hashTasksPayload(
  runnerOptions: any,
  tasks: Task[],
  taskGraph: TaskGraph,
  perTaskEnvs: Record<string, NodeJS.ProcessEnv>,
  cwd: string,
  collectInputs?: boolean,
  ultracacheConfigurationsVersion?: UltracacheConfigurationVersion
): HashTasksPayload {
  return {
    runnerOptions,
    taskEnvs: shareTaskEnvs(perTaskEnvs) as HashTasksPayload['taskEnvs'],
    ...withoutTaskResults(tasks, taskGraph),
    cwd,
    collectInputs,
    // An External cannot cross the socket: the version names the stored set
    // to hash from. Absent means native hashing.
    ultracacheConfigurationsVersion,
  };
}

/** Shows the daemon's streamed graph and selection progress while waiting. */
export async function withGraphSpinner<T>(
  send: (spinner: DelayedSpinner) => Promise<T>
): Promise<T> {
  const { DelayedSpinner } = await handleImport<
    typeof import('../../utils/delayed-spinner')
  >('../../utils/delayed-spinner.js', __dirname);
  const spinner = new DelayedSpinner(
    'Calculating the project graph on the Nx Daemon'
  );
  try {
    return await send(spinner);
  } finally {
    spinner.cleanup();
  }
}

/** Fetches the graph, turning the daemon's graph error into `ProjectGraphError`. */
export async function projectGraphFromDaemon(
  fetch: () => Promise<{
    projectGraph: ProjectGraph;
    sourceMaps: ConfigurationSourceMaps;
  }>
): Promise<{
  projectGraph: ProjectGraph;
  sourceMaps: ConfigurationSourceMaps;
}> {
  preventRecursionInGraphConstruction();
  try {
    const { projectGraph, sourceMaps } = await fetch();
    return { projectGraph, sourceMaps };
  } catch (e) {
    throw asProjectGraphError(e);
  }
}

/** The daemon's graph error as a `ProjectGraphError`; any other error as is. */
export function asProjectGraphError(e: unknown): unknown {
  return isDaemonProjectGraphError(e)
    ? ProjectGraphError.fromDaemonProjectGraphError(e)
    : e;
}

/**
 * A file watcher needs a graph to map changes to projects; a partial one is
 * enough when the config allows it.
 */
export async function ensureGraphForWatcher(
  config: FileWatcherConfig,
  getGraph: () => Promise<unknown>
): Promise<void> {
  try {
    await getGraph();
  } catch (e) {
    if (!(config.allowPartialGraph && e instanceof ProjectGraphError)) {
      throw e;
    }
  }
}

export async function registerDaemonProcessWithMetricsService(
  daemonPid: number | null | undefined
) {
  if (!daemonPid) {
    return;
  }
  try {
    const { getProcessMetricsService } = await handleImport(
      '../../tasks-runner/process-metrics-service.js',
      __dirname
    );
    getProcessMetricsService().registerDaemonProcess(daemonPid);
  } catch {
    // don't error, this is a secondary concern that should not break task execution
  }
}
