import {
  calculateReverseDeps,
  getExecutorForTask,
  getExecutorNameForTask,
  removeTasksFromTaskGraph,
} from './utils';
import { DefaultTasksRunnerOptions } from './default-tasks-runner';
import { Task, TaskGraph } from '../config/task-graph';
import { ProjectGraph } from '../config/project-graph';
import { ProjectConfiguration } from '../config/workspace-json-project-json';
import { findAllProjectNodeDependencies } from '../utils/project-graph-utils';
import { reverse } from '../project-graph/operators';
import { TaskHistory, getTaskHistory } from '../utils/task-history';
import { TaskReadiness } from '../native';
import {
  getReadyDependencies,
  getReadyWhenConfig,
} from './readiness/ready-when';

export interface Batch {
  id: string;
  executorName: string;
  taskGraph: TaskGraph;
}

export interface TasksScheduleHooks {
  // Readiness of a producer outside this schedule's task graph (on an Nx Cloud
  // agent, one from another call): null when it has no row
  readinessElsewhere?: (producerId: string) => TaskReadiness | null;
  onReadinessHold?: (producerId: string) => void;
}

export class TasksSchedule {
  private notScheduledTaskGraph = this.taskGraph;
  private reverseTaskDeps = calculateReverseDeps(this.taskGraph);
  private reverseProjectGraph = reverse(this.projectGraph);
  private taskHistory: TaskHistory | null = getTaskHistory();

  private scheduledBatches: Batch[] = [];
  private scheduledTasks: string[] = [];
  private runningTasks = new Set<string>();
  // Continuous tasks with ready edges, queued but not spawned; their
  // dependents stay unreleased
  private pendingStart = new Set<string>();
  private completedTasks = new Set<string>();
  private readiness = new Map<string, 'ready' | 'failed'>();
  // Read from the full graph: an agent's own graph lacks edges outside its call
  private probedProducers = getReadyDependencies(
    this.fullTaskGraph,
    this.projectGraph
  );
  private scheduleRequestsExecutionChain = Promise.resolve();
  private estimatedTaskTimings: Record<string, number> = {};
  private projectDependencies: Record<string, number> = {};
  private batchCounters: Record<string, number> = {};

  constructor(
    private readonly projectGraph: ProjectGraph,
    private readonly projects: Record<string, ProjectConfiguration>,
    private readonly taskGraph: TaskGraph,
    private readonly options: DefaultTasksRunnerOptions,
    private readonly fullTaskGraph: TaskGraph = taskGraph,
    private readonly hooks: TasksScheduleHooks = {}
  ) {}

  public async init() {
    if (this.taskHistory) {
      this.estimatedTaskTimings =
        await this.taskHistory.getEstimatedTaskTimings(
          Object.values(this.taskGraph.tasks).map((t) => t.target)
        );
    }

    for (const project of Object.values(this.taskGraph.tasks).map(
      (t) => t.target.project
    )) {
      this.projectDependencies[project] ??= findAllProjectNodeDependencies(
        project,
        this.reverseProjectGraph
      ).length;
    }
  }

  public async scheduleNextTasks() {
    this.scheduleRequestsExecutionChain =
      this.scheduleRequestsExecutionChain.then(() => this.scheduleTasks());
    await this.scheduleRequestsExecutionChain;
  }

  public markContinuousTaskStarted(taskId: string) {
    this.pendingStart.delete(taskId);
  }

  public markReady(taskId: string) {
    this.readiness.set(taskId, 'ready');
  }

  public markReadinessFailed(taskId: string) {
    this.readiness.set(taskId, 'failed');
  }

  public markReadinessPending(taskId: string) {
    this.readiness.delete(taskId);
  }

  public hasTasks() {
    return (
      this.scheduledBatches.length +
        this.scheduledTasks.length +
        Object.keys(this.notScheduledTaskGraph.tasks).length !==
      0
    );
  }

  public complete(taskIds: string[]) {
    for (const taskId of taskIds) {
      this.completedTasks.add(taskId);
      this.runningTasks.delete(taskId);
      delete this.reverseTaskDeps[taskId];
    }
    const removedSet = new Set(taskIds);
    this.scheduledTasks = this.scheduledTasks.filter(
      (id) => !removedSet.has(id)
    );
    // A task is only listed as a dependent of its own dependencies, so those
    // are the only entries that can change; rewriting every entry per
    // completion was quadratic in the task count.
    for (const taskId of taskIds) {
      for (const dep of [
        ...(this.taskGraph.dependencies[taskId] ?? []),
        ...(this.taskGraph.continuousDependencies[taskId] ?? []),
      ]) {
        const dependents = this.reverseTaskDeps[dep.id];
        if (dependents?.length) {
          this.reverseTaskDeps[dep.id] = dependents.filter(
            (d) => !removedSet.has(d)
          );
        }
      }
    }
    this.notScheduledTaskGraph = removeTasksFromTaskGraph(
      this.notScheduledTaskGraph,
      taskIds
    );
  }

  public getAllScheduledTasks() {
    return {
      scheduledTasks: this.scheduledTasks,
      scheduledBatches: this.scheduledBatches,
    };
  }

  public nextTask(filter?: (task: Task) => boolean) {
    if (this.scheduledTasks.length === 0) {
      return null;
    }
    if (!filter) {
      return this.taskGraph.tasks[this.scheduledTasks.shift()!];
    }
    const idx = this.scheduledTasks.findIndex((id) =>
      filter(this.taskGraph.tasks[id])
    );
    if (idx === -1) {
      return null;
    }
    const [taskId] = this.scheduledTasks.splice(idx, 1);
    return this.taskGraph.tasks[taskId];
  }

  public nextBatch(): Batch | null {
    return this.scheduledBatches.shift() ?? null;
  }

  public getIncompleteTasks(): Task[] {
    const incompleteTasks: Task[] = [];
    for (const taskId in this.taskGraph.tasks) {
      if (!this.completedTasks.has(taskId)) {
        incompleteTasks.push(this.taskGraph.tasks[taskId]);
      }
    }
    return incompleteTasks;
  }

  private async scheduleTasks() {
    // Try to schedule batches unless --batch=false explicitly
    // Individual tasks will be filtered by preferBatch in processTaskForBatches
    // NX_BATCH_MODE env var is also checked for backward compatibility
    if (this.options.batch !== false && process.env.NX_BATCH_MODE !== 'false') {
      await this.scheduleBatches();
    }
    const toSchedule: string[] = [];
    for (let root of this.notScheduledTaskGraph.roots) {
      if (this.canBeScheduled(root)) {
        toSchedule.push(root);
        // Mark as running so canBeScheduled gates on parallelism for
        // subsequent roots in this same scheduling pass.
        this.runningTasks.add(root);
      }
    }
    if (toSchedule.length > 0) {
      this.scheduleTaskBatch(toSchedule);
    }
  }

  private scheduleTaskBatch(taskIds: string[]) {
    this.notScheduledTaskGraph = removeTasksFromTaskGraph(
      this.notScheduledTaskGraph,
      taskIds
    );
    for (const taskId of taskIds) {
      this.scheduledTasks.push(taskId);
      this.runningTasks.add(taskId);
      const task = this.taskGraph.tasks[taskId];
      if (task.continuous && this.probedProducersOf(task).length > 0) {
        this.pendingStart.add(taskId);
      }
    }
    this.sortScheduledTasks();
  }

  private sortScheduledTasks() {
    // NOTE: sort task by most dependent on first
    this.scheduledTasks.sort((taskId1, taskId2) => {
      // First compare the length of task dependencies.
      const taskDifference =
        this.reverseTaskDeps[taskId2].length -
        this.reverseTaskDeps[taskId1].length;

      if (taskDifference !== 0) {
        return taskDifference;
      }

      // Tie-breaker for tasks with equal number of task dependencies.
      // Most likely tasks with no dependencies such as test
      const project1 = this.taskGraph.tasks[taskId1].target.project;
      const project2 = this.taskGraph.tasks[taskId2].target.project;

      const project1NodeDependencies = this.projectDependencies[project1];
      const project2NodeDependencies = this.projectDependencies[project2];

      const dependenciesDiff =
        project2NodeDependencies - project1NodeDependencies;

      if (dependenciesDiff !== 0) {
        return dependenciesDiff;
      }

      const task1Timing: number | undefined =
        this.estimatedTaskTimings[taskId1];
      const task2Timing: number | undefined =
        this.estimatedTaskTimings[taskId2];

      // Tasks with no historical timing run first (unknown duration = assume long)
      const has1 = task1Timing != null && task1Timing !== 0;
      const has2 = task2Timing != null && task2Timing !== 0;
      if (!has1 && !has2) return 0;
      if (!has1) return -1;
      if (!has2) return 1;
      return task2Timing - task1Timing;
    });
  }

  private async scheduleBatches() {
    const batchMap: Record<string, TaskGraph> = {};
    for (const root of this.notScheduledTaskGraph.roots) {
      const rootTask = this.notScheduledTaskGraph.tasks[root];
      const executorName = getExecutorNameForTask(rootTask, this.projectGraph);
      if (!executorName) {
        throw new Error(
          `Target "${rootTask.target.project}:${rootTask.target.target}" does not have an executor configured`
        );
      }
      await this.processTaskForBatches(
        batchMap,
        rootTask,
        executorName,
        true,
        new Set<string>()
      );
    }
    for (const [executorName, taskGraph] of Object.entries(batchMap)) {
      this.scheduleBatch(executorName, taskGraph);
    }
  }

  private scheduleBatch(executorName: string, taskGraph: TaskGraph) {
    // Generate batch ID with incrementing counter
    if (!this.batchCounters[executorName]) {
      this.batchCounters[executorName] = 0;
    }
    this.batchCounters[executorName]++;
    const batchId = `${executorName} ${this.batchCounters[executorName]}`;

    // Create a new task graph without the tasks that are being scheduled as part of this batch
    this.notScheduledTaskGraph = removeTasksFromTaskGraph(
      this.notScheduledTaskGraph,
      Object.keys(taskGraph.tasks)
    );

    for (const taskId of Object.keys(taskGraph.tasks)) {
      this.runningTasks.add(taskId);
    }
    this.scheduledBatches.push({ id: batchId, executorName, taskGraph });
  }

  private async processTaskForBatches(
    batches: Record<string, TaskGraph>,
    task: Task,
    rootExecutorName: string,
    isRoot: boolean,
    visitedInBatch: Set<string>
  ): Promise<void> {
    // Skip if already processed in this batch - prevents redundant traversals
    if (visitedInBatch.has(task.id)) {
      return;
    }

    if (!this.canBatchTaskBeScheduled(task, batches[rootExecutorName])) {
      return;
    }

    // A batch never waits, so a task joins one once its probed producers are
    // ready. A continuous task that something waits on, or that declares a
    // probe, runs alone: only that path records its start and readiness
    if (
      (task.continuous &&
        (this.reverseTaskDeps[task.id].length > 0 ||
          getReadyWhenConfig(task, this.projectGraph) != null)) ||
      this.probedProducersOf(task).some((id) => !this.isProducerReady(id))
    ) {
      return;
    }

    const { batchImplementationFactory, preferBatch } = getExecutorForTask(
      task,
      this.projects
    );
    const executorName = getExecutorNameForTask(task, this.projectGraph);
    if (rootExecutorName !== executorName) {
      return;
    }

    if (!batchImplementationFactory) {
      return;
    }

    // Check if we should batch this task:
    // - If --batch is explicitly true or NX_BATCH_MODE=true, batch everything with batchImplementation
    // - If --batch is not set (undefined) and NX_BATCH_MODE is not 'true', only batch if preferBatch is true
    // - If --batch is explicitly false, we never get here (early return in scheduleTasks)
    const batchForced =
      this.options.batch === true || process.env.NX_BATCH_MODE === 'true';
    if (!batchForced && !preferBatch) {
      return;
    }

    // Mark as visited only after all checks pass and we're actually adding to batch
    // This ensures tasks can be added if they pass checks from any path
    visitedInBatch.add(task.id);

    const batch = (batches[rootExecutorName] =
      batches[rootExecutorName] ??
      ({
        tasks: {},
        dependencies: {},
        continuousDependencies: {},
        roots: [],
      } as TaskGraph));

    batch.tasks[task.id] = task;
    batch.dependencies[task.id] =
      this.notScheduledTaskGraph.dependencies[task.id];
    batch.continuousDependencies[task.id] =
      this.notScheduledTaskGraph.continuousDependencies[task.id];
    if (isRoot) {
      batch.roots.push(task.id);
    }

    for (const dep of this.reverseTaskDeps[task.id]) {
      const depTask = this.taskGraph.tasks[dep];
      await this.processTaskForBatches(
        batches,
        depTask,
        rootExecutorName,
        false,
        visitedInBatch
      );
    }
  }

  private probedProducersOf(task: Task): string[] {
    return this.probedProducers[task.id] ?? [];
  }

  private isProducerReady(producerId: string): boolean {
    if (this.taskGraph.tasks[producerId]) {
      return this.readiness.get(producerId) === 'ready';
    }
    return this.hooks.readinessElsewhere?.(producerId) === TaskReadiness.Ready;
  }

  private canBatchTaskBeScheduled(
    task: Task,
    batchTaskGraph: TaskGraph | undefined
  ): boolean {
    // task self needs to support parallelism (undefined defaults to parallel)
    // all deps have either completed or belong to the same batch, and every
    // continuous dep has started, and is ready where the edge asks for it
    return (
      task.parallelism !== false &&
      this.taskGraph.dependencies[task.id].every(
        ({ id }) => this.completedTasks.has(id) || !!batchTaskGraph?.tasks[id]
      ) &&
      this.areContinuousDependenciesReady(task.id)
    );
  }

  // A producer outside this task graph is polled by the task itself
  private areContinuousDependenciesReady(taskId: string): boolean {
    const started = this.taskGraph.continuousDependencies[taskId].every(
      ({ id }) => this.runningTasks.has(id) && !this.pendingStart.has(id)
    );
    if (!started) {
      return false;
    }
    const pendingProducers = this.probedProducersOf(
      this.taskGraph.tasks[taskId]
    ).filter((id) => this.taskGraph.tasks[id] && !this.readiness.has(id));
    for (const producerId of pendingProducers) {
      this.hooks.onReadinessHold?.(producerId);
    }
    return pendingProducers.length === 0;
  }

  private canBeScheduled(taskId: string): boolean {
    const hasDependenciesCompleted = this.taskGraph.dependencies[taskId].every(
      ({ id }) => this.completedTasks.has(id)
    );
    const continuousDependenciesReady =
      this.areContinuousDependenciesReady(taskId);

    // if dependencies have not completed, cannot schedule
    if (!hasDependenciesCompleted || !continuousDependenciesReady) {
      return false;
    }

    // if there are no running tasks, can schedule anything
    if (this.runningTasks.size === 0) {
      return true;
    }

    const runningTasksNotSupportParallelism = Array.from(
      this.runningTasks
    ).some((taskId) => {
      return this.taskGraph.tasks[taskId].parallelism === false;
    });
    if (runningTasksNotSupportParallelism) {
      // if any running tasks do not support parallelism, no other tasks can be scheduled
      return false;
    } else {
      // if all running tasks support parallelism, can only schedule task with parallelism
      return this.taskGraph.tasks[taskId].parallelism !== false;
    }
  }

  public getEstimatedTaskTimings(): Record<string, number> {
    return this.estimatedTaskTimings;
  }
}
