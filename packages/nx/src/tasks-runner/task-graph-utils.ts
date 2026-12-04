import { ProjectGraph } from '../config/project-graph';
import { Task, TaskGraph, TaskGraphEdge } from '../config/task-graph';
import { output } from '../utils/output';

/** Task graph edges, or the project ids of the command graph. */
type Edge = string | TaskGraphEdge;

function edgeId(edge: Edge): string {
  return typeof edge === 'string' ? edge : edge.id;
}

function _findCycle(
  graph: {
    dependencies: Record<string, Edge[]>;
    continuousDependencies?: Record<string, Edge[]>;
  },
  id: string,
  visited: { [taskId: string]: boolean },
  path: string[],
  onPath: Set<string>
): string[] | null {
  if (visited[id]) return null;
  visited[id] = true;

  for (const d of [
    ...graph.dependencies[id],
    ...(graph.continuousDependencies?.[id] ?? []),
  ].map(edgeId)) {
    if (onPath.has(d)) return [...path, d];
    path.push(d);
    onPath.add(d);
    const cycle = _findCycle(graph, d, visited, path, onPath);
    path.pop();
    onPath.delete(d);
    if (cycle) return cycle;
  }
  return null;
}

/**
 * This function finds a cycle in the graph.
 * @returns the first cycle found, or null if no cycle is found.
 */
export function findCycle(graph: {
  dependencies: Record<string, Edge[]>;
  continuousDependencies?: Record<string, Edge[]>;
}): string[] | null {
  const visited: Record<string, boolean> = {};
  for (const t of Object.keys(graph.dependencies)) {
    visited[t] = false;
  }

  for (const t of Object.keys(graph.dependencies)) {
    const cycle = _findCycle(graph, t, visited, [t], new Set([t]));
    if (cycle) return cycle;
  }

  return null;
}

/**
 * This function finds all cycles in the graph.
 * @returns a list of unique task ids in all cycles found, or null if no cycle is found.
 */
export function findCycles(graph: {
  dependencies: Record<string, Edge[]>;
  continuousDependencies?: Record<string, Edge[]>;
}): Set<string> | null {
  const visited: Record<string, boolean> = {};
  const cycles = new Set<string>();
  for (const t of Object.keys(graph.dependencies)) {
    visited[t] = false;
  }

  for (const t of Object.keys(graph.dependencies)) {
    const cycle = _findCycle(graph, t, visited, [t], new Set([t]));
    if (cycle) {
      cycle.forEach((t) => cycles.add(t));
    }
  }

  return cycles.size ? cycles : null;
}

/**
 * Tarjan's algorithm, iterative so deep graphs don't overflow the stack.
 * @returns the index of each node's strongly connected component.
 */
export function stronglyConnectedComponents(
  dependencies: Record<string, Edge[]>
): Map<string, number> {
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const component = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  let nextIndex = 0;
  let nextComponent = 0;

  for (const start of Object.keys(dependencies)) {
    if (index.has(start)) continue;
    const frames: { id: string; edge: number }[] = [{ id: start, edge: 0 }];
    index.set(start, nextIndex);
    low.set(start, nextIndex++);
    stack.push(start);
    onStack.add(start);

    while (frames.length) {
      const frame = frames[frames.length - 1];
      const edges = dependencies[frame.id] ?? [];
      if (frame.edge < edges.length) {
        const next = edgeId(edges[frame.edge++]);
        if (!index.has(next)) {
          index.set(next, nextIndex);
          low.set(next, nextIndex++);
          stack.push(next);
          onStack.add(next);
          frames.push({ id: next, edge: 0 });
        } else if (onStack.has(next)) {
          low.set(frame.id, Math.min(low.get(frame.id)!, index.get(next)!));
        }
        continue;
      }
      frames.pop();
      if (frames.length) {
        const parent = frames[frames.length - 1].id;
        low.set(parent, Math.min(low.get(parent)!, low.get(frame.id)!));
      }
      if (low.get(frame.id) === index.get(frame.id)) {
        let member: string;
        do {
          member = stack.pop()!;
          onStack.delete(member);
          component.set(member, nextComponent);
        } while (member !== frame.id);
        nextComponent++;
      }
    }
  }
  return component;
}

/**
 * A graph that refuses any edge closing a cycle, kept in a dynamic topological
 * order (Pearce and Kelly) so each check only searches between the two ends.
 * Cycles in the initial edges are condensed: they only block edges among their
 * own members.
 */
export class AcyclicGraph {
  private readonly component: Map<string, number>;
  /** Each component's place in the order; an edge's source comes first. */
  private readonly position: number[] = [];
  private readonly out: Set<number>[] = [];
  private readonly into: Set<number>[] = [];

  /**
   * @param nodes not in `dependencies` are placed after them in this order, so
   * edges later added from earlier nodes start out pointing forward.
   */
  constructor(dependencies: Record<string, Edge[]>, nodes: string[] = []) {
    this.component = stronglyConnectedComponents(dependencies);
    const count = new Set(this.component.values()).size;
    for (let c = 0; c < count; c++) {
      // Tarjan numbers a component after every component it depends on.
      this.position.push(count - 1 - c);
      this.out.push(new Set());
      this.into.push(new Set());
    }
    for (const [from, edges] of Object.entries(dependencies)) {
      for (const edge of edges) {
        this.link(this.node(from), this.node(edgeId(edge)));
      }
    }
    for (const id of nodes) this.node(id);
  }

  /**
   * Adds `from -> to` unless `to` already reaches `from`.
   * @returns whether the edge was added.
   */
  addEdge(from: string, to: string): boolean {
    const u = this.node(from);
    const v = this.node(to);
    if (u === v) return false;
    const { position } = this;
    if (position[u] > position[v]) {
      const forward = this.search(
        v,
        this.out,
        (c) => position[c] < position[u],
        u
      );
      if (!forward) return false;
      const backward = this.search(
        u,
        this.into,
        (c) => position[c] > position[v]
      )!;
      this.reorder([...backward], [...forward]);
    }
    this.link(u, v);
    return true;
  }

  private node(id: string): number {
    let c = this.component.get(id);
    if (c === undefined) {
      c = this.position.length;
      this.component.set(id, c);
      this.position.push(c);
      this.out.push(new Set());
      this.into.push(new Set());
    }
    return c;
  }

  private link(u: number, v: number) {
    if (u === v) return;
    this.out[u].add(v);
    this.into[v].add(u);
  }

  /**
   * @returns the components reached from `start` through `within`, or
   * undefined once one of them has an edge to `target`.
   */
  private search(
    start: number,
    edges: Set<number>[],
    within: (c: number) => boolean,
    target?: number
  ): Set<number> | undefined {
    const found = new Set([start]);
    const queue = [start];
    while (queue.length) {
      const c = queue.pop()!;
      if (target !== undefined && edges[c].has(target)) return undefined;
      for (const next of edges[c]) {
        if (!found.has(next) && within(next)) {
          found.add(next);
          queue.push(next);
        }
      }
    }
    return found;
  }

  /** Moves `backward` ahead of `forward`, reusing the places they held. */
  private reorder(backward: number[], forward: number[]) {
    const byPosition = (a: number, b: number) =>
      this.position[a] - this.position[b];
    const moved = [...backward.sort(byPosition), ...forward.sort(byPosition)];
    const places = moved.map((c) => this.position[c]).sort((a, b) => a - b);
    moved.forEach((c, i) => (this.position[c] = places[i]));
  }
}

function _makeAcyclic(
  graph: {
    dependencies: Record<string, Edge[]>;
    continuousDependencies?: Record<string, Edge[]>;
  },
  id: string,
  visited: { [taskId: string]: boolean },
  path: string[]
) {
  if (visited[id]) return;
  visited[id] = true;

  const deps = graph.dependencies[id];
  const continuousDeps = graph.continuousDependencies?.[id] ?? [];
  for (const d of [...deps, ...continuousDeps].map(edgeId)) {
    if (path.includes(d)) {
      const depsIdx = deps.findIndex((edge) => edgeId(edge) === d);
      if (depsIdx >= 0) {
        deps.splice(depsIdx, 1);
      }
      const continuousIdx = continuousDeps.findIndex(
        (edge) => edgeId(edge) === d
      );
      if (continuousIdx >= 0) {
        continuousDeps.splice(continuousIdx, 1);
      }
    } else {
      _makeAcyclic(graph, d, visited, [...path, d]);
    }
  }
  return null;
}

export function makeAcyclic(graph: {
  roots: string[];
  dependencies: Record<string, Edge[]>;
}): void {
  const visited: Record<string, boolean> = {};
  for (const t of Object.keys(graph.dependencies)) {
    visited[t] = false;
  }
  for (const t of Object.keys(graph.dependencies)) {
    _makeAcyclic(graph, t, visited, [t]);
  }
  graph.roots = Object.keys(graph.dependencies).filter(
    (t) => graph.dependencies[t].length === 0
  );
}

export function validateNoAtomizedTasks(
  taskGraph: TaskGraph,
  projectGraph: ProjectGraph
) {
  const getNonAtomizedTargetForTask = (task: Task) =>
    projectGraph.nodes[task.target.project]?.data?.targets?.[task.target.target]
      ?.metadata?.nonAtomizedTarget;

  const atomizedRootTasks = Object.values(taskGraph.tasks).filter(
    (task) => getNonAtomizedTargetForTask(task) !== undefined
  );

  if (atomizedRootTasks.length === 0) {
    return;
  }

  const nonAtomizedTasks = atomizedRootTasks
    .map((t) => `"${getNonAtomizedTargetForTask(t)}"`)
    .filter((item, index, arr) => arr.indexOf(item) === index);

  const moreInfoLines = [
    `Please enable Nx Cloud or use the slower ${nonAtomizedTasks.join(
      ','
    )} task${nonAtomizedTasks.length > 1 ? 's' : ''}.`,
    'Learn more at https://nx.dev/ci/features/split-e2e-tasks#nx-cloud-is-required-to-run-atomized-tasks',
  ];

  if (atomizedRootTasks.length === 1) {
    output.error({
      title: `The ${atomizedRootTasks[0].id} task should only be run with Nx Cloud.`,
      bodyLines: [...moreInfoLines],
    });
  } else {
    output.error({
      title: `The following tasks should only be run with Nx Cloud:`,
      bodyLines: [
        ...atomizedRootTasks.map((task) => `  - ${task.id}`),
        '',
        ...moreInfoLines,
      ],
    });
  }
  process.exit(1);
}

export function assertTaskGraphDoesNotContainInvalidTargets(
  taskGraph: TaskGraph
) {
  const nonParallelTasksThatDependOnContinuousTasks = [];
  const nonParallelContinuousTasksThatAreDependedOn = [];
  for (const task of Object.values(taskGraph.tasks)) {
    if (
      task.parallelism === false &&
      taskGraph.continuousDependencies[task.id].length > 0
    ) {
      nonParallelTasksThatDependOnContinuousTasks.push(task);
    }
    for (const { id: dependency } of taskGraph.continuousDependencies[
      task.id
    ]) {
      if (taskGraph.tasks[dependency].parallelism === false) {
        nonParallelContinuousTasksThatAreDependedOn.push(
          taskGraph.tasks[dependency]
        );
      }
    }
  }

  if (nonParallelTasksThatDependOnContinuousTasks.length > 0) {
    throw new NonParallelTaskDependsOnContinuousTasksError(
      nonParallelTasksThatDependOnContinuousTasks,
      taskGraph
    );
  }
  if (nonParallelContinuousTasksThatAreDependedOn.length > 0) {
    throw new DependingOnNonParallelContinuousTaskError(
      nonParallelContinuousTasksThatAreDependedOn,
      taskGraph
    );
  }
}

class NonParallelTaskDependsOnContinuousTasksError extends Error {
  constructor(
    public invalidTasks: Task[],
    taskGraph: TaskGraph
  ) {
    let message =
      'The following tasks do not support parallelism but depend on continuous tasks:';

    for (const task of invalidTasks) {
      message += `\n - ${task.id} -> ${taskGraph.continuousDependencies[task.id]
        .map((edge) => edge.id)
        .join(', ')}`;
    }

    super(message);
    this.name = 'NonParallelTaskDependsOnContinuousTasksError';
  }
}

class DependingOnNonParallelContinuousTaskError extends Error {
  constructor(
    public invalidTasks: Task[],
    taskGraph: TaskGraph
  ) {
    let message =
      'The following continuous tasks do not support parallelism but are depended on:';

    for (const task of invalidTasks) {
      const dependents = Object.keys(taskGraph.continuousDependencies).filter(
        (parentTaskId) =>
          taskGraph.continuousDependencies[parentTaskId].some(
            (edge) => edge.id === task.id
          )
      );

      message += `\n - ${task.id} <- ${dependents.join(', ')}`;
    }

    message +=
      '\nParallelism must be enabled for a continuous task if it is depended on, as the tasks that depend on it will run in parallel with it.';

    super(message);
    this.name = 'DependingOnNonParallelContinuousTaskError';
  }
}

export function getLeafTasks(taskGraph: TaskGraph): Set<string> {
  const reversed = reverseTaskGraph(taskGraph);
  const leafTasks = new Set<string>();
  for (const [taskId, dependencies] of Object.entries(reversed.dependencies)) {
    if (dependencies.length === 0) {
      leafTasks.add(taskId);
    }
  }

  return leafTasks;
}

function reverseTaskGraph(
  taskGraph: TaskGraph
): Pick<TaskGraph, 'tasks' | 'dependencies'> {
  const reversed = {
    tasks: taskGraph.tasks,
    dependencies: Object.fromEntries<TaskGraphEdge[]>(
      Object.entries(taskGraph.tasks).map(([taskId]) => [taskId, []])
    ),
  };
  for (const [taskId, dependencies] of Object.entries(taskGraph.dependencies)) {
    for (const { id: dependency } of dependencies) {
      reversed.dependencies[dependency].push({ id: taskId });
    }
  }
  for (const [taskId, dependencies] of Object.entries(
    taskGraph.continuousDependencies
  )) {
    for (const { id: dependency } of dependencies) {
      reversed.dependencies[dependency].push({ id: taskId });
    }
  }
  return reversed;
}

/**
 * Walk a task graph topologically, calling walkFn for each wave of roots.
 * Considers both dependencies and continuousDependencies.
 */
export async function walkTaskGraph(
  taskGraph: TaskGraph,
  walkFn: (rootTaskIds: string[]) => Promise<void>
): Promise<void> {
  const reversed = reverseTaskGraph(taskGraph);
  const inDegree: Record<string, number> = {};
  for (const id of Object.keys(taskGraph.tasks)) {
    inDegree[id] =
      (taskGraph.dependencies[id]?.length ?? 0) +
      (taskGraph.continuousDependencies?.[id]?.length ?? 0);
  }

  let currentRoots = taskGraph.roots.slice();

  while (currentRoots.length > 0) {
    await walkFn(currentRoots);

    const nextRoots: string[] = [];
    for (const id of currentRoots) {
      for (const { id: depId } of reversed.dependencies[id] ?? []) {
        inDegree[depId]--;
        if (inDegree[depId] === 0) {
          nextRoots.push(depId);
        }
      }
    }
    currentRoots = nextRoots;
  }
}
