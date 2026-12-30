import { ProjectGraph, ProjectGraphProjectNode } from '../config/project-graph';
import {
  expandDependencyConfigSyntaxSugar,
  expandWildcardTargetConfiguration,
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
import { AcyclicGraph, stronglyConnectedComponents } from './task-graph-utils';
import {
  buildTaskGraph as buildNativeTaskGraph,
  nativeExperimentEnabled,
  type TaskGraphRequest,
} from '../native';
import { transformProjectGraphForRust } from '../native/transform-objects';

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
    this.allTargetNames = allTargetNamesOf(projectGraph);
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

function allTargetNamesOf(projectGraph: ProjectGraph): string[] {
  const allTargetNames = new Set<string>();
  for (const projectName in projectGraph.nodes) {
    const project = projectGraph.nodes[projectName];
    for (const targetName in project.data.targets ?? {}) {
      allTargetNames.add(targetName);
    }
  }
  return Array.from(allTargetNames);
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
  const native = nativeTaskGraph(
    projectGraph,
    extraTargetDependencies,
    projectNames,
    targets,
    configuration,
    overrides,
    excludeTaskDependencies,
    false
  );
  if (native) {
    return native.taskGraph;
  }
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
  const native = nativeTaskGraph(
    projectGraph,
    extraTargetDependencies,
    projectNames,
    targets,
    configuration,
    overrides,
    excludeTaskDependencies,
    true
  );
  if (native) {
    return native;
  }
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
 * The task graph built in Rust, under `NX_NATIVE_EXPERIMENT=true`. Undefined
 * when the overrides hold a value JSON cannot carry to Rust.
 */
function nativeTaskGraph(
  projectGraph: ProjectGraph,
  extraTargetDependencies: TargetDependencies,
  projectNames: string[],
  targets: string[],
  configuration: string | undefined,
  overrides: Record<string, unknown>,
  excludeTaskDependencies: boolean,
  recordDependencyOverrides: boolean
):
  | { taskGraph: TaskGraph; dependencyOverrides: DependencyOverrides }
  | undefined {
  if (
    !nativeExperimentEnabled() ||
    Array.isArray(overrides) ||
    typeof overrides !== 'object' ||
    !isJsonValue(overrides)
  ) {
    return undefined;
  }
  const graph = transformProjectGraphForRust(projectGraph);
  const request: TaskGraphRequest = {
    projectNames,
    targets,
    configuration: configuration ?? undefined,
    overrides: JSON.stringify(overrides),
    extraTargetDependencies: JSON.stringify(extraTargetDependencies),
    excludeTaskDependencies,
    recordDependencyOverrides,
  };
  let allTargetNames: string[] | undefined;
  const targetPatterns: Record<string, string[]> = {};
  let result = buildNativeTaskGraph(graph, request);
  // Rust asks for what only JS can answer: minimatch decides which targets a
  // pattern matches, and a legacy `{project.x}` token reads a project's configuration
  while (result.needsTargetPatterns.length || result.needsProjectData) {
    if (
      result.needsTargetPatterns.some((t) =>
        Object.hasOwn(targetPatterns, t)
      ) ||
      (result.needsProjectData && request.projectData !== undefined)
    ) {
      throw new Error(
        'The Rust task graph builder asked for data it was already given.'
      );
    }
    for (const target of result.needsTargetPatterns) {
      allTargetNames ??= allTargetNamesOf(projectGraph);
      targetPatterns[target] = expandWildcardTargetConfiguration(
        { target, projects: [] },
        allTargetNames
      ).map((config) => config.target);
    }
    request.targetPatterns = JSON.stringify(targetPatterns);
    if (result.needsProjectData) {
      const projectData: Record<string, unknown> = {};
      for (const name in projectGraph.nodes) {
        projectData[name] = projectGraph.nodes[name].data;
      }
      request.projectData = JSON.stringify(projectData);
    }
    result = buildNativeTaskGraph(graph, request);
  }
  for (const warning of result.warnings) {
    output.warn(warning);
  }
  if (result.error !== undefined) {
    throw new Error(result.error);
  }
  const taskGraph: TaskGraph = JSON.parse(result.taskGraph!);
  for (const id in taskGraph.tasks) {
    // JSON drops the keys the JS builder sets to undefined
    const task = taskGraph.tasks[id];
    task.target.configuration ??= undefined;
    task.ultracache ??= undefined;
  }
  return {
    taskGraph,
    dependencyOverrides:
      result.dependencyOverrides && JSON.parse(result.dependencyOverrides),
  };
}

/** Whether `value` is the same after `JSON.parse(JSON.stringify(value))` */
function isJsonValue(value: unknown): boolean {
  if (typeof value === 'number') {
    return Number.isFinite(value) && !Object.is(value, -0);
  }
  if (value === null || typeof value !== 'object') {
    return value === null || ['string', 'boolean'].includes(typeof value);
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      if (!(i in value) || !isJsonValue(value[i])) {
        return false;
      }
    }
    return true;
  }
  const prototype = Object.getPrototypeOf(value);
  return (
    (prototype === Object.prototype || prototype === null) &&
    Object.getOwnPropertySymbols(value).length === 0 &&
    Object.values(value).every(isJsonValue)
  );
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

/**
 * Filters the dummy tasks out of each dependencies map in place. Cycles are
 * broken across all the maps together, as the task graph cycle check walks them.
 */
export function filterDummyTasks(...graphs: TaskGraph['dependencies'][]) {
  dropEdgesClosingCycles(
    graphs.map((dependencies) => ({
      dependencies,
      direct: resolveDummyTasks(dependencies),
    }))
  );
}

/**
 * @returns the original dependency ids of each task that depended on a dummy task.
 */
function resolveDummyTasks(dependencies: TaskGraph['dependencies']) {
  const direct = new Map<string, Set<string>>();
  for (const [key, deps] of Object.entries(dependencies)) {
    if (key.endsWith(DUMMY_TASK_TARGET)) continue;
    if (deps.some((d) => d.id.endsWith(DUMMY_TASK_TARGET))) {
      direct.set(key, new Set(deps.map((d) => d.id)));
    }
    const seen = new Set([key]);
    dependencies[key] = mergeEdges(
      deps.flatMap((dep) => getNonDummyDeps(dep, dependencies, seen))
    );
  }

  for (const key of Object.keys(dependencies)) {
    if (key.endsWith(DUMMY_TASK_TARGET)) {
      delete dependencies[key];
    }
  }
  return direct;
}

/**
 * Keeps each edge reached through dummy tasks unless it closes a cycle. Cycles
 * made only of direct edges are left for the task graph cycle check.
 */
function dropEdgesClosingCycles(
  graphs: {
    dependencies: TaskGraph['dependencies'];
    direct: Map<string, Set<string>>;
  }[]
) {
  const union: TaskGraph['dependencies'] = {};
  for (const { dependencies } of graphs) {
    for (const [from, edges] of Object.entries(dependencies)) {
      (union[from] ??= []).push(...edges);
    }
  }
  const component = stronglyConnectedComponents(union);

  const sources = new Set<string>();
  for (const { dependencies, direct } of graphs) {
    for (const [from, ids] of direct) {
      const c = component.get(from);
      if (
        dependencies[from].some(
          ({ id }) => !ids.has(id) && component.get(id) === c
        )
      ) {
        sources.add(from);
      }
    }
  }
  if (!sources.size) return;

  // A path between two tasks of one component never leaves it.
  const touched = new Set([...sources].map((from) => component.get(from)));
  const fixed: Record<string, string[]> = {};
  for (const { dependencies, direct } of graphs) {
    for (const from of Object.keys(dependencies)) {
      const c = component.get(from);
      if (!touched.has(c)) continue;
      const ids = direct.get(from) ?? dependencies[from].map((d) => d.id);
      for (const id of ids) {
        if (component.get(id) === c) (fixed[from] ??= []).push(id);
      }
    }
  }
  // Sorted so the edges kept don't depend on which tasks the run started from.
  const order = [...sources].sort();
  const acyclic = new AcyclicGraph(fixed, order);
  for (const from of order) {
    const c = component.get(from);
    for (const { dependencies, direct } of graphs) {
      const ids = direct.get(from);
      if (!ids) continue;
      dependencies[from] = dependencies[from].filter(
        ({ id }) =>
          ids.has(id) || component.get(id) !== c || acyclic.addEdge(from, id)
      );
    }
  }
}

/**
 * @returns the edges to non dummy tasks behind `currentEdge`, following dummy tasks until it reaches them
 */
function getNonDummyDeps(
  currentEdge: TaskGraphEdge,
  dependencies: TaskGraph['dependencies'],
  seen: Set<string> = new Set()
): TaskGraphEdge[] {
  const found: TaskGraphEdge[] = [];
  const stack = [{ edges: [currentEdge], next: 0 }];
  while (stack.length) {
    const frame = stack[stack.length - 1];
    if (frame.next === frame.edges.length) {
      stack.pop();
      continue;
    }
    const edge = frame.edges[frame.next++];
    if (seen.has(edge.id)) continue;
    if (!edge.id.endsWith(DUMMY_TASK_TARGET)) {
      found.push(edge);
      continue;
    }
    seen.add(edge.id);
    const deps = dependencies[edge.id] ?? [];
    if (!Array.isArray(deps)) {
      throw new Error(
        `Expected dependencies of task ${edge.id} to be an array, but got ${typeof deps}`
      );
    }
    stack.push({ edges: deps, next: 0 });
  }
  return found;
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
