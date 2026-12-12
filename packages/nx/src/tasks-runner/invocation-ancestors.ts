import type { Task } from '../config/task-graph';
import { workspaceRoot } from '../utils/workspace-root';
import { hashTaskOverrides } from './utils';

/**
 * A task whose command started a nested Nx process. Nested processes inherit
 * the list through `NX_INVOCATION_ANCESTORS`, outermost first.
 */
export interface InvocationAncestor {
  taskId: string;
  overridesHash: string;
  workspaceRoot: string;
}

// `app:build -> app:build --flag` is a legitimate chain that stops after one
// hop. A task already running in two ancestors has arguments that keep
// changing, so it is treated as a loop too.
const MAX_ANCESTOR_INVOCATIONS_PER_TASK = 2;

// Linux rejects a single env string over 128 KiB with E2BIG, which would fail
// every task of a large batch. A batch over this budget passes on only the
// inherited ancestors. A member that re-runs itself is still caught one hop
// later, because the nested Nx process lists that member in its own task env.
const MAX_INVOCATION_ANCESTORS_BYTES = 64 * 1024;

export function getInvocationAncestors(): InvocationAncestor[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(process.env.NX_INVOCATION_ANCESTORS ?? '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (ancestor): ancestor is InvocationAncestor =>
      typeof ancestor?.taskId === 'string' &&
      typeof ancestor.overridesHash === 'string' &&
      typeof ancestor.workspaceRoot === 'string'
  );
}

/**
 * The value of `NX_INVOCATION_ANCESTORS` for a child process that runs
 * `tasks`. A batch worker runs several tasks under one env, so each of them
 * counts as an ancestor of any Nx process it starts.
 */
export function serializeInvocationAncestors(tasks: Task[]): string {
  const inherited = getInvocationAncestors();
  const serialized = JSON.stringify([
    ...inherited,
    ...tasks.map((task) => ({
      taskId: task.id,
      overridesHash: hashTaskOverrides(task),
      workspaceRoot,
    })),
  ]);
  return Buffer.byteLength(serialized) > MAX_INVOCATION_ANCESTORS_BYTES
    ? JSON.stringify(inherited)
    : serialized;
}

/**
 * Returns the ancestor task ids when running `task` would re-enter one of its
 * own ancestor tasks in this workspace, or `null` when it would not.
 */
export function findInvocationLoop(
  task: Task,
  ancestors: InvocationAncestor[]
): string[] | null {
  const ancestorsRunningTask = ancestors.filter(
    (a) => a.taskId === task.id && a.workspaceRoot === workspaceRoot
  );
  if (ancestorsRunningTask.length === 0) return null;

  const overridesHash = hashTaskOverrides(task);
  const isLoop =
    ancestorsRunningTask.some((a) => a.overridesHash === overridesHash) ||
    ancestorsRunningTask.length >= MAX_ANCESTOR_INVOCATIONS_PER_TASK;
  return isLoop ? ancestors.map((a) => a.taskId) : null;
}
