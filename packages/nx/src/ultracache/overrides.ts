import type { ProjectGraph } from '../config/project-graph';
import type { TaskGraph } from '../config/task-graph';
import {
  getUltracacheReport,
  type UltracacheEligibilityOptions,
  type UltracacheReport,
  type UltracacheConfigurations,
  type TaskUltracacheSettings,
} from '../native';
import { readProjectsConfigurationFromProjectGraph } from '../project-graph/project-graph';
import { getExecutorForTask } from '../tasks-runner/utils';
import { logger } from '../utils/logger';
import type { UltracacheTaskDefaults } from './fetch';

/** The task can share its settings object with the cached project graph. */
export function applyUltracacheTaskDefaults(
  graph: TaskGraph,
  resolve: UltracacheTaskDefaults | undefined
): void {
  if (!resolve) return;
  for (const task of Object.values(graph.tasks)) {
    if (task.ultracache?.includeUnstableFiles !== undefined) continue;
    try {
      const includeUnstableFiles = resolve(task.target)?.includeUnstableFiles;
      if (typeof includeUnstableFiles === 'boolean') {
        task.ultracache = { ...task.ultracache, includeUnstableFiles };
      }
    } catch (e) {
      logger.verbose(
        `Skipping Nx Cloud Ultracache defaults for ${task.id}: ${e}`
      );
    }
  }
}

const customHasherMemo = new WeakMap<TaskGraph, string[]>();

/**
 * Tasks whose executor ships a custom hasher; they are never hashed from
 * their Ultracache configuration. Detected here because executors are
 * resolved in JS, by the factory's presence only — invoking it would load
 * user modules.
 */
function customHasherTaskIds(
  projectGraph: ProjectGraph,
  taskGraph: TaskGraph
): string[] {
  const memoized = customHasherMemo.get(taskGraph);
  if (memoized) {
    return memoized;
  }
  const projects =
    readProjectsConfigurationFromProjectGraph(projectGraph).projects;
  // TODO(v25): remove custom hasher support (NXC-5052).
  const ids = Object.values(taskGraph.tasks)
    .filter((task) => {
      try {
        return !!getExecutorForTask(task, projects).hasherFactory;
      } catch {
        // An unresolvable executor fails later, at execution; it is not a
        // reason to withhold its configuration here.
        return false;
      }
    })
    .map((task) => task.id);
  customHasherMemo.set(taskGraph, ids);
  return ids;
}

/**
 * Each task's Ultracache settings: all the native eligibility walk reads
 * from a task. `null`, not `undefined`: the native map drops `undefined` keys.
 */
export function getUltracacheSettings(
  taskGraph: TaskGraph
): Record<string, TaskUltracacheSettings | null> {
  return Object.fromEntries(
    Object.entries(taskGraph.tasks).map(([id, task]) => [
      id,
      task.ultracache ?? null,
    ])
  );
}

/** The eligibility walk's view of the run's tasks, as JS resolves it. */
export function ultracacheEligibilityOptions(
  projectGraph: ProjectGraph,
  taskGraph: TaskGraph
): UltracacheEligibilityOptions {
  return {
    customHasherTaskIds: customHasherTaskIds(projectGraph, taskGraph),
    continuousTaskIds: Object.values(taskGraph.tasks)
      .filter((task) => task.continuous)
      .map((task) => task.id),
  };
}

/**
 * Reports which tasks in `taskGraph` hash from `configurations` and why the rest
 * do not, with the same eligibility walk the planner uses, without building a
 * planner (no project-graph transfer). Never fetches, never throws. Feeds
 * the `--verbose` run summary and the tasks `nx affected` reports as skipped.
 */
export function buildUltracacheOverrides(
  projectGraph: ProjectGraph,
  taskGraph: TaskGraph,
  configurations: UltracacheConfigurations
): UltracacheReport {
  return getUltracacheReport(
    configurations,
    getUltracacheSettings(taskGraph),
    ultracacheEligibilityOptions(projectGraph, taskGraph)
  );
}
