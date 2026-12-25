import type { Task } from '../config/task-graph';
import { workspaceRoot } from '../utils/workspace-root';
import { hashTaskOverrides } from './utils';

/**
 * The task, or the batch of tasks, whose process started a nested Nx process.
 * Nested processes inherit the list through `NX_INVOCATION_ANCESTORS`,
 * outermost first.
 */
export interface InvocationAncestor {
  workspaceRoot: string;
  /** Overrides hash by task id. Only a batch has more than one. */
  tasks: Record<string, string>;
}

export interface InvocationLoop {
  /** A label for each ancestor, outermost first. */
  chain: string[];
  /** Whether an ancestor batch was running the task. */
  inBatch: boolean;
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
      typeof ancestor?.workspaceRoot === 'string' &&
      typeof ancestor.tasks === 'object' &&
      ancestor.tasks !== null
  );
}

/**
 * The value of `NX_INVOCATION_ANCESTORS` for a child process that runs
 * `tasks`. A batch worker runs several tasks under one env, so any of them
 * could be the one that starts a nested Nx process.
 */
export function serializeInvocationAncestors(tasks: Task[]): string {
  const inherited = getInvocationAncestors();
  const serialized = JSON.stringify([
    ...inherited,
    {
      workspaceRoot,
      tasks: Object.fromEntries(
        tasks.map((task) => [task.id, hashTaskOverrides(task)])
      ),
    },
  ]);
  return Buffer.byteLength(serialized) > MAX_INVOCATION_ANCESTORS_BYTES
    ? JSON.stringify(inherited)
    : serialized;
}

/**
 * Returns the loop when running `task` would re-enter one of its own ancestor
 * tasks in this workspace, or `null` when it would not.
 */
export function findInvocationLoop(
  task: Task,
  ancestors: InvocationAncestor[]
): InvocationLoop | null {
  const ancestorsRunningTask = ancestors.filter(
    (a) => a.workspaceRoot === workspaceRoot && task.id in a.tasks
  );
  if (ancestorsRunningTask.length === 0) return null;

  const overridesHash = hashTaskOverrides(task);
  const isLoop =
    ancestorsRunningTask.some((a) => a.tasks[task.id] === overridesHash) ||
    ancestorsRunningTask.length >= MAX_ANCESTOR_INVOCATIONS_PER_TASK;
  if (!isLoop) return null;

  return {
    chain: ancestors.map((a) => describeAncestor(a, task)),
    inBatch: ancestorsRunningTask.some((a) => Object.keys(a.tasks).length > 1),
  };
}

function describeAncestor({ tasks }: InvocationAncestor, task: Task): string {
  const ids = Object.keys(tasks);
  const id = task.id in tasks ? task.id : ids[0];
  return ids.length > 1 ? `${id} (in a batch of ${ids.length} tasks)` : id;
}
