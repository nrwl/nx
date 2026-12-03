import { ProjectGraph, ProjectGraphProjectNode } from '../config/project-graph';
import {
  expandDependencyConfigSyntaxSugar,
  getDependsOnEntries,
  getOutputs,
  type NormalizedTargetDependencyConfig,
  interpolate,
  createTaskId,
  normalizeDependencyConfigDefinition,
  removeTasksFromTaskGraph,
} from './utils';
import {
  projectHasTarget,
  projectHasTargetAndConfiguration,
} from '../utils/project-graph-utils';
import { Task, TaskGraph, TaskGraphEdge } from '../config/task-graph';
import { TargetDependencies } from '../config/nx-json';
import { output } from '../utils/output';
import { TargetDependencyConfig } from '../config/workspace-json-project-json';
import { stronglyConnectedComponents } from './task-graph-utils';

const DUMMY_TASK_TARGET = '__nx_dummy_task__';

/**
 * For each task, the overrides every `dependsOn` edge into it would give it,
 * whether or not that edge created the task. `from` is the task the edge
 * leaves; an edge crossing a project without the target is recorded against
 * the task it started from.
 */
export type DependencyOverrides = Record<
  string,
  Array<{ from: string; overrides: Record<string, unknown> }>
>;

export class ProcessTasks {
  private readonly seen = new Set<string>();
  readonly tasks: { [id: string]: Task } = {};
  readonly dependencies: { [k: string]: TaskGraphEdge[] } = {};
  readonly continuousDependencies: { [k: string]: TaskGraphEdge[] } = {};
  readonly dependencyOverrides: DependencyOverrides = {};
  private readonly allTargetNames: string[];

  constructor(
    private readonly extraTargetDependencies: TargetDependencies,
    private readonly projectGraph: ProjectGraph,
    private readonly recordDependencyOverrides = false
  ) {
    const allTargetNames = new Set<string>();
    for (const projectName in projectGraph.nodes) {
      const project = projectGraph.nodes[projectName];
      for (const targetName in project.data.targets ?? {}) {
        allTargetNames.add(targetName);
      }
    }
    this.allTargetNames = Array.from(allTargetNames);
  }

  processTasks(
    projectNames: string[],
    targets: string[],
    configuration: string | undefined,
    overrides: Record<string, unknown>,
    excludeTaskDependencies: boolean
  ): string[] {
    for (const projectName of projectNames) {
      for (const target of targets) {
        const project = this.projectGraph.nodes[projectName];
        if (targets.length === 1 || project.data.targets?.[target]) {
          const resolvedConfiguration = this.resolveConfiguration(
            project,
            target,
            configuration
          );
          const id = createTaskId(projectName, target, resolvedConfiguration);
          const task = this.createTask(
            id,
            project,
            target,
            resolvedConfiguration,
            overrides
          );
          this.tasks[task.id] = task;
          this.dependencies[task.id] = [];
          this.continuousDependencies[task.id] = [];
        }
      }
    }

    // used when excluding tasks
    const initialTasks = { ...this.tasks };

    for (const taskId of Object.keys(this.tasks)) {
      const task = this.tasks[taskId];
      this.processTask(task, task.target.project, configuration, overrides);
    }

    if (excludeTaskDependencies) {
      for (let t of Object.keys(this.tasks)) {
        if (!initialTasks[t]) {
          delete this.tasks[t];
          delete this.dependencies[t];
          delete this.continuousDependencies[t];
        }
      }
      for (let d of Object.keys(this.dependencies)) {
        this.dependencies[d] = this.dependencies[d].filter(
          (dd) => !!initialTasks[dd.id]
        );
      }
      for (let d of Object.keys(this.continuousDependencies)) {
        this.continuousDependencies[d] = this.continuousDependencies[d].filter(
          (dd) => !!initialTasks[dd.id]
        );
      }
    }

    filterDummyTasks(this.dependencies, this.continuousDependencies);

    return Object.keys(this.tasks).filter(
      (d) =>
        this.dependencies[d].length === 0 &&
        this.continuousDependencies[d].length === 0
    );
  }

  processTask(
    task: Task,
    projectUsedToDeriveDependencies: string,
    configuration: string | undefined,
    overrides: Record<string, unknown>
  ): void {
    const seenKey = `${task.id}-${projectUsedToDeriveDependencies}`;
    if (this.seen.has(seenKey)) {
      return;
    }
    this.seen.add(seenKey);

    const dependsOn = getDependsOnEntries(
      { project: task.target.project, target: task.target.target },
      this.extraTargetDependencies,
      this.projectGraph
    );
    for (const entry of dependsOn) {
      const expandedEntry = expandDependencyConfigSyntaxSugar(
        entry,
        this.projectGraph,
        task.target.project
      );
      const dependencyConfigs = normalizeDependencyConfigDefinition(
        expandedEntry,
        task.target.project,
        this.projectGraph,
        this.allTargetNames
      );
      let matchedTask = false;
      for (const dependencyConfig of dependencyConfigs) {
        const taskOverrides = createTaskOverrides(
          dependencyConfig,
          overrides,
          task,
          this.projectGraph
        );
        if (dependencyConfig.projects) {
          matchedTask =
            this.processTasksForMultipleProjects(
              dependencyConfig,
              configuration,
              task,
              taskOverrides,
              overrides
            ) || matchedTask;
        } else if (dependencyConfig.dependencies) {
          this.processTasksForDependencies(
            projectUsedToDeriveDependencies,
            dependencyConfig,
            configuration,
            task,
            taskOverrides,
            overrides
          );
        } else {
          this.processTasksForSingleProject(
            task,
            task.target.project,
            dependencyConfig,
            configuration,
            taskOverrides,
            overrides
          );
        }
      }

      // The parser fills in the current project for strings like "build:prod".
      const namesProjects =
        typeof entry === 'string'
          ? !!expandedEntry.projects &&
            entry.startsWith(`${expandedEntry.projects[0]}:`)
          : entry.projects !== undefined;
      const misconfigured = namesProjects
        ? !matchedTask
        : !expandedEntry.dependencies &&
          expandedEntry.target.includes(':') &&
          !dependencyConfigs.some((c) =>
            this.allTargetNames.includes(c.target)
          );
      if (misconfigured) {
        output.warn({
          title: `\`dependsOn\` is misconfigured for ${task.target.project}:${task.target.target}`,
          bodyLines: [
            `${typeof entry === 'string' ? `"${entry}"` : JSON.stringify(entry)} does not match any task.`,
          ],
        });
      }
    }
  }

  private processTasksForMultipleProjects(
    dependencyConfig: NormalizedTargetDependencyConfig,
    configuration: string | undefined,
    task: Task,
    taskOverrides:
      | Record<string, unknown>
      | { __overrides_unparsed__: string[] },
    overrides: Record<string, unknown>
  ): boolean {
    let matchedTask = false;
    for (const projectName of dependencyConfig.projects) {
      matchedTask =
        this.processTasksForSingleProject(
          task,
          projectName,
          dependencyConfig,
          configuration,
          taskOverrides,
          overrides
        ) || matchedTask;
    }
    return matchedTask;
  }

  private processTasksForSingleProject(
    task: Task,
    projectName: string,
    dependencyConfig: TargetDependencyConfig,
    configuration: string | undefined,
    taskOverrides:
      | Record<string, unknown>
      | { __overrides_unparsed__: string[] },
    overrides: Record<string, unknown>
  ): boolean {
    const selfProject = this.projectGraph.nodes[
      projectName
    ] as ProjectGraphProjectNode;

    if (projectHasTarget(selfProject, dependencyConfig.target)) {
      const resolvedConfiguration = this.resolveConfiguration(
        selfProject,
        dependencyConfig.target,
        configuration
      );
      const selfTaskId = createTaskId(
        selfProject.name,
        dependencyConfig.target,
        resolvedConfiguration
      );
      if (!this.tasks[selfTaskId]) {
        const newTask = this.createTask(
          selfTaskId,
          selfProject,
          dependencyConfig.target,
          resolvedConfiguration,
          taskOverrides
        );
        this.tasks[selfTaskId] = newTask;
        this.dependencies[selfTaskId] = [];
        this.continuousDependencies[selfTaskId] = [];
        this.processTask(
          newTask,
          newTask.target.project,
          configuration,
          overrides
        );
      }
      if (task.id !== selfTaskId) {
        this.recordEdge(task, selfTaskId, taskOverrides);
        if (this.tasks[selfTaskId].continuous) {
          this.addContinuousEdge(task, selfTaskId, dependencyConfig);
        } else {
          this.dependencies[task.id].push({ id: selfTaskId });
        }
      }
      return true;
    }
    return false;
  }

  private processTasksForDependencies(
    projectUsedToDeriveDependencies: string,
    dependencyConfig: TargetDependencyConfig,
    configuration: string | undefined,
    task: Task,
    taskOverrides:
      | Record<string, unknown>
      | { __overrides_unparsed__: string[] },
    overrides: Record<string, unknown>
  ): void {
    if (
      !this.projectGraph.dependencies.hasOwnProperty(
        projectUsedToDeriveDependencies
      )
    ) {
      return;
    }

    for (const dep of this.projectGraph.dependencies[
      projectUsedToDeriveDependencies
    ]) {
      const depProject = this.projectGraph.nodes[
        dep.target
      ] as ProjectGraphProjectNode;

      // this is to handle external dependencies
      if (!depProject) continue;

      if (projectHasTarget(depProject, dependencyConfig.target)) {
        const resolvedConfiguration = this.resolveConfiguration(
          depProject,
          dependencyConfig.target,
          configuration
        );
        const depTargetId = createTaskId(
          depProject.name,
          dependencyConfig.target,
          resolvedConfiguration
        );

        const depTargetConfiguration =
          this.projectGraph.nodes[depProject.name].data.targets?.[
            dependencyConfig.target
          ];

        if (task.id !== depTargetId) {
          this.recordEdge(task, depTargetId, taskOverrides);
          if (depTargetConfiguration?.continuous) {
            this.addContinuousEdge(task, depTargetId, dependencyConfig);
          } else {
            this.dependencies[task.id].push({ id: depTargetId });
          }
        }
        if (!this.tasks[depTargetId]) {
          const newTask = this.createTask(
            depTargetId,
            depProject,
            dependencyConfig.target,
            resolvedConfiguration,
            taskOverrides
          );
          this.tasks[depTargetId] = newTask;
          this.dependencies[depTargetId] = [];
          this.continuousDependencies[depTargetId] = [];

          this.processTask(
            newTask,
            newTask.target.project,
            configuration,
            overrides
          );
        }
      } else {
        // Create a dummy task for task.target.project... which simulates if depProject had dependencyConfig.target
        const dummyId = createTaskId(
          depProject.name,
          task.target.project +
            task.target.target +
            '__' +
            dependencyConfig.target +
            DUMMY_TASK_TARGET,
          undefined
        );
        this.dependencies[task.id].push({ id: dummyId });
        this.continuousDependencies[task.id].push({ id: dummyId });
        this.dependencies[dummyId] ??= [];
        this.continuousDependencies[dummyId] ??= [];
        const noopTask = this.createDummyTask(dummyId, task);
        this.processTask(noopTask, depProject.name, configuration, overrides);
      }
    }
  }

  private addContinuousEdge(
    task: Task,
    dependencyId: string,
    dependencyConfig: TargetDependencyConfig
  ) {
    this.continuousDependencies[task.id].push(
      continuousEdge(dependencyId, dependencyConfig)
    );
  }

  private recordEdge(
    task: Task,
    dependencyId: string,
    overrides: Record<string, unknown>
  ) {
    if (!this.recordDependencyOverrides) {
      return;
    }
    // A dummy task keeps its creator's target, so `from` is the real task the edge started from.
    const from = createTaskId(
      task.target.project,
      task.target.target,
      task.target.configuration
    );
    (this.dependencyOverrides[dependencyId] ??= []).push({ from, overrides });
  }

  private createDummyTask(id: string, task: Task): Task {
    return {
      ...task,
      id,
    };
  }

  createTask(
    id: string,
    project: ProjectGraphProjectNode,
    target: string,
    resolvedConfiguration: string | undefined,
    overrides: Record<string, unknown>
  ): Task {
    const targetConfiguration = project.data.targets?.[target];
    if (!targetConfiguration) {
      throw new Error(
        `Cannot find configuration for task ${project.name}:${target}`
      );
    }

    if (!targetConfiguration.executor) {
      throw new Error(
        `Target "${project.name}:${target}" does not have an executor configured`
      );
    }

    const qualifiedTarget = {
      project: project.name,
      target,
      configuration: resolvedConfiguration,
    };

    const interpolatedOverrides = interpolateOverrides(
      overrides,
      project.name,
      project.data
    );

    return {
      id,
      target: qualifiedTarget,
      projectRoot: project.data.root,
      overrides: interpolatedOverrides,
      outputs: getOutputs(
        this.projectGraph.nodes,
        qualifiedTarget,
        interpolatedOverrides
      ),
      cache: targetConfiguration.cache ?? false,
      parallelism: targetConfiguration.parallelism ?? true,
      continuous: targetConfiguration.continuous ?? false,
      ultracache: targetConfiguration.ultracache,
    };
  }

  resolveConfiguration(
    project: ProjectGraphProjectNode,
    target: string,
    configuration: string | undefined
  ) {
    const defaultConfiguration =
      project.data.targets?.[target]?.defaultConfiguration;
    configuration ??= defaultConfiguration;
    const resolved =
      configuration !== undefined &&
      projectHasTargetAndConfiguration(project, target, configuration)
        ? configuration
        : defaultConfiguration;
    // `createTaskId` drops an empty configuration, so the target must too.
    return resolved || undefined;
  }
}

export function createTaskGraph(
  projectGraph: ProjectGraph,
  extraTargetDependencies: TargetDependencies,
  projectNames: string[],
  targets: string[],
  configuration: string | undefined,
  overrides: Record<string, unknown>,
  excludeTaskDependencies: boolean = false
): TaskGraph {
  return buildTaskGraph(
    new ProcessTasks(extraTargetDependencies, projectGraph),
    projectNames,
    targets,
    configuration,
    overrides,
    excludeTaskDependencies
  );
}

/** `createTaskGraph`, plus the overrides each dependency edge would give. */
export function createTaskGraphWithDependencyOverrides(
  projectGraph: ProjectGraph,
  extraTargetDependencies: TargetDependencies,
  projectNames: string[],
  targets: string[],
  configuration: string | undefined,
  overrides: Record<string, unknown>,
  excludeTaskDependencies: boolean = false
): { taskGraph: TaskGraph; dependencyOverrides: DependencyOverrides } {
  const p = new ProcessTasks(extraTargetDependencies, projectGraph, true);
  const taskGraph = buildTaskGraph(
    p,
    projectNames,
    targets,
    configuration,
    overrides,
    excludeTaskDependencies
  );
  return { taskGraph, dependencyOverrides: p.dependencyOverrides };
}

/**
 * `taskGraph` pruned to `keep`, as if built from `initial` alone: a kept dependency
 * takes the overrides its edges give it. Undefined when those edges disagree or are missing.
 */
export function filterTaskGraphToSelection(
  projectGraph: ProjectGraph,
  taskGraph: TaskGraph,
  dependencyOverrides: DependencyOverrides,
  initial: Set<string>,
  keep: Set<string>
): TaskGraph | undefined {
  const tasks: Record<string, Task> = {};
  for (const id of keep) {
    const task = taskGraph.tasks[id];
    if (initial.has(id)) {
      tasks[id] = { ...task };
      continue;
    }
    const edges = dependencyOverrides[id] ?? [];
    if (!edges.length) {
      return undefined;
    }
    const first = JSON.stringify(edges[0].overrides);
    if (edges.some((e) => JSON.stringify(e.overrides) !== first)) {
      return undefined;
    }
    const project = projectGraph.nodes[task.target.project];
    const overrides = interpolateOverrides(
      edges[0].overrides,
      project.name,
      project.data
    );
    tasks[id] = {
      ...task,
      overrides,
      outputs: getOutputs(projectGraph.nodes, task.target, overrides),
    };
  }
  const pruned = removeTasksFromTaskGraph(
    taskGraph,
    Object.keys(taskGraph.tasks).filter((id) => !keep.has(id))
  );
  return { ...pruned, tasks };
}

function buildTaskGraph(
  p: ProcessTasks,
  projectNames: string[],
  targets: string[],
  configuration: string | undefined,
  overrides: Record<string, unknown>,
  excludeTaskDependencies: boolean
): TaskGraph {
  const roots = p.processTasks(
    projectNames,
    targets,
    configuration,
    overrides,
    excludeTaskDependencies
  );

  return {
    roots,
    tasks: p.tasks,
    dependencies: p.dependencies,
    continuousDependencies: p.continuousDependencies,
  };
}

function interpolateOverrides(
  args: Record<string, unknown>,
  projectName: string,
  project: any
): Record<string, unknown> {
  const interpolatedArgs: Record<string, unknown> = { ...args };
  Object.entries(interpolatedArgs).forEach(([name, value]) => {
    interpolatedArgs[name] =
      typeof value === 'string'
        ? interpolate(value, {
            workspaceRoot: '',
            projectRoot: project.root,
            projectName: project.name,
            project: { ...project, name: projectName }, // this is legacy
          })
        : value;
  });
  return interpolatedArgs;
}

function continuousEdge(
  id: string,
  dependencyConfig: TargetDependencyConfig
): TaskGraphEdge {
  const edge: TaskGraphEdge = { id };
  if (dependencyConfig.waitFor === 'ready') {
    edge.waitFor = 'ready';
  }
  if (dependencyConfig.inputs === false) {
    edge.inputs = false;
  }
  return edge;
}

// A task reached by several edges waits for ready when any of them does, and
// keeps its inputs unless all of them opt out
function mergeEdges(edges: TaskGraphEdge[]): TaskGraphEdge[] {
  const byId = new Map<string, TaskGraphEdge>();
  for (const edge of edges) {
    const seen = byId.get(edge.id);
    if (!seen) {
      byId.set(edge.id, edge);
      continue;
    }
    const merged: TaskGraphEdge = { id: edge.id };
    if (seen.waitFor === 'ready' || edge.waitFor === 'ready') {
      merged.waitFor = 'ready';
    }
    if (seen.inputs === false && edge.inputs === false) {
      merged.inputs = false;
    }
    byId.set(edge.id, merged);
  }
  return [...byId.values()];
}

type Dependencies = { [k: string]: TaskGraphEdge[] };

/**
 * Filters the dummy tasks out of each dependencies map in place. Cycles are
 * broken across all the maps together, as the task graph cycle check walks them.
 */
export function filterDummyTasks(...graphs: Dependencies[]) {
  dropEdgesClosingCycles(
    graphs.map((dependencies) => ({
      dependencies,
      throughDummy: resolveDummyTasks(dependencies),
    }))
  );
}

/**
 * @returns the edges of each task that were reached through dummy tasks.
 */
function resolveDummyTasks(dependencies: Dependencies) {
  const throughDummy = new Map<string, Set<string>>();
  for (const [key, deps] of Object.entries(dependencies)) {
    if (key.endsWith(DUMMY_TASK_TARGET)) continue;
    const direct = new Set(
      deps.filter((d) => !d.id.endsWith(DUMMY_TASK_TARGET)).map((d) => d.id)
    );
    const seen = new Set([key]);
    dependencies[key] = mergeEdges(
      deps.flatMap((dep) => getNonDummyDeps(dep, dependencies, seen))
    );
    const reached = dependencies[key]
      .map((d) => d.id)
      .filter((id) => !direct.has(id));
    if (reached.length) throughDummy.set(key, new Set(reached));
  }

  for (const key of Object.keys(dependencies)) {
    if (key.endsWith(DUMMY_TASK_TARGET)) {
      delete dependencies[key];
    }
  }
  return throughDummy;
}

/**
 * Keeps each edge reached through dummy tasks unless it closes a cycle. Cycles
 * made only of direct edges are left for the task graph cycle check.
 */
function dropEdgesClosingCycles(
  graphs: {
    dependencies: Dependencies;
    throughDummy: Map<string, Set<string>>;
  }[]
) {
  const union: Dependencies = {};
  for (const { dependencies } of graphs) {
    for (const [from, edges] of Object.entries(dependencies)) {
      (union[from] ??= []).push(...edges);
    }
  }
  const component = stronglyConnectedComponents(union);
  const sameComponent = (a: string, b: string) =>
    component.get(a) === component.get(b);

  const pending = graphs.map(({ throughDummy }) => {
    const inCycle = new Map<string, Set<string>>();
    for (const [from, targets] of throughDummy) {
      const closing = [...targets].filter((to) => sameComponent(from, to));
      if (closing.length) inCycle.set(from, new Set(closing));
    }
    return inCycle;
  });
  const sources = new Set(pending.flatMap((p) => [...p.keys()]));
  if (!sources.size) return;

  const dependents = new Map<string, string[]>();
  const addDependent = (from: string, to: string) => {
    if (!dependents.has(to)) dependents.set(to, []);
    dependents.get(to)!.push(from);
  };
  graphs.forEach(({ dependencies }, i) => {
    for (const [from, edges] of Object.entries(dependencies)) {
      for (const { id: to } of edges) {
        if (sameComponent(from, to) && !pending[i].get(from)?.has(to)) {
          addDependent(from, to);
        }
      }
    }
  });

  // Keeping from -> to only adds paths that start at `from`, so the set of
  // tasks reaching `from` holds for all of its pending edges.
  for (const from of sources) {
    const reachesFrom = new Set([from]);
    const queue = [from];
    while (queue.length) {
      for (const dependent of dependents.get(queue.pop()!) ?? []) {
        if (!reachesFrom.has(dependent)) {
          reachesFrom.add(dependent);
          queue.push(dependent);
        }
      }
    }
    graphs.forEach(({ dependencies }, i) => {
      const targets = pending[i].get(from);
      if (!targets) return;
      dependencies[from] = dependencies[from].filter(
        (d) => !targets.has(d.id) || !reachesFrom.has(d.id)
      );
      for (const to of targets) {
        if (!reachesFrom.has(to)) addDependent(from, to);
      }
    });
  }
}

/**
 * this function is used to get the non dummy dependencies of a task recursively
 */
export function getNonDummyDeps(
  currentEdge: TaskGraphEdge,
  dependencies: { [k: string]: TaskGraphEdge[] },
  seen: Set<string> = new Set()
): TaskGraphEdge[] {
  const currentTask = currentEdge.id;
  if (seen.has(currentTask)) {
    return [];
  }
  if (currentTask.endsWith(DUMMY_TASK_TARGET)) {
    seen.add(currentTask);
    const deps = dependencies[currentTask] ?? [];
    if (!Array.isArray(deps)) {
      throw new Error(
        `Expected dependencies of task ${currentTask} to be an array, but got ${typeof deps}`
      );
    }
    return deps.flatMap((dep) => getNonDummyDeps(dep, dependencies, seen));
  } else {
    return [currentEdge];
  }
}

function createTaskOverrides(
  dependencyConfig: TargetDependencyConfig,
  cliOverrides: any,
  sourceTask: Task,
  projectGraph: ProjectGraph
): any {
  const optionsToForward: any = {};

  if (dependencyConfig.options === 'forward') {
    const sourceTargetConfig =
      projectGraph.nodes[sourceTask.target.project].data.targets?.[
        sourceTask.target.target
      ];
    if (sourceTargetConfig?.options) {
      Object.assign(optionsToForward, sourceTargetConfig.options);
    }

    if (
      sourceTask.target.configuration &&
      sourceTargetConfig?.configurations?.[sourceTask.target.configuration]
    ) {
      Object.assign(
        optionsToForward,
        sourceTargetConfig.configurations[sourceTask.target.configuration]
      );
    }
  }

  return dependencyConfig.params === 'forward'
    ? { ...optionsToForward, ...cliOverrides }
    : { ...optionsToForward, __overrides_unparsed__: [] };
}
