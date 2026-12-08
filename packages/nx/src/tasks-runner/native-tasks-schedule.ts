import type { Task, TaskGraph } from '../config/task-graph';
import type { ProjectGraph } from '../config/project-graph';
import type { ProjectConfiguration } from '../config/workspace-json-project-json';
import {
  TasksSchedule as RustTasksSchedule,
  type ScheduleFacts,
  type ScheduledBatch,
  type OrchestratorTaskGraph,
  TaskReadiness,
} from '../native';
import { reverse } from '../project-graph/operators';
import { findAllProjectNodeDependencies } from '../utils/project-graph-utils';
import { getTaskHistory } from '../utils/task-history';
import type { DefaultTasksRunnerOptions } from './default-tasks-runner';
import {
  getReadyDependencies,
  getReadyWhenConfig,
} from './readiness/ready-when';
import type { Batch, TasksScheduleHooks } from './tasks-schedule';
import { getExecutorForTask, getExecutorNameForTask } from './utils';

export function toOrchestratorTaskGraph(
  taskGraph: TaskGraph
): OrchestratorTaskGraph {
  const ids = Object.keys(taskGraph.tasks);
  return {
    tasks: ids.map((id) => {
      const task = taskGraph.tasks[id];
      return {
        id,
        project: task.target.project,
        target: task.target.target,
        configuration: task.target.configuration,
        projectRoot: task.projectRoot,
        continuous: !!task.continuous,
        parallelism: task.parallelism !== false,
        cache: !!task.cache,
        outputs: task.outputs,
      };
    }),
    roots: taskGraph.roots,
    dependencies: ids.map((id) => taskGraph.dependencies[id] ?? []),
    continuousDependencies: ids.map(
      (id) => taskGraph.continuousDependencies[id] ?? []
    ),
  };
}

export function toBatch(
  batch: ScheduledBatch,
  tasks: Record<string, Task>
): Batch {
  const taskGraph: TaskGraph = {
    tasks: {},
    dependencies: {},
    continuousDependencies: {},
    roots: batch.roots,
  };
  batch.taskIds.forEach((id, i) => {
    taskGraph.tasks[id] = tasks[id];
    taskGraph.dependencies[id] = batch.dependencies[i];
    taskGraph.continuousDependencies[id] = batch.continuousDependencies[i];
  });
  return { id: batch.id, executorName: batch.executorName, taskGraph };
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** What the Rust schedule asks about each task, answered as `TasksSchedule` would */
function readScheduleFacts(
  projectGraph: ProjectGraph,
  projects: Record<string, ProjectConfiguration>,
  task: Task
): ScheduleFacts {
  const facts: ScheduleFacts = {
    hasBatchImplementation: false,
    preferBatch: false,
    hasReadyWhenConfig: getReadyWhenConfig(task, projectGraph) != null,
  };
  try {
    facts.executorName =
      getExecutorNameForTask(task, projectGraph) ?? undefined;
  } catch (e) {
    facts.executorNameError = errorMessage(e);
  }
  try {
    const { batchImplementationFactory, preferBatch } = getExecutorForTask(
      task,
      projects
    );
    facts.hasBatchImplementation = !!batchImplementationFactory;
    facts.preferBatch = !!preferBatch;
  } catch (e) {
    facts.batchInfoError = errorMessage(e);
  }
  return facts;
}

export function readBatchMode(options: DefaultTasksRunnerOptions) {
  return {
    option: options.batch,
    envEnabled: process.env.NX_BATCH_MODE === 'true',
    envDisabled: process.env.NX_BATCH_MODE === 'false',
  };
}

/** What `TasksSchedule.init` reads before the first schedule. */
export async function readScheduleInitData(
  projectGraph: ProjectGraph,
  taskGraph: TaskGraph
) {
  const taskHistory = getTaskHistory();
  const estimatedTaskTimings: Record<string, number> = taskHistory
    ? ((await taskHistory.getEstimatedTaskTimings(
        Object.values(taskGraph.tasks).map((t) => t.target)
      )) ?? {})
    : {};
  return {
    estimatedTaskTimings,
    projectDependencies: readProjectDependencies(projectGraph, taskGraph),
  };
}

/** How many projects depend on each task's project, for the schedule's order */
export function readProjectDependencies(
  projectGraph: ProjectGraph,
  taskGraph: TaskGraph
) {
  const reverseProjectGraph = reverse(projectGraph);
  const projectDependencies: Record<string, number> = {};
  for (const task of Object.values(taskGraph.tasks)) {
    projectDependencies[task.target.project] ??= findAllProjectNodeDependencies(
      task.target.project,
      reverseProjectGraph
    ).length;
  }
  return projectDependencies;
}

/**
 * The Rust schedule behind `TasksSchedule`'s interface, so the schedule spec
 * holds both to the same behavior.
 */
export class NativeTasksSchedule {
  private schedule: RustTasksSchedule;
  private producersElsewhere: string[];

  constructor(
    private readonly projectGraph: ProjectGraph,
    projects: Record<string, ProjectConfiguration>,
    private readonly taskGraph: TaskGraph,
    private readonly options: DefaultTasksRunnerOptions,
    fullTaskGraph: TaskGraph = taskGraph,
    private readonly hooks: TasksScheduleHooks = {}
  ) {
    const orchestratorGraph = toOrchestratorTaskGraph(taskGraph);
    const probedProducers = getReadyDependencies(fullTaskGraph, projectGraph);
    this.schedule = new RustTasksSchedule(
      orchestratorGraph,
      probedProducers,
      orchestratorGraph.tasks.map((t) =>
        readScheduleFacts(projectGraph, projects, taskGraph.tasks[t.id])
      )
    );
    this.producersElsewhere = [
      ...new Set(Object.values(probedProducers).flat()),
    ].filter((id) => !taskGraph.tasks[id]);
  }

  async init() {
    const { estimatedTaskTimings, projectDependencies } =
      await readScheduleInitData(this.projectGraph, this.taskGraph);
    this.schedule.init(estimatedTaskTimings, projectDependencies);
  }

  async scheduleNextTasks() {
    const readiness: Record<string, TaskReadiness> = {};
    for (const id of this.producersElsewhere) {
      const r = this.hooks.readinessElsewhere?.(id);
      if (r != null) readiness[id] = r;
    }
    const holds = this.schedule.scheduleNextTasks(
      readBatchMode(this.options),
      readiness
    );
    for (const id of holds) this.hooks.onReadinessHold?.(id);
  }

  markContinuousTaskStarted(taskId: string) {
    this.schedule.markContinuousTaskStarted(taskId);
  }

  markReady(taskId: string) {
    this.schedule.markReady(taskId);
  }

  markReadinessFailed(taskId: string) {
    this.schedule.markReadinessFailed(taskId);
  }

  markReadinessPending(taskId: string) {
    this.schedule.markReadinessPending(taskId);
  }

  hasTasks() {
    return this.schedule.hasTasks();
  }

  complete(taskIds: string[]) {
    this.schedule.complete(taskIds);
  }

  getAllScheduledTasks() {
    return {
      scheduledTasks: this.schedule.scheduledTaskIds(),
      scheduledBatches: this.schedule
        .scheduledBatches()
        .map((b) => toBatch(b, this.taskGraph.tasks)),
    };
  }

  nextTask(filter?: (task: Task) => boolean): Task | null {
    const id = this.schedule.nextTask(
      filter ? (taskId) => filter(this.taskGraph.tasks[taskId]) : undefined
    );
    return id === null || id === undefined ? null : this.taskGraph.tasks[id];
  }

  nextBatch(): Batch | null {
    const batch = this.schedule.nextBatch();
    return batch ? toBatch(batch, this.taskGraph.tasks) : null;
  }

  getIncompleteTasks(): Task[] {
    return this.schedule
      .incompleteTaskIds()
      .map((id) => this.taskGraph.tasks[id]);
  }

  getEstimatedTaskTimings(): Record<string, number> {
    return this.schedule.estimatedTaskTimings();
  }
}
