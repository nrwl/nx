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
  const ids: string[] = [];
  const low: number[] = [];
  const onStack: boolean[] = [];
  const stack: number[] = [];
  const component = new Map<string, number>();
  let nextComponent = 0;

  const visit = (id: string) => {
    const i = ids.length;
    index.set(id, i);
    ids.push(id);
    low.push(i);
    onStack.push(true);
    stack.push(i);
    return { i, edges: dependencies[id] ?? [], next: 0 };
  };

  for (const start of Object.keys(dependencies)) {
    if (index.has(start)) continue;
    const frames = [visit(start)];
    while (frames.length) {
      const frame = frames[frames.length - 1];
      if (frame.next < frame.edges.length) {
        const id = edgeId(frame.edges[frame.next++]);
        const j = index.get(id);
        if (j === undefined) {
          frames.push(visit(id));
        } else if (onStack[j]) {
          low[frame.i] = Math.min(low[frame.i], j);
        }
        continue;
      }
      frames.pop();
      if (frames.length) {
        const parent = frames[frames.length - 1].i;
        low[parent] = Math.min(low[parent], low[frame.i]);
      }
      if (low[frame.i] === frame.i) {
        let member: number;
        do {
          member = stack.pop()!;
          onStack[member] = false;
          component.set(ids[member], nextComponent);
        } while (member !== frame.i);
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
  private readonly into: number[][] = [];
  /** For each component, one it is known to reach. Edges are never removed, so this stays true. */
  private readonly reaches: number[] = [];
  /** The component each one was found from, in the last forward search. */
  private readonly via: number[] = [];

  /**
   * @param nodes not in `dependencies` are placed after them in this order, so
   * edges later added from earlier nodes start out pointing forward.
   */
  constructor(dependencies: Record<string, Edge[]>, nodes: string[] = []) {
    this.component = stronglyConnectedComponents(dependencies);
    const count = new Set(this.component.values()).size;
    for (let c = 0; c < count; c++) {
      // Tarjan numbers a component after every component it depends on.
      this.place(count - 1 - c);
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
    if (u === v || this.out[v].has(u)) return false;
    if (this.position[u] > this.position[v]) {
      const forward = this.descendantsBefore(v, u);
      if (!forward) return false;
      this.reorder(this.ancestorsAfter(u, v), forward);
    }
    this.link(u, v);
    return true;
  }

  private node(id: string): number {
    let c = this.component.get(id);
    if (c === undefined) {
      c = this.position.length;
      this.component.set(id, c);
      this.place(c);
    }
    return c;
  }

  private place(position: number) {
    this.position.push(position);
    this.out.push(new Set());
    this.into.push([]);
    this.reaches.push(-1);
    this.via.push(-1);
  }

  private link(u: number, v: number) {
    if (u === v || this.out[u].has(v)) return;
    this.out[u].add(v);
    this.into[v].push(u);
  }

  /**
   * @returns the components `start` reaches that are placed before `target`,
   * or undefined if `start` reaches `target`.
   */
  private descendantsBefore(
    start: number,
    target: number
  ): number[] | undefined {
    const { out, position, reaches, via } = this;
    const found = [start];
    const seen = new Set(found);
    for (let i = 0; i < found.length; i++) {
      const c = found[i];
      if (reaches[c] === target || out[c].has(target)) {
        for (let r = c; r !== start; r = via[r]) reaches[r] = target;
        reaches[start] = target;
        return undefined;
      }
      for (const next of out[c]) {
        if (position[next] < position[target] && !seen.has(next)) {
          seen.add(next);
          via[next] = c;
          found.push(next);
        }
      }
    }
    return found;
  }

  /** @returns the components reaching `start` that are placed after `bound`. */
  private ancestorsAfter(start: number, bound: number): number[] {
    const { into, position } = this;
    const found = [start];
    const seen = new Set(found);
    for (let i = 0; i < found.length; i++) {
      for (const next of into[found[i]]) {
        if (position[next] > position[bound] && !seen.has(next)) {
          seen.add(next);
          found.push(next);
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
