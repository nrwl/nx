import { defaultMaxListeners } from 'events';
import type { OutputStyle } from '../command-line/yargs-utils/shared-options';
import { appendFileSync, readFileSync, statSync, writeFileSync } from 'fs';
import { relative } from 'path';
import { performance } from 'perf_hooks';
import * as pc from 'picocolors';
import { NxJsonConfiguration } from '../config/nx-json';
import { ProjectGraph } from '../config/project-graph';
import { readProjectsConfigurationFromProjectGraph } from '../project-graph/project-graph';
import { Task, TaskGraph } from '../config/task-graph';
import { DaemonClient } from '../daemon/client/client';
import { runCommands } from '../executors/run-commands/run-commands.impl';
import { getTaskDetails, hashTask, hashTasks } from '../hasher/hash-task';
import { walkTaskGraph } from './task-graph-utils';
import { TaskHasher } from '../hasher/task-hasher';
import {
  BatchStatus,
  InvocationRecord,
  IS_WASM,
  OutputFile,
  TaskOutputs,
  TaskStatus as NativeTaskStatus,
  parseTaskStatus,
  RunningTasksService,
  TaskDetails,
  TaskInvocationTracker,
  TaskReadiness,
} from '../native';
import { NxArgs } from '../utils/command-line-utils';
import { getLocalDbConnection } from '../utils/db-connection';
import {
  EXPECTED_TERMINATION_SIGNALS,
  signalToCode,
} from '../utils/exit-codes';
import {
  isStaticOutputStyle,
  output,
  printsFullTaskOutput,
  printsTaskOutput,
  shouldGroupBatchOutput,
} from '../utils/output';
import { combineOptionsForExecutor, Options } from '../utils/params';
import { workspaceRoot } from '../utils/workspace-root';
import {
  Cache,
  CachedResult,
  DbCache,
  dbCacheEnabled,
  getCache,
  sweepBatchOutputs,
} from './cache';
import { DefaultTasksRunnerOptions } from './default-tasks-runner';
import { ForkedProcessTaskRunner } from './forked-process-task-runner';
import { isTuiEnabled } from './is-tui-enabled';
import { TaskMetadata, TaskResult } from './life-cycle';
import { PseudoTtyProcess } from './pseudo-terminal';
import { waitForReadiness } from './readiness/probes';
import { READY_URL_ENV } from './readiness/ready-signal';
import { ReadySignalServer } from './readiness/ready-signal-server';
import {
  DEFAULT_READY_TIMEOUT,
  getReadyProducerIds,
  getReadyWhen,
  getReadyWhenConfig,
  getReadyWhenInputs,
  getReadyWhenWait,
  InvalidReadyWhenError,
  mayReportReadyUrl,
  NotReadyError,
  notReadyError,
  ProducerFailedError,
  readinessTimeoutError,
  type NormalizedReadyWhen,
  type ReadyWhenInputs,
  type ReadyWhenWait,
} from './readiness/ready-when';
import { BatchProcess } from './running-tasks/batch-process';
import { NoopChildProcess } from './running-tasks/noop-child-process';
import { getColor, writePrefixedLines } from './running-tasks/output-prefix';
import { RunningTask } from './running-tasks/running-task';
import { SharedRunningTask } from './running-tasks/shared-running-task';
import {
  getEnvVariablesForBatchProcess,
  getEnvVariablesForTask,
  getForceColorForChild,
  getInvocationAncestorPids,
  getInvocationRootPid,
  getTaskSpecificEnv,
} from './task-env';
import { TaskStatus } from './tasks-runner';
import { Batch, TasksSchedule } from './tasks-schedule';
import {
  calculateReverseDeps,
  expandInitiatingTasksThroughNoop,
  getExecutorForTask,
  getPrintableCommandArgsForTask,
  getTargetConfigurationForTask,
  hashTaskOverrides,
  removeTasksFromTaskGraph,
  shouldStreamOutput,
} from './utils';

type CacheHit = {
  task: Task;
  cachedResult: CachedResult & { remote: boolean };
};

/**
 * Resolve a batch executor's per-task result to a TaskStatus. Prefers an
 * explicit `status` from the executor; falls back to the `success` boolean
 * for executors that pre-date the `status` field.
 */
function resolveBatchTaskStatus(result: {
  success: boolean;
  status?: TaskStatus;
}): TaskStatus {
  return result.status ?? (result.success ? 'success' : 'failure');
}

function batchWorkerLogExplains(status: TaskStatus): boolean {
  switch (status) {
    case 'failure':
    case 'stopped':
    // The worker never reached it, e.g. `@nx/gradle` after a build failure
    // outside the batch's own tasks
    case 'skipped':
      return true;
    case 'success':
    case 'local-cache':
    case 'local-cache-kept-existing':
    case 'remote-cache':
      return false;
    default: {
      const unhandled: never = status;
      void unhandled;
      // Batch executors report their statuses untyped, so an unknown one can
      // still arrive here. Nx can't tell it succeeded, so its log is shown
      return true;
    }
  }
}

/** Whether a path names a file with bytes in it. */
function hasContent(path: string): boolean {
  try {
    return statSync(path).size > 0;
  } catch {
    return false;
  }
}

interface ReadinessState {
  promise: Promise<void>;
  resolve: () => void;
  reject: (error: Error) => void;
  settled: boolean;
  abort: AbortController;
}

function createReadinessState(
  onSettled: (outcome: 'ready' | 'failed') => void
): ReadinessState {
  const state = {
    settled: false,
    abort: new AbortController(),
  } as ReadinessState;
  state.promise = new Promise<void>((resolve, reject) => {
    state.resolve = () => {
      if (state.settled) return;
      state.settled = true;
      resolve();
      onSettled('ready');
    };
    state.reject = (error) => {
      if (state.settled) return;
      state.settled = true;
      reject(error);
      onSettled('failed');
    };
  });
  // A producer with no waiter still settles; that must not be unhandled
  state.promise.catch(() => {});
  return state;
}

// Shared by every orchestrator in the process. The native destructor releases
// each claim its service made, even one a later orchestrator has since retaken.
let processRunningTasksService: RunningTasksService | undefined;

export class TaskOrchestrator {
  private taskDetails: TaskDetails | null = getTaskDetails();
  private cache: DbCache | Cache = getCache(this.options);
  private readonly tuiEnabled = isTuiEnabled();
  // Derived from projectGraph once — passed to getExecutorForTask /
  // getCustomHasher so they don't have to re-walk the graph per call.
  private readonly projects = readProjectsConfigurationFromProjectGraph(
    this.projectGraph
  ).projects;
  private forkedProcessTaskRunner = new ForkedProcessTaskRunner(
    this.options,
    this.tuiEnabled
  );

  private runningTasksService = !IS_WASM
    ? (processRunningTasksService ??= new RunningTasksService(
        getLocalDbConnection()
      ))
    : null;
  private taskInvocationTracker = !IS_WASM
    ? new TaskInvocationTracker(
        getLocalDbConnection(),
        getInvocationRootPid(),
        getInvocationAncestorPids()
      )
    : null;
  // Task ids this process has already registered. Recursive code paths (e.g.
  // applyFromCacheOrRunBatch looping on incomplete batches) re-enter the
  // detector for the same task; skipping them saves a DB round trip. A task id
  // is unique within one process, so it is enough to identify the row.
  private registeredInvocations = new Set<string>();
  private tasksSchedule = new TasksSchedule(
    this.projectGraph,
    this.projects,
    this.taskGraph,
    this.options,
    this.fullTaskGraph,
    {
      readinessElsewhere: (producerId) =>
        this.runningTasksService?.getTaskReadiness(producerId) ?? null,
      onReadinessHold: (producerId) => this.onReadinessHold(producerId),
    }
  );

  // region internal state
  private batchEnv = getEnvVariablesForBatchProcess(
    this.options.skipNxCache,
    this.options.captureStderr
  );
  private reverseTaskDeps = calculateReverseDeps(this.taskGraph);

  // `nx:noop` initiating tasks exit instantly via the fast-path in
  // `spawnProcess`. If we treat the noop itself as the keep-alive anchor for
  // its continuous dependencies, `cleanUpUnneededContinuousTasks` kills those
  // children the moment the noop finishes. Expand through noops so the
  // underlying real tasks become the anchors.
  private initializingTaskIds = expandInitiatingTasksThroughNoop(
    this.initiatingTasks,
    this.taskGraph,
    this.projectGraph
  );

  private processedTasks = new Map<string, Promise<NodeJS.ProcessEnv>>();

  // Hashes confirmed absent from the cache this run. A confirmed miss can
  // only become a hit when the task itself runs — and then it leaves the
  // schedule — so a missed hash never needs re-querying. Without this, a
  // miss waiting for a worker slot is re-queried (including the remote
  // retrieval) on every coordinator cycle.
  private cacheMissedHashes = new Set<string>();

  // The files the cache just wrote or restored, by task id, for postRunSteps
  // to hand the daemon instead of it walking the outputs again.
  private copiedOutputFiles = new Map<string, OutputFile[]>();

  private completedTasks = new Map<string, TaskStatus>();
  private waitingForTasks: Function[] = [];
  private pendingDiscreteWorkers = new Set<Promise<TaskResult | void>>();

  private groups: boolean[] = [];
  private continuousTasksStarted = 0;

  /**
   * How many folds each batch id has rendered. A batch that reports a strict
   * subset of its tasks is re-run under the same id, so one id can produce more
   * than one fold and the redirect lines have to point at the right one.
   */
  private batchFoldRenders = new Map<string, number>();

  private bailed = false;
  private resolveStopPromise: (() => void) | null = null;
  private stopRequested = false;
  private runningContinuousTasks = new Map<
    string,
    {
      runningTask: RunningTask;
      groupId: number;
      ownsRunningTasksService: boolean;
      stoppingReason?: 'interrupted' | 'fulfilled';
    }
  >();
  private runningRunCommandsTasks = new Map<string, RunningTask>();
  private runningDiscreteTasks = new Map<
    string,
    { runningTask: RunningTask; stopping: boolean }
  >();
  private discreteTaskExitHandled = new Map<string, Promise<void>>();
  private continuousTaskExitHandled = new Map<string, Promise<void>>();
  // Resolves the exit promise once the task is actually done. A takeover that
  // is still retrying must not resolve it.
  private continuousExitResolvers = new Map<string, () => void>();
  // Ids whose preRunSteps already ran. A retry must not run them again.
  private continuousPreludeDone = new Set<string>();
  // Ids already handed to the scheduler as started.
  private continuousStartPublished = new Set<string>();
  // Ids this process is retrying because the shared owner left before ready.
  private continuousTakeovers = new Set<string>();
  // Resolved when the current takeover child exits before ready.
  private continuousTakeoverAttempt = new Map<string, () => void>();
  // Keyed by producer id: a producer this process started or shares
  private readiness = new Map<string, ReadinessState>();
  // Producers that failed their check while still running: the exit must not
  // report them again, and the saved log gets the reason after the transcript
  private readinessFailures = new Map<string, Promise<void>>();
  private readinessFailureReasons = new Map<string, string>();
  // Cleanup awaits these, so an aborted command probe finishes its kill first
  private readinessProbes = new Set<Promise<void>>();
  private readinessSettled = false;
  private readySignal: ReadySignalServer | undefined;
  // The url each producer reported with its readiness signal
  private readyUrls = new Map<string, string>();
  private waitingLogged = new Set<string>();
  private cleanupPromise: Promise<void> | null = null;
  private signalHandlers: Array<[NodeJS.Signals, () => void]> = [];
  // Tasks whose runner already owns the write to
  // `<cacheDir>/terminalOutputs/<hash>` — forked processes write it as they
  // exit, and the paths that never spawn one write it inline. The backstop in
  // postRunSteps consults this so a task's output is written exactly once.
  private tasksWithPersistedOutput = new Set<string>();
  // endregion internal state

  constructor(
    private readonly hasher: TaskHasher,
    private readonly initiatingProject: string | undefined,
    private readonly initiatingTasks: Task[],
    private readonly projectGraph: ProjectGraph,
    private readonly taskGraph: TaskGraph,
    private readonly nxJson: NxJsonConfiguration,
    private readonly options: NxArgs & DefaultTasksRunnerOptions,
    private readonly bail: boolean,
    private readonly daemon: DaemonClient,
    /** What the user named; undefined means they named nothing. */
    private readonly specifiedOutputStyle: OutputStyle | undefined,
    /** What this run renders with, after defaults. */
    private readonly resolvedOutputStyle: OutputStyle,
    private readonly fullTaskGraph: TaskGraph = taskGraph,
    /** Tasks the up-front pass left to hash once the tasks they read from have run. */
    private readonly hashingDeferredTaskIds?: ReadonlySet<string>
  ) {}

  async init() {
    this.setupSignalHandlers();
    this.taskInvocationTracker?.cleanupStale();

    // Init the ForkedProcessTaskRunner, TasksSchedule, and Cache
    await Promise.all([
      this.forkedProcessTaskRunner.init(),
      this.tasksSchedule.init().then(() => {
        return this.tasksSchedule.scheduleNextTasks();
      }),
      'init' in this.cache ? this.cache.init() : null,
    ]);

    // Pass estimated timings to TUI after TasksSchedule is initialized
    if (this.tuiEnabled) {
      const estimatedTimings = this.tasksSchedule.getEstimatedTaskTimings();
      this.options.lifeCycle.setEstimatedTaskTimings(estimatedTimings);
    }
  }

  async run() {
    await this.init();

    performance.mark('task-execution:start');

    const { discrete, continuous, total } = getThreadPoolSize(
      this.options,
      this.taskGraph
    );

    process.stdout.setMaxListeners(total + defaultMaxListeners);
    process.stderr.setMaxListeners(total + defaultMaxListeners);
    process.setMaxListeners(total + defaultMaxListeners);

    const doNotSkipCache =
      this.options.skipNxCache === false ||
      this.options.skipNxCache === undefined;

    // Start continuous task loops (these run independently)
    const continuousLoops = [];
    for (let i = 0; i < continuous; ++i) {
      continuousLoops.push(this.executeContinuousTaskLoop(continuous));
    }

    // Set up forced shutdown handler
    const shutdownPromise = this.tuiEnabled
      ? new Promise((resolve) => {
          this.options.lifeCycle.registerForcedShutdownCallback(() => {
            this.stopRequested = true;
            resolve(undefined);
          });
        })
      : new Promise<void>((resolve) => {
          this.resolveStopPromise = resolve;
        });

    const coordinatorLoop = this.executeCoordinatorLoop(
      doNotSkipCache,
      discrete
    );

    await Promise.race([
      Promise.all([coordinatorLoop, ...continuousLoops]),
      shutdownPromise,
    ]);

    performance.mark('task-execution:end');
    performance.measure(
      'task-execution',
      'task-execution:start',
      'task-execution:end'
    );
    if (!this.stopRequested) {
      this.cache.removeOldCacheRecords();
      // Free function, not a cache method: `BatchProcess` writes these logs
      // whichever cache implementation is active. It no-ops under WASM, where
      // the native half does not exist.
      sweepBatchOutputs();
    }
    await this.cleanup();
    await this.dispose();

    // Public API (defaultTasksRunner) returns a plain object keyed by
    // task id. Internal state is a Map for faster lookup.
    return Object.fromEntries(this.completedTasks);
  }

  public nextBatch() {
    return this.tasksSchedule.nextBatch();
  }

  /**
   * Coordinator loop. All batch operations (hashing, cache resolution)
   * happen on this single thread — no races. Cache misses are dispatched
   * as fire-and-forget workers. Workers signal completion via
   * scheduleNextTasksAndReleaseThreads which wakes all waiting loops.
   *
   * Safety: the dispatch phase (step 5) is fully synchronous — no
   * worker can run during it. So all tasks picked up by nextTask()
   * are guaranteed to be in processedTasks from step 1.
   */
  private async executeCoordinatorLoop(
    doNotSkipCache: boolean,
    parallelism: number
  ) {
    while (true) {
      if (this.stopRequested) break;
      // On bail, start nothing new but let running tasks finish. Skip unstarted
      // discrete tasks unless stopped, so the run still reads as interrupted
      if (this.bailed) {
        await Promise.allSettled(this.pendingDiscreteWorkers);
        if (this.stopRequested) break;
        for (const task of Object.values(this.taskGraph.tasks)) {
          if (!task.continuous && !this.completedTasks.has(task.id)) {
            this.completedTasks.set(task.id, 'skipped');
            if (this.tuiEnabled) {
              this.options.lifeCycle.setTaskStatus(
                task.id,
                NativeTaskStatus.Skipped
              );
            }
          }
        }
        break;
      }

      await this.scheduleAfterReadiness();

      // 1. Hash BEFORE processAll so processTask sees hashes set, and so
      //    resolveCachedTasksBulk can look them up in the cache. Each task
      //    is hashed with its own task-specific env (project/target .env
      //    files, custom hasher env reads) — the shared batchEnv would
      //    compute a different cache key than the single-task path and
      //    risk stale cache reuse after env changes.
      {
        const { scheduledTasks } = this.tasksSchedule.getAllScheduledTasks();
        const unhashed = scheduledTasks
          .map((id) => this.taskGraph.tasks[id])
          .filter(
            (t) =>
              !t.hash &&
              this.taskGraph.dependencies[t.id].every(({ id }) =>
                this.completedTasks.has(id)
              )
          );
        if (unhashed.length > 0) {
          const perTaskEnvs: Record<string, NodeJS.ProcessEnv> = {};
          for (const task of unhashed) {
            perTaskEnvs[task.id] = getTaskSpecificEnv(task, this.projectGraph);
          }
          await hashTasks(
            this.hasher,
            this.projectGraph,
            this.fullTaskGraph,
            perTaskEnvs,
            this.taskDetails,
            unhashed
          );
        }
      }

      // 2. Bulk-resolve cache hits before processTask — avoids N
      //    lifecycle calls for tasks that will be resolved from cache.
      if (doNotSkipCache) {
        const resolved = await this.resolveCachedTasksBulk();
        if (resolved) continue;
        // A pass from a continuous loop during the waits above may have
        // admitted tasks this iteration never looked up; they must not reach
        // step 5 without a confirmed miss
        if (this.hasUnresolvedCacheableTask()) continue;
      }

      // 3. Process remaining scheduled tasks (cache misses + non-cacheable).
      this.processAllScheduledTasks();

      // 4. Handle batch executors
      const batch = this.nextBatch();
      if (batch) {
        const groupId = this.closeGroup();
        await this.applyFromCacheOrRunBatch(doNotSkipCache, batch, groupId);
        this.openGroup(groupId);
        continue;
      }

      // A task may have failed during one of the awaits above
      if (this.bailed) continue;

      // 5. Dispatch cache misses as individual workers
      while (this.pendingDiscreteWorkers.size < parallelism) {
        const task = this.tasksSchedule.nextTask((t) => !t.continuous);
        if (!task) break;
        const groupId = this.closeGroup();
        this.dispatchDiscreteWorker(doNotSkipCache, task, groupId);
      }

      // 6. Nothing left to dispatch and nothing in flight — done.
      if (
        !this.tasksSchedule.hasTasks() &&
        this.pendingDiscreteWorkers.size === 0
      ) {
        break;
      }

      // 7. Wait for a worker to finish (woken by scheduleNextTasksAndReleaseThreads)
      // A verdict that landed during this iteration found nothing parked,
      // so run its pass instead of parking
      if (this.readinessSettled) continue;
      await new Promise((res) => this.waitingForTasks.push(res));
    }
  }

  private async executeContinuousTaskLoop(continuousTaskCount: number) {
    while (true) {
      // completed all the tasks
      if (!this.tasksSchedule.hasTasks() || this.bailed || this.stopRequested) {
        return null;
      }

      await this.scheduleAfterReadiness();
      this.processAllScheduledTasks();

      const task = this.tasksSchedule.nextTask((t) => t.continuous);
      if (task) {
        // Use a separate groupId space (parallel..parallel+N) so continuous tasks
        // don't consume discrete group slots
        const groupId = this.options.parallel + this.continuousTasksStarted++;
        await this.startContinuousTask(task, groupId);

        if (this.initializingTaskIds.has(task.id)) {
          await this.continuousTaskExitHandled.get(task.id);
        }

        // all continuous tasks have been started, thread can exit
        if (this.continuousTasksStarted >= continuousTaskCount) {
          return null;
        }
        continue;
      }

      // all continuous tasks have been started, thread can exit
      if (this.continuousTasksStarted >= continuousTaskCount) {
        return null;
      }

      // block until some other task completes, then try again
      if (this.readinessSettled) continue;
      await new Promise((res) => this.waitingForTasks.push(res));
    }
  }

  private hasUnresolvedCacheableTask(): boolean {
    return this.tasksSchedule
      .getAllScheduledTasks()
      .scheduledTasks.some((id) => {
        const task = this.taskGraph.tasks[id];
        return (
          !task.continuous &&
          task.cache &&
          (!task.hash || !this.cacheMissedHashes.has(task.hash))
        );
      });
  }

  // A verdict releases tasks the schedule has not admitted yet. Whichever
  // loop wakes first runs the pass; the coordinator may be inside a batch.
  private async scheduleAfterReadiness() {
    if (this.readinessSettled) {
      this.readinessSettled = false;
      await this.scheduleNextTasksAndReleaseThreads();
    }
  }

  // region Processing Scheduled Tasks
  private async processTask(taskId: string): Promise<NodeJS.ProcessEnv> {
    const task = this.taskGraph.tasks[taskId];
    const taskSpecificEnv = getTaskSpecificEnv(task, this.projectGraph);

    if (!task.hash) {
      await hashTask(
        this.hasher,
        this.projectGraph,
        this.fullTaskGraph,
        task,
        taskSpecificEnv,
        this.taskDetails
      );
    }

    await this.options.lifeCycle.scheduleTask(task);

    return taskSpecificEnv;
  }

  public processAllScheduledTasks() {
    const { scheduledTasks } = this.tasksSchedule.getAllScheduledTasks();
    this.processTasks(scheduledTasks);
  }

  public processTasks(taskIds: string[]) {
    for (const taskId of taskIds) {
      // Task is already handled or being handled
      if (!this.processedTasks.has(taskId)) {
        this.processedTasks.set(taskId, this.processTask(taskId));
      }
    }
  }

  /**
   * Registers a task invocation and checks for loops across nested Nx
   * processes. registerTask() returns the invocation chain only when an
   * *ancestor* Nx process is already running this task — a genuine loop.
   * Sibling processes running the same task are legitimate and register
   * without complaint.
   *
   * The overrides hash rides along with the task id so the tracker can tell an
   * ancestor re-invoking a task with different arguments from one repeating
   * the same invocation.
   */
  private detectTaskInvocationLoop(task: Task): void {
    if (!this.taskInvocationTracker) return;
    if (this.registeredInvocations.has(task.id)) return;

    let chain: InvocationRecord[] | null;
    try {
      chain = this.taskInvocationTracker.registerTask(
        process.pid,
        task.id,
        hashTaskOverrides(task)
      );
    } catch {
      // Loop detection is diagnostic only; a DB failure must not fail the run
      // or be mistaken for a loop.
      return;
    }

    if (!chain) {
      this.registeredInvocations.add(task.id);
      return;
    }

    const chainDisplay = chain.map((r) => r.taskId).join(' -> ');
    output.error({
      title: 'Recursive task invocation detected',
      bodyLines: [
        `Nx detected a recursive loop of task invocations:`,
        ``,
        `  ${chainDisplay} -> ${task.id}`,
        ``,
        `Task "${task.id}" was already invoked by a parent Nx process in this chain.`,
        `This typically happens when a task's command (e.g., "nx ${task.target.target} ${task.target.project}")`,
        `triggers a chain of tasks that eventually re-invokes itself.`,
        ``,
        `To fix this, review the command configuration for the tasks in the chain above.`,
      ],
    });
    process.exit(1);
  }

  private releaseTaskInvocation(task: Task): void {
    if (!this.registeredInvocations.delete(task.id)) return;
    try {
      this.taskInvocationTracker?.unregisterTask(process.pid, task.id);
    } catch {
      // Diagnostic only, like registration. A leftover row is swept as stale.
    }
  }

  // endregion Processing Scheduled Tasks

  // region Applying Cache

  private async applyCachedResults(tasks: Task[]): Promise<TaskResult[]> {
    const cacheableTasks = tasks.filter((t) => t.cache);
    if (cacheableTasks.length === 0) return [];

    const cacheHits = await this.fetchCacheHits(cacheableTasks);
    if (cacheHits.length === 0) return [];

    return this.finalizeCacheHits(cacheHits);
  }

  /**
   * Batch cache lookup + filter to successful entries. Handles both
   * local (one rarray SQL call) and remote (parallel HTTP retrievals)
   * inside DbCache.getBatch.
   */
  private async fetchCacheHits(tasks: Task[]): Promise<CacheHit[]> {
    const tasksToQuery = tasks.filter(
      (t) => t.hash && !this.cacheMissedHashes.has(t.hash)
    );
    if (tasksToQuery.length === 0) return [];

    const batchResults = await this.cache.getBatch(tasksToQuery);
    const cacheHits: CacheHit[] = [];
    for (const task of tasksToQuery) {
      const cachedResult = batchResults.get(task.hash);
      // Replay a cached result only under the same condition it was cached
      // under (shouldCacheTaskResult): successes always, failures only when
      // NX_CACHE_FAILURES is enabled. Otherwise cached failures would be
      // written but never read back.
      if (cachedResult && this.shouldCacheTaskResult(task, cachedResult.code)) {
        cacheHits.push({ task, cachedResult });
      } else {
        this.cacheMissedHashes.add(task.hash);
      }
    }
    return cacheHits;
  }

  /**
   * For each confirmed cache hit: decide whether to copy outputs from
   * the cache (skipping if the on-disk outputs already match the
   * recorded hash), copy in parallel, derive the task status, print
   * terminal output, and return the assembled results.
   */
  private async finalizeCacheHits(
    cacheHits: CacheHit[]
  ): Promise<TaskResult[]> {
    // Batch-check which tasks need outputs copied from cache. Remote
    // cache entries come pre-restored to their output dirs when the
    // db cache is on, so we only check ones that aren't.
    const usingDbCache = dbCacheEnabled();
    const tasksNeedingOutputCheck = cacheHits.filter(
      ({ task, cachedResult }) =>
        task.outputs.length > 0 && (!cachedResult.remote || !usingDbCache)
    );
    const shouldCopyMap = await this.shouldCopyOutputsFromCacheBatch(
      tasksNeedingOutputCheck.map(({ task }) => ({
        outputs: task.outputs,
        hash: task.hash,
      }))
    );

    // Copy outputs in parallel for tasks that need it.
    await Promise.all(
      cacheHits.map(async ({ task, cachedResult }) => {
        if (shouldCopyMap.get(task.hash)) {
          const files = await this.cache.copyFilesFromCache(
            task.hash,
            cachedResult,
            task.outputs
          );
          if (files) this.copiedOutputFiles.set(task.id, files);
        }
      })
    );

    // Derive status, print terminal output, build results.
    const results: TaskResult[] = [];
    for (const { task, cachedResult } of cacheHits) {
      const shouldCopy = shouldCopyMap.get(task.hash) ?? false;
      // A cached failure (only replayed when NX_CACHE_FAILURES is enabled) is
      // reported as a plain failure so exit codes, run summaries, and the TUI
      // treat it as a failed run rather than a successful cache hit. Reporting
      // it as 'failure' also ensures its terminal output is always printed,
      // which the cache statuses suppress for non-initiating projects.
      const status: TaskStatus =
        cachedResult.code !== 0
          ? 'failure'
          : cachedResult.remote
            ? 'remote-cache'
            : shouldCopy
              ? 'local-cache'
              : 'local-cache-kept-existing';

      this.options.lifeCycle.printTaskTerminalOutput(
        task,
        status,
        cachedResult.terminalOutput
      );

      results.push({
        task,
        code: cachedResult.code,
        status,
        terminalOutput: cachedResult.terminalOutput,
      });
    }

    return results;
  }

  /**
   * Coordinator wrapper around {@link resolveCachedTasks}: peeks at
   * scheduledTasks (without removing anything from the schedule),
   * filters to cacheable hashed discrete candidates, and delegates the
   * cache fetch + lifecycle to the public method. Returns true if any
   * tasks were resolved.
   *
   * The coordinator relies on this running unconditionally (when cache
   * is enabled): tasks dispatched in step 5 via runTaskDirectly skip
   * their own cache lookup on the assumption that this has already
   * confirmed them as misses. Excluding cacheMissedHashes preserves that
   * invariant — every dispatched hash was queried exactly once — but
   * don't add other length-based bails.
   */
  private async resolveCachedTasksBulk(): Promise<boolean> {
    const { scheduledTasks } = this.tasksSchedule.getAllScheduledTasks();

    const candidates: Task[] = [];
    for (const id of scheduledTasks) {
      const task = this.taskGraph.tasks[id];
      if (
        task.hash &&
        !this.cacheMissedHashes.has(task.hash) &&
        !task.continuous &&
        task.cache
      ) {
        candidates.push(task);
      }
    }
    if (candidates.length === 0) return false;

    // postRunSteps → complete() → tasksSchedule.complete() will filter
    // resolved hits out of scheduledTasks before we return, so there's
    // no need to mutate the schedule here.
    const groupId = this.closeGroup();
    try {
      const results = await this.resolveCachedTasks(true, candidates, groupId);
      return results.length > 0;
    } finally {
      this.openGroup(groupId);
    }
  }

  // endregion Applying Cache

  // region Batch
  /**
   * Hash all batch tasks and resolve cache hits topologically.
   *
   * Walks the task graph level by level. A deferred task (its hash reads
   * another task's outputs) behind an upstream batch task that still has to
   * run is never looked up yet:
   * - behind a non-cacheable task only, it is held back for a later wave,
   *   where it hashes after that task ran;
   * - behind a cache miss, it runs in this wave and re-hashes after execution.
   * Every task run in this wave gets a hash first, for Cloud's startTasks.
   */
  private async applyBatchCachedResults(
    batch: Batch,
    doNotSkipCache: boolean,
    groupId: number
  ): Promise<{
    cachedResults: TaskResult[];
    tasksToRun: Task[];
    /** Run without a cache lookup; hash again once their inputs exist. */
    rehashAfterRun: Set<string>;
  }> {
    const cachedResults: TaskResult[] = [];
    const rehashAfterRun = new Set<string>();
    const tasks = Object.values(batch.taskGraph.tasks);

    if (!doNotSkipCache) {
      // Cache skipped — just hash so startTasks has valid hashes
      await this.hashBatchTasks(tasks);
      return { cachedResults, tasksToRun: tasks, rehashAfterRun };
    }

    const toRun = new Map<string, Task>();
    // Neither restored nor run in this wave; a later wave picks them up.
    const heldBack = new Set<string>();
    // Tasks with a cache miss / a non-cacheable task upstream that still has
    // to run in this wave.
    const behindMiss = new Set<string>();
    const behindUncacheable = new Set<string>();
    const pending = (id: string, cacheable: boolean) =>
      toRun.has(id) && !!toRun.get(id).cache === cacheable;

    await walkTaskGraph(batch.taskGraph, async (levelIds) => {
      const runNow: Task[] = [];
      const lookUp: Task[] = [];
      for (const id of levelIds) {
        const task = batch.taskGraph.tasks[id];
        const deps = batch.taskGraph.dependencies[id].map((dep) => dep.id);
        if (deps.some((dep) => heldBack.has(dep))) {
          heldBack.add(id);
          continue;
        }

        const afterMiss = deps.some(
          (dep) => behindMiss.has(dep) || pending(dep, true)
        );
        const afterUncacheable = deps.some(
          (dep) => behindUncacheable.has(dep) || pending(dep, false)
        );
        if (afterMiss) behindMiss.add(id);
        if (afterUncacheable) behindUncacheable.add(id);

        const deferred = this.hashingDeferredTaskIds?.has(id);
        if (deferred && afterMiss) {
          runNow.push(task);
          toRun.set(id, task);
          rehashAfterRun.add(id);
        } else if (deferred && afterUncacheable) {
          heldBack.add(id);
        } else {
          lookUp.push(task);
        }
      }

      await this.hashBatchTasks([...runNow, ...lookUp]);

      if (lookUp.length > 0) {
        const cacheResults = await this.applyCachedResults(lookUp);
        const cachedIds = new Set(cacheResults.map((r) => r.task.id));
        cachedResults.push(...cacheResults);

        if (cacheResults.length > 0) {
          const cachedTasks = cacheResults.map((r) => r.task);
          await Promise.all(
            cachedTasks.map((task) => this.options.lifeCycle.scheduleTask(task))
          );
          await this.preRunSteps(cachedTasks, { groupId });
          // Replayed from the cache — don't write the results back.
          await this.postRunSteps(cacheResults, false, groupId);
        }

        for (const task of lookUp) {
          if (!cachedIds.has(task.id)) {
            toRun.set(task.id, task);
          }
        }
      }
    });

    return { cachedResults, tasksToRun: [...toRun.values()], rehashAfterRun };
  }

  private async hashBatchTasks(tasks: Task[]): Promise<void> {
    // Batch executors run every task in the same forked process, but
    // each task still has its own .env files / custom-hasher env — use
    // task-specific env for hashing so the cache key matches the
    // single-task path.
    const perTaskEnvs: Record<string, NodeJS.ProcessEnv> = {};
    for (const task of tasks) {
      perTaskEnvs[task.id] = getTaskSpecificEnv(task, this.projectGraph);
    }
    await hashTasks(
      this.hasher,
      this.projectGraph,
      this.fullTaskGraph,
      perTaskEnvs,
      this.taskDetails,
      tasks
    );
  }

  public async applyFromCacheOrRunBatch(
    doNotSkipCache: boolean,
    batch: Batch,
    groupId: number
  ): Promise<TaskResult[]> {
    if (this.bailed || this.stopRequested) {
      return [];
    }
    const applyFromCacheOrRunBatchStart = performance.mark(
      'TaskOrchestrator-apply-from-cache-or-run-batch:start'
    );
    const taskIds = Object.keys(batch.taskGraph.tasks);

    this.options.lifeCycle.registerRunningBatch?.(batch.id, {
      executorName: batch.executorName,
      taskIds,
    });

    // Each wave restores or runs what it can; tasks held back for a later
    // wave (or left out by the executor) stay incomplete and go again.
    const results: TaskResult[] = [];
    let taskGraph = batch.taskGraph;
    while (
      Object.keys(taskGraph.tasks).length > 0 &&
      !this.bailed &&
      !this.stopRequested
    ) {
      results.push(
        ...(await this.runBatchWave(
          doNotSkipCache,
          { ...batch, taskGraph },
          groupId
        ))
      );
      this.forkedProcessTaskRunner.cleanUpBatchProcesses();
      taskGraph = removeTasksFromTaskGraph(
        taskGraph,
        Object.keys(taskGraph.tasks).filter((id) => this.completedTasks.has(id))
      );
    }

    // A member skipped outside a wave's run (a dependency failed) gets no result
    // from it; agents expect one per task, as runTaskDirectly returns.
    const returned = new Set(results.map((result) => result.task.id));
    for (const taskId of taskIds) {
      if (
        !returned.has(taskId) &&
        this.completedTasks.get(taskId) === 'skipped'
      ) {
        results.push({
          task: batch.taskGraph.tasks[taskId],
          code: 1,
          status: 'skipped',
          terminalOutput: '',
        });
      }
    }

    // Once, after every wave: an earlier status would end the batch in the TUI.
    const hasFailures = taskIds.some((taskId) => {
      const status = this.completedTasks.get(taskId);
      return status === 'failure' || status === 'skipped';
    });
    this.options.lifeCycle.setBatchStatus?.(
      batch.id,
      hasFailures ? BatchStatus.Failure : BatchStatus.Success
    );

    const applyFromCacheOrRunBatchEnd = performance.mark(
      'TaskOrchestrator-apply-from-cache-or-run-batch:end'
    );
    performance.measure(
      'TaskOrchestrator-apply-from-cache-or-run-batch',
      applyFromCacheOrRunBatchStart.name,
      applyFromCacheOrRunBatchEnd.name
    );
    return results;
  }

  private async runBatchWave(
    doNotSkipCache: boolean,
    batch: Batch,
    groupId: number
  ): Promise<TaskResult[]> {
    const tasks = Object.values(batch.taskGraph.tasks);

    const {
      cachedResults,
      tasksToRun: wave,
      rehashAfterRun,
    } = await this.applyBatchCachedResults(batch, doNotSkipCache, groupId);

    // Cached tasks were started and completed inside applyBatchCachedResults;
    // a member skipped meanwhile (a dependency failed) must not run either
    const tasksToRun = wave.filter((t) => !this.completedTasks.has(t.id));
    if (tasksToRun.length > 0) {
      await Promise.all(
        tasksToRun.map((task) => this.options.lifeCycle.scheduleTask(task))
      );
      await this.preRunSteps(tasksToRun, { groupId });
    }

    // Phase 2: Run this wave's tasks, then re-hash those run without a lookup
    let batchResults: TaskResult[] = [];

    // Read again: a member can be skipped while the hooks above ran
    const runIds = new Set(
      tasksToRun.filter((t) => !this.completedTasks.has(t.id)).map((t) => t.id)
    );
    if (runIds.size > 0) {
      const runGraph = removeTasksFromTaskGraph(
        batch.taskGraph,
        tasks.filter((t) => !runIds.has(t.id)).map((t) => t.id)
      );

      for (const task of Object.values(runGraph.tasks)) {
        this.detectTaskInvocationLoop(task);
      }

      batchResults = await this.runBatch(
        {
          id: batch.id,
          executorName: batch.executorName,
          taskGraph: runGraph,
        },
        this.batchEnv,
        groupId
      );

      // Re-hash tasks that read dep outputs — those outputs are now on disk
      const tasksToRehash = batchResults
        .filter(
          (r) =>
            rehashAfterRun.has(r.task.id) &&
            (r.status === 'success' || r.status === 'failure')
        )
        .map((r) => r.task);
      if (tasksToRehash.length > 0) {
        // hashTasks skips tasks that already have a hash — clear the
        // preliminary hashes so these tasks actually get re-hashed
        for (const task of tasksToRehash) {
          task.hash = undefined;
          task.hashDetails = undefined;
        }
        await this.hashBatchTasks(tasksToRehash);
      }
    }

    if (batchResults.length > 0) {
      await this.postRunSteps(batchResults, doNotSkipCache, groupId);
    }

    return [...cachedResults, ...batchResults];
  }

  private async runBatch(
    batch: Batch,
    env: NodeJS.ProcessEnv,
    groupId: number
  ): Promise<TaskResult[]> {
    const runBatchStart = performance.mark('TaskOrchestrator-run-batch:start');
    let batchProcess: BatchProcess | undefined;
    let workerLogAnnounced = false;
    try {
      batchProcess = await this.forkedProcessTaskRunner.forkProcessForBatch(
        batch,
        this.projectGraph,
        this.fullTaskGraph,
        env,
        this.printsBatchOutput()
      );

      // Stream output from batch process to the batch
      batchProcess.onOutput((output) => {
        this.options.lifeCycle.appendBatchOutput?.(batch.id, output);
      });

      // Stream task results as they complete
      // Heavy operations (caching, scheduling, complete) happen at batch-end in postRunSteps
      batchProcess.onTaskResults((taskId, result) => {
        const task = this.taskGraph.tasks[taskId];
        const status = resolveBatchTaskStatus(result);

        // Append before print so printTaskTerminalOutput finds the PTY already
        // populated and no-ops; reversing the order writes terminalOutput twice.
        if (result.terminalOutput) {
          this.options.lifeCycle.appendTaskOutput(
            taskId,
            result.terminalOutput,
            false
          );
        }

        // Skipped tasks didn't run, so they have no terminal output and don't
        // need a per-task PTY — calling printTaskTerminalOutput would otherwise
        // allocate one just to write a cursor-hide escape.
        //
        // When the batch is being folded, printing is deferred to batch end
        // (printGroupedBatchOutput), which always renders each task through the
        // life cycle and adds the worker's whole log as a fold when the run
        // asked for full output or any task failed, was stopped or was never
        // reached.
        if (status !== 'skipped' && !shouldGroupBatchOutput()) {
          this.options.lifeCycle.printTaskTerminalOutput(
            task,
            status,
            result.terminalOutput ?? ''
          );
        }

        task.startTime = result.startTime;
        task.endTime = result.endTime;

        if (result.startTime && result.endTime) {
          this.options.lifeCycle.setTaskTiming?.(
            taskId,
            result.startTime,
            result.endTime
          );
        }
        this.options.lifeCycle.setTaskStatus(taskId, parseTaskStatus(status));
      });

      const results = await batchProcess.getResults();
      const batchResultEntries = Object.entries(results);

      const taskResults = batchResultEntries.map(([taskId, result]) => {
        const task = this.taskGraph.tasks[taskId];
        task.startTime = result.startTime;
        task.endTime = result.endTime;
        const status = resolveBatchTaskStatus(result);
        return {
          code: status === 'success' ? 0 : 1,
          task,
          status,
          terminalOutput: result.terminalOutput,
        };
      });

      // The capture stream buffers, so both readers below would otherwise be
      // racing bytes that have not reached the file yet.
      await batchProcess.flushCapturedOutput();

      if (shouldGroupBatchOutput()) {
        this.renderBatchOutputSafely(batch.id, () =>
          this.printGroupedBatchOutput(
            batch,
            taskResults,
            batchProcess.getCapturedOutputPath()
          )
        );
      }

      workerLogAnnounced = this.announceBatchWorkerLog(
        batch.id,
        taskResults,
        batchProcess.getCapturedOutputPath()
      );
      return taskResults;
    } catch (e) {
      const isBatchStopping = this.stopRequested;

      const taskResults = Object.keys(batch.taskGraph.tasks).map((taskId) => {
        const task = this.taskGraph.tasks[taskId];
        if (isBatchStopping) {
          task.endTime = Date.now();
        }
        return {
          task,
          code: 1,
          status: (isBatchStopping ? 'stopped' : 'failure') as TaskStatus,
          terminalOutput: isBatchStopping ? '' : (e.stack ?? e.message ?? ''),
        };
      });

      await batchProcess?.flushCapturedOutput();

      workerLogAnnounced = this.announceBatchWorkerLog(
        batch.id,
        taskResults,
        batchProcess?.getCapturedOutputPath()
      );

      // The worker died without reporting results, so nothing was attributed to
      // a task and no per-task output ran. Everything it wrote went to
      // stdout/stderr, held back under grouping - surface it as one fold. Under
      // a style that prints nothing there is no fold; the log is announced by
      // path above instead. Outside both, it already streamed live. This
      // matters just as much when the batch was stopped: every task
      // is marked stopped whether or not it finished, so the log is the only
      // record of what got through. Only the exit-code error is dropped there,
      // since it restates the cancellation.
      if (
        shouldGroupBatchOutput() &&
        printsTaskOutput(this.resolvedOutputStyle)
      ) {
        const capturedOutputPath = batchProcess?.getCapturedOutputPath();
        const trailer = isBatchStopping ? undefined : e.message;
        if (capturedOutputPath || trailer) {
          this.renderBatchOutputSafely(batch.id, () =>
            this.printBatchFold(batch, taskResults, {
              capturedOutputPath,
              trailer,
            })
          );
        }
      }

      return taskResults;
    } finally {
      // Kept only when something failed and the log was announced; an all-green
      // batch's chatter explains nothing and would sit in `batchOutputs/` until
      // the sweep.
      if (!workerLogAnnounced) {
        batchProcess?.discardCapturedOutput();
      }
      const runBatchEnd = performance.mark('TaskOrchestrator-run-batch:end');
      performance.measure(
        'TaskOrchestrator-run-batch',
        runBatchStart.name,
        runBatchEnd.name
      );
    }
  }

  /**
   * Under the TUI, batch worker output reaches only the batch's pane, which
   * closes with the batch (or the TUI, if pinned), so it is captured instead.
   */
  private printsBatchOutput(): boolean {
    return printsTaskOutput(this.resolvedOutputStyle) && !this.tuiEnabled;
  }

  /**
   * Tells the life cycle where the batch worker's own log is, when something
   * failed and its output was not printed as it streamed.
   *
   * The path is announced rather than the bytes copied into a task: one worker
   * produces one log, it explains the batch rather than any single task, and a
   * task's own output file is read back verbatim on a cache hit.
   */
  private announceBatchWorkerLog(
    batchId: string,
    results: { status: TaskStatus }[],
    capturedOutputPath: string | undefined
  ): boolean {
    if (!capturedOutputPath || this.printsBatchOutput()) {
      return false;
    }
    const failed = results.some((r) => batchWorkerLogExplains(r.status));
    if (!failed) {
      return false;
    }
    // The path is minted when the file is opened, before any byte reaches it,
    // so a capture that failed on its first write leaves one that exists and is
    // empty. Announcing that offers the reader an address holding nothing.
    // Checked after the flush, so the size is what a reader will actually see.
    if (!hasContent(capturedOutputPath)) {
      return false;
    }
    this.options.lifeCycle.batchOutputAvailable?.(batchId, capturedOutputPath);
    return true;
  }

  /**
   * Rendering a batch's output must never change the batch's results. A throw
   * from the printer would otherwise land in `runBatch`'s own error handling:
   * on the resolved path it rewrites every task to `failure` with the printer's
   * stack as its output — reporting a green build red to the life cycles and Nx
   * Cloud — and on the crash path it escapes `runBatch`, replacing the built
   * failure results with the printer's error. Both call sites degrade to a
   * warning here instead.
   */
  private renderBatchOutputSafely(batchId: string, render: () => void) {
    try {
      render();
    } catch (e) {
      output.warn({
        title: `Could not render output for batch ${batchId}`,
        bodyLines: [e.message],
      });
    }
  }

  /**
   * Prints a completed batch's output once, under log grouping. Live forwarding
   * was suppressed while grouping, so this is the only copy — which is why the
   * requested output style has to reach this path rather than stopping at the
   * life cycle.
   *
   * Two things are rendered, and they answer different questions.
   *
   * Every task always renders through the life cycle, exactly as in a non-batch
   * run - failures in full, successes collapsed to a line for run-many, plus the
   * initiating project in full for run-one. That is what attributes output to a
   * task, and it is the only place some of it exists: `@nx/jest` synthesizes
   * each task's `terminalOutput` from an aggregated result and never writes
   * those per-project summaries to the worker's stdio at all.
   *
   * The worker's whole captured log is rendered as a fold above them when the
   * run asked for full output, or when any task failed, was stopped or was
   * never reached.
   * A diagnostic that explains a failure is routinely one no task claimed:
   * `@nx/maven`'s batch impl writes its exit-code dump and failed-task outputs
   * to the worker's stderr via `console.error`, and the Maven JVM it spawns
   * points slf4j at `System.out` because its own stderr carries the result
   * protocol - two layers, two streams, both captured and neither attributed to
   * a task - and `@nx/gradle` emits configuration-phase errors before the first
   * `> Task :x:y` header tells it which task to attribute to. Both catch their
   * own crash and backfill task results, so the batch resolves and lands here
   * rather than in the caller's failure path.
   *
   * Rendering both duplicates some bytes, deliberately. `@nx/maven` and
   * `@nx/gradle` tee each task's output into the worker's stdio on the way to
   * `terminalOutput`, so a failing task's body appears in the fold and again in
   * its own block. That is bounded on the default style, where successes
   * collapse to a line each and a crashed batch backfills a short
   * `e.toString()` rather than a body, so the case with the largest fold
   * duplicates the least. Under a full-output style it is not bounded: every
   * task prints in full beside a log that already contains it, which is the
   * price of that style asking for everything. What it buys either way is
   * attribution the fold cannot express. The
   * alternative, letting the fold replace per-task rendering, silently dropped
   * `@nx/jest`'s summaries and is what this shape exists to avoid.
   *
   * A batch that never reported results is handled by the caller instead.
   */
  private printGroupedBatchOutput(
    batch: Batch,
    taskResults: TaskResult[],
    capturedOutputPath: string | undefined
  ) {
    // Reads `resolvedOutputStyle` - what the run actually renders with. The
    // streaming decision deliberately reads `specifiedOutputStyle` instead,
    // since it has to tell a named style from an inferred default. `this.options`
    // has its own `outputStyle`, merged from `nx.json`'s tasksRunnerOptions, so
    // the two disagree whenever a style is configured there but not named on the
    // command line.
    const printsFullOutput = printsFullTaskOutput({
      verbose: this.options.verbose,
      outputStyle: this.resolvedOutputStyle,
    });
    const batchOwnsTheDiagnostic = taskResults.some((r) =>
      batchWorkerLogExplains(r.status)
    );
    if (
      printsTaskOutput(this.resolvedOutputStyle) &&
      (printsFullOutput || batchOwnsTheDiagnostic) &&
      capturedOutputPath
    ) {
      // No redirect lines: every task renders itself below, so there is nothing
      // to redirect anyone to.
      this.printBatchFold(
        batch,
        taskResults,
        { capturedOutputPath },
        { redirectLines: false }
      );
    }

    for (const { task, status, terminalOutput } of taskResults) {
      if (status !== 'skipped') {
        this.options.lifeCycle.printTaskTerminalOutput(
          task,
          status,
          terminalOutput ?? ''
        );
      }
    }
  }

  /**
   * Renders a batch's whole output as one fold, plus — unless `redirectLines`
   * is off — a line per task pointing at it. The fold is labelled with the
   * executor and a run-unique id (the same
   * executor can run more than one batch), rather than an arbitrary task. Safe
   * to write to `output` directly: grouping implies GitHub Actions implies a
   * non-TTY, static lifecycle.
   */
  private printBatchFold(
    batch: Batch,
    taskResults: TaskResult[],
    body: { capturedOutputPath?: string; trailer?: string },
    { redirectLines = true }: { redirectLines?: boolean } = {}
  ) {
    // batch.id is already `<executor> <n>`, numbered per executor when the batch
    // was scheduled. Deriving a second number here would drift from it, since
    // only batches that render a fold would be counted. The suffix disambiguates
    // re-runs of the same batch rather than replacing the id, so it cannot.
    const renders = (this.batchFoldRenders.get(batch.id) ?? 0) + 1;
    this.batchFoldRenders.set(batch.id, renders);
    const label =
      renders === 1 ? `batch ${batch.id}` : `batch ${batch.id}:${renders}`;
    const worst = taskResults.some((r) => r.status === 'failure')
      ? 'failure'
      : taskResults.some((r) => r.status === 'stopped')
        ? 'stopped'
        : taskResults.some((r) => r.status === 'skipped')
          ? 'skipped'
          : 'success';
    output.logBatchGroup(label, body, worst);
    if (!redirectLines) {
      return;
    }
    for (const { task, status } of taskResults) {
      if (status !== 'skipped') {
        output.logCommandRedirect(
          getPrintableCommandArgsForTask(task).join(' '),
          status,
          `(output in "${label}" above)`
        );
      }
    }
  }

  // endregion Batch

  // region Single Task

  /**
   * Bulk-resolve cache hits for a set of tasks: fetch cached entries,
   * copy outputs as needed, fire lifecycle, and return the TaskResults
   * for the hits. Tasks that aren't in the cache (or aren't cacheable)
   * are silently omitted from the return value — callers are responsible
   * for running those via {@link runTaskDirectly}.
   *
   * Fires scheduleTask lifecycle for hits that haven't been through
   * processTasks yet. That's a coordinator gap-filler and a no-op for
   * callers that process their tasks first.
   *
   * The caller provides `groupId` — cache hits share one slot since they
   * don't actually compete for parallelism.
   */
  async resolveCachedTasks(
    doNotSkipCache: boolean,
    tasks: Task[],
    groupId: number
  ): Promise<TaskResult[]> {
    if (!doNotSkipCache || tasks.length === 0) return [];

    const cacheableTasks = tasks.filter((t) => t.cache);
    if (cacheableTasks.length === 0) return [];

    // Wait for any queued processTask promises to settle so task.hash is
    // populated before cache.getBatch maps it into a Rust String.
    await Promise.all(cacheableTasks.map((t) => this.processedTasks.get(t.id)));

    const cacheHits = await this.fetchCacheHits(cacheableTasks);
    if (cacheHits.length === 0) return [];

    // scheduleTask lifecycle for hits the coordinator resolved before
    // processAllScheduledTasks could fire it. No-op for callers that
    // already ran processTasks (every hit is in processedTasks).
    await Promise.all(
      cacheHits
        .filter(({ task }) => !this.processedTasks.has(task.id))
        .map(({ task }) => this.options.lifeCycle.scheduleTask(task))
    );

    const hitTasks = cacheHits.map((h) => h.task);
    await this.preRunSteps(hitTasks, { groupId });
    const results = await this.finalizeCacheHits(cacheHits);
    // Replayed from the cache — don't write the results back.
    await this.postRunSteps(results, false, groupId);
    return results;
  }

  /**
   * Fire a discrete-task worker and track it in pendingDiscreteWorkers until
   * it settles. Uses runTaskDirectly (not applyFromCacheOrRun*) because
   * resolveCachedTasksBulk already confirmed this task is a cache miss —
   * another lookup would re-query the DB and (for Nx Cloud users) repeat
   * the remote HTTP retrieval.
   */
  private dispatchDiscreteWorker(
    doNotSkipCache: boolean,
    task: Task,
    groupId: number
  ): void {
    const worker = this.runTaskDirectly(doNotSkipCache, task, groupId)
      .catch((e) =>
        this.handleDiscreteWorkerFailure(doNotSkipCache, task, groupId, e)
      )
      .finally(() => {
        this.openGroup(groupId);
        this.pendingDiscreteWorkers.delete(worker);
        // Wake coordinator — the delete above may satisfy the exit condition
        // (pendingDiscreteWorkers.size === 0) that was missed when
        // scheduleNextTasksAndReleaseThreads fired earlier.
        this.releaseThreads();
      });
    this.pendingDiscreteWorkers.add(worker);
  }

  /**
   * Route a worker rejection (e.g. remote cache errors) through the normal
   * failure path instead of letting it become an unhandled promise. Guard
   * against double-finalize: completeTasks() populates `completedTasks`,
   * so a rejection arriving after postRunSteps has already finalized the
   * task must not run postRunSteps again.
   */
  private async handleDiscreteWorkerFailure(
    doNotSkipCache: boolean,
    task: Task,
    groupId: number,
    e: any
  ): Promise<void> {
    if (this.completedTasks.has(task.id)) return;
    const terminalOutput = e?.message ?? String(e);
    // The worker rejected, so whatever the runner was going to leave on disk
    // either never landed or can't be trusted. Hand the file back to
    // postRunSteps so the failure itself is what the task's output path holds.
    this.tasksWithPersistedOutput.delete(task.id);
    this.options.lifeCycle.printTaskTerminalOutput(
      task,
      'failure',
      terminalOutput
    );
    await this.postRunSteps(
      [{ task, status: 'failure', terminalOutput }],
      doNotSkipCache,
      groupId
    );
  }

  /**
   * Spawn and wait on a task's child process once its ready dependencies are
   * ready, with no cache lookup. Callers must have already confirmed the task
   * is a cache miss (or disabled caching entirely).
   */
  async runTaskDirectly(
    doNotSkipCache: boolean,
    task: Task,
    groupId: number
  ): Promise<TaskResult> {
    // Wait for task to be processed
    const taskSpecificEnv = await this.processedTasks.get(task.id);

    const waitError: Error | null = await this.waitForReadyDependencies(
      task
    ).then(
      () => null,
      (e) => e
    );
    // Skipped by a failed dependency's propagation while waiting
    if (this.completedTasks.has(task.id)) {
      return {
        task,
        code: 1,
        status: this.completedTasks.get(task.id),
        terminalOutput: '',
      };
    }
    if (waitError instanceof ProducerFailedError) {
      await this.skipWaiter(task, groupId);
      return { task, code: 1, status: 'skipped', terminalOutput: '' };
    }
    if (waitError) {
      await this.failTaskBeforeStart(task, groupId, waitError, doNotSkipCache);
      return {
        task,
        code: 1,
        status: 'failure',
        terminalOutput: waitError.message,
      };
    }

    await this.preRunSteps([task], { groupId });

    const pipeOutput = await this.pipeOutputCapture(task);
    const temporaryOutputPath = this.cache.temporaryOutputPath(task);
    // `summary` prints log paths rather than logs, and `shouldStreamOutput`
    // would otherwise stream the initiating project's output in full - the one
    // task a run-one is most likely to have. Continuous tasks are deliberately
    // NOT suppressed the same way; see `startContinuousTask`.
    const streamOutput =
      isStaticOutputStyle(this.specifiedOutputStyle) ||
      !printsTaskOutput(this.resolvedOutputStyle)
        ? false
        : shouldStreamOutput(task, this.initiatingProject);

    const env = pipeOutput
      ? getEnvVariablesForTask(
          task,
          taskSpecificEnv,
          getForceColorForChild(),
          this.options.skipNxCache,
          this.options.captureStderr,
          null,
          null
        )
      : getEnvVariablesForTask(
          task,
          taskSpecificEnv,
          undefined,
          this.options.skipNxCache,
          this.options.captureStderr,
          temporaryOutputPath,
          streamOutput
        );
    Object.assign(env, this.getReadyUrlEnv(task));

    let resolveDiscreteExit: () => void;
    const discreteExitHandled = new Promise<void>(
      (r) => (resolveDiscreteExit = r)
    );
    this.discreteTaskExitHandled.set(task.id, discreteExitHandled);

    try {
      let result: TaskResult;
      try {
        this.detectTaskInvocationLoop(task);

        const childProcess = await this.runTask(
          task,
          streamOutput,
          env,
          temporaryOutputPath,
          pipeOutput
        );
        this.runningDiscreteTasks.set(task.id, {
          runningTask: childProcess,
          stopping: false,
        });

        // Rejects if run-commands cannot start or a forked child died before
        // writing its log, so postRunSteps writes the log instead
        const { code, terminalOutput } = await childProcess
          .getResults()
          .catch((e) => {
            this.tasksWithPersistedOutput.delete(task.id);
            return { code: 1, terminalOutput: e?.message ?? String(e) };
          });
        const isStopping =
          this.runningDiscreteTasks.get(task.id)?.stopping ?? false;
        this.runningDiscreteTasks.delete(task.id);

        result = {
          task,
          code,
          status: isStopping ? 'stopped' : code === 0 ? 'success' : 'failure',
          terminalOutput,
        };
      } catch (e) {
        // Record the failure before the exit settles, since cleanup awaits the
        // exit to let endTasks finish before run() returns
        await this.handleDiscreteWorkerFailure(
          doNotSkipCache,
          task,
          groupId,
          e
        );
        return {
          task,
          code: 1,
          status: 'failure',
          terminalOutput: e?.message ?? String(e),
        };
      }
      // A failed postRunSteps rejects to the caller. dispatchDiscreteWorker
      // handles it, and handling it here too prints the failure twice
      await this.postRunSteps([result], doNotSkipCache, groupId);
      return result;
    } finally {
      this.discreteTaskExitHandled.delete(task.id);
      resolveDiscreteExit!();
    }
  }

  private async runTask(
    task: Task,
    streamOutput: boolean,
    env: { [p: string]: string | undefined; TZ?: string },
    temporaryOutputPath: string,
    pipeOutput: boolean
  ): Promise<RunningTask> {
    const shouldPrefix =
      streamOutput &&
      process.env.NX_PREFIX_OUTPUT === 'true' &&
      !this.tuiEnabled;
    const targetConfiguration = getTargetConfigurationForTask(
      task,
      this.projectGraph
    );
    if (
      process.env.NX_RUN_COMMANDS_DIRECTLY !== 'false' &&
      targetConfiguration.executor === 'nx:run-commands'
    ) {
      try {
        const { schema } = getExecutorForTask(task, this.projects);
        const combinedOptions = combineOptionsForExecutor(
          task.overrides as Options,
          task.target.configuration ?? targetConfiguration.defaultConfiguration,
          targetConfiguration,
          schema,
          task.target.project,
          relative(task.projectRoot ?? workspaceRoot, process.cwd()),
          process.env.NX_VERBOSE_LOGGING === 'true'
        );
        if (streamOutput) {
          const args = getPrintableCommandArgsForTask(task);
          output.logCommand(args.join(' '));
        }
        const runCommandsOptions = {
          ...combinedOptions,
          usePty:
            this.tuiEnabled ||
            (!this.tasksSchedule.hasTasks() &&
              this.runningContinuousTasks.size === 0),
          streamOutput: streamOutput && !shouldPrefix,
        };

        // The TUI discards stderr, so run-commands warnings go to the task output
        const warnings: string[] = [];
        // As in a forked run, run-commands builds its env on the task env
        const runningTask = await runCommands(
          runCommandsOptions,
          {
            root: workspaceRoot, // only root is needed in runCommands
          } as any,
          task,
          env,
          this.tuiEnabled ? (message) => warnings.push(message) : undefined
        );

        this.runningRunCommandsTasks.set(task.id, runningTask);
        runningTask.onExit(() => {
          this.runningRunCommandsTasks.delete(task.id);
        });

        if (shouldPrefix) {
          const color = getColor(task.target.project);
          const formattedPrefix = pc.bold(color(`${task.target.project}:`));
          runningTask.onOutput((chunk) => {
            writePrefixedLines(chunk, formattedPrefix);
          });
        } else if (this.tuiEnabled) {
          if (runningTask instanceof PseudoTtyProcess) {
            // This is an external of a the pseudo terminal where a task is running and can be passed to the TUI
            this.options.lifeCycle.registerRunningTask(
              task.id,
              runningTask.getPtyHandles()
            );
            runningTask.onOutput((output) => {
              this.options.lifeCycle.appendTaskOutput(task.id, output, true);
            });
          } else {
            this.options.lifeCycle.registerRunningTaskWithEmptyParser(task.id);
            runningTask.onOutput((output) => {
              this.options.lifeCycle.appendTaskOutput(task.id, output, false);
            });
          }
          for (const warning of warnings) {
            this.options.lifeCycle.appendTaskOutput(
              task.id,
              `${pc.yellow(warning)}\r\n`,
              false
            );
          }
        }

        runningTask.onExit((code, terminalOutput) => {
          if (!streamOutput && !shouldPrefix) {
            this.options.lifeCycle.printTaskTerminalOutput(
              task,
              code === 0 ? 'success' : 'failure',
              terminalOutput
            );
          }
          // A continuous task never reaches postRunSteps, so exiting is its
          // only chance to leave its output on disk. A discrete one is written
          // there instead, whatever its output style — writing here too would
          // just duplicate it.
          if (task.continuous) {
            writeFileSync(temporaryOutputPath, terminalOutput);
          }
        });

        return runningTask;
      } catch (e) {
        if (process.env.NX_VERBOSE_LOGGING === 'true') {
          console.error(e);
        } else {
          console.error(e.message);
        }
        const terminalOutput = e.stack ?? e.message ?? '';
        writeFileSync(temporaryOutputPath, terminalOutput);
        this.tasksWithPersistedOutput.add(task.id);
        return new NoopChildProcess({
          code: 1,
          terminalOutput,
        });
      }
    } else if (targetConfiguration.executor === 'nx:noop') {
      writeFileSync(temporaryOutputPath, '');
      this.tasksWithPersistedOutput.add(task.id);
      return new NoopChildProcess({
        code: 0,
        terminalOutput: '',
      });
    } else {
      // cache prep
      const runningTask = await this.runTaskInForkedProcess(
        task,
        env,
        pipeOutput,
        temporaryOutputPath,
        streamOutput
      );
      // Every forked path leaves the file behind whatever the output style:
      // the pseudo-terminal and prefixed processes write it when they exit,
      // the direct-output capture has the child write it itself, and the
      // fork-failure fallback writes the error. Continuous tasks depend on
      // that — they never reach postRunSteps.
      this.tasksWithPersistedOutput.add(task.id);
      if (this.tuiEnabled) {
        if (runningTask instanceof PseudoTtyProcess) {
          // This is an external of a the pseudo terminal where a task is running and can be passed to the TUI
          this.options.lifeCycle.registerRunningTask(
            task.id,
            runningTask.getPtyHandles()
          );
          runningTask.onOutput((output) => {
            this.options.lifeCycle.appendTaskOutput(task.id, output, true);
          });
        } else if (
          'onOutput' in runningTask &&
          typeof runningTask.onOutput === 'function'
        ) {
          // Register task that can provide progressive output but isn't interactive (e.g., NodeChildProcessWithNonDirectOutput)
          this.options.lifeCycle.registerRunningTaskWithEmptyParser(task.id);
          runningTask.onOutput((output) => {
            this.options.lifeCycle.appendTaskOutput(task.id, output, false);
          });
        } else {
          // Fallback for tasks that don't support progressive output
          this.options.lifeCycle.registerRunningTaskWithEmptyParser(task.id);
        }
      }

      return runningTask;
    }
  }

  private async runTaskInForkedProcess(
    task: Task,
    env: NodeJS.ProcessEnv,
    pipeOutput: boolean,
    temporaryOutputPath: string,
    streamOutput: boolean
  ) {
    try {
      const usePtyFork = process.env.NX_NATIVE_COMMAND_RUNNER !== 'false';

      // Disable the pseudo terminal if this is a run-many or when running a continuous task as part of a run-one
      const disablePseudoTerminal =
        !this.tuiEnabled && (!this.initiatingProject || task.continuous);
      // The full graph lets an executor see dependencies other agents ran
      const childProcess = usePtyFork
        ? await this.forkedProcessTaskRunner.forkProcess(task, {
            temporaryOutputPath,
            streamOutput,
            pipeOutput,
            taskGraph: this.fullTaskGraph,
            env,
            disablePseudoTerminal,
          })
        : await this.forkedProcessTaskRunner.forkProcessLegacy(task, {
            temporaryOutputPath,
            streamOutput,
            pipeOutput,
            taskGraph: this.fullTaskGraph,
            env,
          });

      return childProcess;
    } catch (e) {
      if (process.env.NX_VERBOSE_LOGGING === 'true') {
        console.error(e);
      }
      const terminalOutput = e.stack ?? e.message ?? '';
      // No process ever started, so nothing else will write the file. Record
      // why, so the task's terminal output path resolves to the fork error
      // rather than to nothing.
      writeFileSync(temporaryOutputPath, terminalOutput);
      return new NoopChildProcess({
        code: 1,
        terminalOutput,
      });
    }
  }

  async startContinuousTask(task: Task, groupId: number): Promise<RunningTask> {
    this.ensureContinuousBookkeeping();
    if (this.runningTasksService?.getRunningTasks([task.id])?.length) {
      return this.followSharedContinuousTask(task, groupId);
    }
    const spawned = await this.spawnOwnedContinuousTask(task, groupId);
    if (spawned === 'owned-elsewhere') {
      return this.followSharedContinuousTask(task, groupId);
    }
    return spawned;
  }

  private async spawnOwnedContinuousTask(
    task: Task,
    groupId: number
  ): Promise<RunningTask | 'owned-elsewhere'> {
    this.ensureContinuousBookkeeping();
    if (this.runningTasksService?.getRunningTasks?.([task.id])?.length) {
      return 'owned-elsewhere';
    }

    // Claim the task before doing any of the work below. getRunningTasks()
    // above is a check-then-act: until this row exists, a sibling Nx process
    // asking the same question is told the task is not running and starts a
    // duplicate of it.
    this.runningTasksService?.addRunningTask(task.id);

    let pipeOutput: boolean;
    let temporaryOutputPath: string;
    let streamOutput: boolean;
    let env: NodeJS.ProcessEnv;
    let readyWhen: NormalizedReadyWhen | null;
    let uncheckedReason: string | undefined;
    let readyOnStart: boolean | undefined;
    try {
      const taskSpecificEnv = await this.processedTasks.get(task.id);
      pipeOutput = await this.pipeOutputCapture(task);
      // obtain metadata
      temporaryOutputPath = this.cache.temporaryOutputPath(task);
      // Deliberately not gated on `printsTaskOutput`, unlike `runTaskDirectly`.
      // `SummaryTerminalOutputLifeCycle.printTaskTerminalOutput` is a no-op and it
      // only reports at `endCommand`, which never runs for a task that does not
      // end - so suppressing here would leave a `nx serve` under `summary` with a
      // permanently silent terminal and no file to read yet. Streaming is the only
      // channel a continuous task has.
      streamOutput = isStaticOutputStyle(this.specifiedOutputStyle)
        ? false
        : shouldStreamOutput(task, this.initiatingProject);

      env = pipeOutput
        ? getEnvVariablesForTask(
            task,
            taskSpecificEnv,
            getForceColorForChild(),
            this.options.skipNxCache,
            this.options.captureStderr,
            null,
            null
          )
        : getEnvVariablesForTask(
            task,
            taskSpecificEnv,
            undefined,
            this.options.skipNxCache,
            this.options.captureStderr,
            temporaryOutputPath,
            streamOutput
          );
      const readyWhenInputs = getReadyWhenInputs(
        task,
        this.projectGraph,
        this.projects,
        workspaceRoot
      );
      this.checkReadyWhenBeforeWait(task, env, readyWhenInputs);
      await this.waitForReadyDependencies(task);
      Object.assign(env, this.getReadyUrlEnv(task));
      ({ readyWhen, uncheckedReason, readyOnStart } = this.getReadinessCheck(
        task,
        () => this.getReadyWhen(task, env, readyWhenInputs)
      ));
      if (readyWhen?.kind === 'signal') {
        this.readySignal ??= new ReadySignalServer();
        Object.assign(env, await this.readySignal.env(task.id));
      }
    } catch (e) {
      this.runningTasksService?.removeRunningTask(task.id);
      if (e instanceof ProducerFailedError) {
        await this.skipWaiter(task, groupId);
        return new NoopChildProcess({ code: 1, terminalOutput: '' });
      }
      return this.failTaskBeforeStart(task, groupId, e);
    }
    // Skipped by a failed dependency's propagation while waiting
    if (this.completedTasks.has(task.id)) {
      this.runningTasksService?.removeRunningTask(task.id);
      return new NoopChildProcess({ code: 1, terminalOutput: '' });
    }

    let childProcess: RunningTask;
    try {
      if (!this.continuousPreludeDone.has(task.id)) {
        await this.preRunSteps([task], { groupId });
        this.continuousPreludeDone.add(task.id);
      }

      this.detectTaskInvocationLoop(task);
      childProcess = await this.runTask(
        task,
        streamOutput,
        env,
        temporaryOutputPath,
        pipeOutput
      );
      if (uncheckedReason) {
        this.warnUncheckedReadiness(task, uncheckedReason);
        // No probe settles the row, and a waiter in another process polls it
        this.publishReadiness(task, TaskReadiness.Failed);
      }
      if (readyWhen) {
        this.startReadinessProbe(task, readyWhen, childProcess);
      }
      // Waiters here, in other processes and in the TUI hold on a configured
      // readyWhen until it gets a verdict
      if (readyOnStart) {
        this.recordReadiness(task, TaskReadiness.Ready);
        this.armReadiness(task.id).resolve();
      }
      this.runningContinuousTasks.set(task.id, {
        runningTask: childProcess,
        groupId,
        ownsRunningTasksService: true,
      });
    } catch (e) {
      // Nothing owns the claim until runningContinuousTasks holds it — the
      // release paths (completeContinuousTask, the signal handler) both iterate
      // that map. Drop it here or siblings wait on a task no one is running.
      this.runningTasksService?.removeRunningTask(task.id);
      throw e;
    }

    this.watchContinuousChild(task, groupId, childProcess, true);
    await this.publishContinuousStart(task);

    return childProcess;
  }

  // endregion Single Task

  // Another process already owns the task. Wait on its row, and if that owner
  // leaves before the ready signal, start the task in this process. The same
  // readiness promise stays pending for the whole readyWhen timeout.
  private async followSharedContinuousTask(
    task: Task,
    groupId: number
  ): Promise<RunningTask> {
    this.ensureContinuousBookkeeping();
    if (this.continuousTakeovers.has(task.id)) {
      return new NoopChildProcess({ code: 0, terminalOutput: '' });
    }
    // This branch never reads the hash, so a failure to compute it is dropped
    void this.processedTasks.get(task.id)?.catch(() => {});
    let readyWhen: ReadyWhenWait | null;
    let uncheckedReason: string | undefined;
    try {
      ({ readyWhen, uncheckedReason } = this.getReadinessCheck(task, () =>
        this.getReadyWhenWait(task)
      ));
    } catch (e) {
      return this.failTaskBeforeStart(task, groupId, e);
    }
    if (!this.continuousPreludeDone.has(task.id)) {
      await this.preRunSteps([task], { groupId });
      this.continuousPreludeDone.add(task.id);
    }
    if (this.tuiEnabled) {
      this.options.lifeCycle.setTaskStatus(task.id, NativeTaskStatus.Shared);
    }
    this.ensureContinuousExit(task.id);
    if (!readyWhen) {
      const runningTask = new SharedRunningTask(
        this.runningTasksService,
        task.id
      );
      if (uncheckedReason) {
        this.warnUncheckedReadiness(task, uncheckedReason);
      }
      this.runningContinuousTasks.set(task.id, {
        runningTask,
        groupId,
        ownsRunningTasksService: false,
      });
      this.watchContinuousChild(task, groupId, runningTask, false);
      await this.publishContinuousStart(task);
      return runningTask;
    }

    const handle = new SharedFollowHandle();
    const state = this.armReadiness(task.id);
    const signal = state.abort.signal;
    void this.pollReadinessRow(task, readyWhen, {
      signal,
      ownerObserved: true,
    }).then(
      (ready) => {
        if (state.settled || signal.aborted) return;
        if (!ready) {
          void this.takeOverContinuousTask(
            task,
            groupId,
            readyWhen,
            handle
          ).catch((e) => {
            if (!state.settled) {
              this.failTakeover(
                task,
                state,
                e instanceof Error ? e : new Error(String(e))
              );
            }
          });
          return;
        }
        this.attachSharedContinuousTask(task, groupId, handle);
        state.resolve();
      },
      (e) => {
        if (state.settled || signal.aborted) return;
        if (this.shouldKeepTakingOver(e, Number.POSITIVE_INFINITY)) {
          void this.takeOverContinuousTask(
            task,
            groupId,
            readyWhen,
            handle
          ).catch((err) => {
            if (!state.settled) {
              this.failTakeover(
                task,
                state,
                err instanceof Error ? err : new Error(String(err))
              );
            }
          });
          return;
        }
        // failReadiness reports the producer only when this run is tracking it.
        if (!this.runningContinuousTasks.has(task.id)) {
          this.runningContinuousTasks.set(task.id, {
            runningTask: handle,
            groupId,
            ownsRunningTasksService: false,
          });
        }
        void this.failReadiness(task, state, e).finally(() => {
          // The placeholder above is not a process this run is waiting on.
          this.finishContinuousExit(task.id);
        });
      }
    );
    await this.publishContinuousStart(task);
    return handle;
  }

  // A waiter whose producer is outside this task graph. Start it here and
  // settle the same readiness promise the takeover loop uses.
  private async claimProducerForWaiter(
    producer: Task,
    readyWhen: ReadyWhenWait
  ) {
    this.ensureContinuousBookkeeping();
    const state = this.armReadiness(producer.id);
    await this.takeOverContinuousTask(
      producer,
      0,
      readyWhen,
      new SharedFollowHandle()
    );
    await state.promise;
  }

  private shouldRetryOwnedChild(task: Task, owned: boolean): boolean {
    if (
      !owned ||
      this.stopRequested ||
      this.cleanupPromise ||
      this.bailed ||
      this.continuousTakeovers?.has(task.id)
    ) {
      return false;
    }
    const state = this.readiness?.get(task.id);
    if (!state || state.settled) return false;
    // The probe is already failing the task. Retrying would start another
    // child while that completion is still in flight.
    if (this.readinessFailures?.has(task.id)) return false;
    if (this.runningContinuousTasks?.get(task.id)?.stoppingReason) return false;
    return !!this.readyWhenForRetry(task);
  }

  private readyWhenForRetry(task: Task): ReadyWhenWait | null {
    try {
      return this.getReadyWhenWait(task);
    } catch {
      return null;
    }
  }

  // The child this process started exited before the ready signal. Drop the
  // claim and start it again on the same readiness promise.
  private retryOwnedContinuousTask(task: Task, groupId: number) {
    const readyWhen = this.readyWhenForRetry(task);
    const state = this.readiness.get(task.id);
    if (!readyWhen || !state || state.settled) return;
    this.ensureContinuousBookkeeping();
    const previous = state.abort;
    state.abort = new AbortController();
    previous.abort();
    this.runningContinuousTasks.delete(task.id);
    this.runningTasksService?.removeRunningTask(task.id);
    void this.takeOverContinuousTask(
      task,
      groupId,
      readyWhen,
      new SharedFollowHandle()
    ).catch((e) => {
      if (!state.settled) {
        this.failTakeover(
          task,
          state,
          e instanceof Error ? e : new Error(String(e))
        );
      }
    });
  }

  private attachSharedContinuousTask(
    task: Task,
    groupId: number,
    handle: SharedFollowHandle
  ) {
    const runningTask = new SharedRunningTask(
      this.runningTasksService,
      task.id
    );
    handle.bind(runningTask);
    this.runningContinuousTasks.set(task.id, {
      runningTask,
      groupId,
      ownsRunningTasksService: false,
    });
    this.watchContinuousChild(task, groupId, runningTask, false);
  }

  private async takeOverContinuousTask(
    task: Task,
    groupId: number,
    readyWhen: ReadyWhenWait,
    handle: SharedFollowHandle
  ) {
    const deadline = Date.now() + readyWhen.timeout;
    const state = this.armReadiness(task.id);
    this.continuousTakeovers.add(task.id);
    try {
      while (
        !state.settled &&
        !this.stopRequested &&
        !this.bailed &&
        !this.cleanupPromise
      ) {
        if (Date.now() >= deadline) {
          this.failTakeover(
            task,
            state,
            readinessTimeoutError(task.id, readyWhen)
          );
          return;
        }
        if (this.runningTasksService?.getRunningTasks([task.id])?.length) {
          try {
            const ready = await this.pollReadinessRow(
              task,
              { ...readyWhen, timeout: Math.max(0, deadline - Date.now()) },
              { signal: state.abort.signal, ownerObserved: true }
            );
            if (state.settled || state.abort.signal.aborted) return;
            if (ready) {
              this.attachSharedContinuousTask(task, groupId, handle);
              state.resolve();
              return;
            }
          } catch (e) {
            if (state.settled || state.abort.signal.aborted) return;
            if (this.shouldKeepTakingOver(e, deadline)) {
              await this.pauseTakeover(deadline);
              continue;
            }
            this.failTakeover(
              task,
              state,
              this.takeoverFailure(task.id, readyWhen, deadline, e)
            );
            return;
          }
          continue;
        }

        let spawned: RunningTask | 'owned-elsewhere';
        try {
          spawned = await this.spawnOwnedContinuousTask(task, groupId);
        } catch (e) {
          const error = e instanceof Error ? e : new Error(String(e));
          // A build that cannot run fails the same way on every attempt.
          // Retrying it spends the whole readyWhen budget.
          if (
            Date.now() >= deadline ||
            this.stopRequested ||
            this.bailed ||
            this.cleanupPromise ||
            this.continuousStartupFailed(task) ||
            error.message.includes('Build target failed')
          ) {
            this.failTakeover(task, state, error);
            return;
          }
          await this.pauseTakeover(deadline);
          continue;
        }
        if (
          state.settled ||
          this.stopRequested ||
          this.bailed ||
          this.cleanupPromise
        ) {
          return;
        }
        if (this.completedTasks.has(task.id)) {
          if (!state.settled) {
            this.failTakeover(task, state, notReadyError(task.id, 'failed'));
          }
          return;
        }
        if (spawned === 'owned-elsewhere') continue;

        const attempt = this.beginTakeoverAttempt(task.id);
        const outcome = await this.raceTakeover(state, attempt, deadline);
        if (outcome === 'ready' || state.settled) return;
        if (outcome === 'failed') return;
        if (
          outcome === 'timeout' ||
          outcome === 'stopped' ||
          this.stopRequested ||
          this.bailed ||
          this.cleanupPromise
        ) {
          if (!state.settled) {
            this.failTakeover(
              task,
              state,
              outcome === 'stopped'
                ? notReadyError(task.id, 'was stopped')
                : readinessTimeoutError(task.id, readyWhen)
            );
          }
          return;
        }
        await this.pauseTakeover(deadline);
      }
    } finally {
      this.continuousTakeovers.delete(task.id);
      this.continuousTakeoverAttempt.delete(task.id);
      if (
        !state.settled &&
        (this.stopRequested || this.bailed || this.cleanupPromise)
      ) {
        const previous = state.abort;
        state.abort = new AbortController();
        previous.abort();
        state.reject(notReadyError(task.id, 'was stopped'));
      }
      if (!this.runningContinuousTasks.has(task.id)) {
        this.finishContinuousExit(task.id);
      }
    }
  }

  private shouldKeepTakingOver(e: unknown, deadline: number): boolean {
    return (
      e instanceof NotReadyError &&
      e.message.includes('exited before it became ready') &&
      Date.now() < deadline &&
      !this.stopRequested &&
      !this.bailed &&
      !this.cleanupPromise
    );
  }

  private takeoverFailure(
    taskId: string,
    readyWhen: ReadyWhenWait,
    deadline: number,
    e: unknown
  ): Error {
    if (
      e instanceof NotReadyError &&
      e.message.includes('was stopped before it became ready')
    ) {
      return e;
    }
    // The poll was given only the time still left. Report the configured timeout.
    if (e instanceof NotReadyError || Date.now() >= deadline) {
      return readinessTimeoutError(taskId, readyWhen);
    }
    return e instanceof Error ? e : new Error(String(e));
  }

  private failTakeover(task: Task, state: ReadinessState, error: Error) {
    this.continuousTakeovers.delete(task.id);
    if (state.settled) return;
    const previous = state.abort;
    state.abort = new AbortController();
    previous.abort();
    void this.failReadiness(task, state, error);
  }

  private beginTakeoverAttempt(taskId: string): Promise<void> {
    let resolveAttempt: () => void = () => {};
    const promise = new Promise<void>((resolve) => {
      resolveAttempt = resolve;
    });
    this.continuousTakeoverAttempt.set(taskId, resolveAttempt);
    return promise;
  }

  private abandonContinuousTakeoverAttempt(task: Task, owned: boolean) {
    this.runningContinuousTasks.delete(task.id);
    if (owned) {
      this.runningTasksService?.removeRunningTask(task.id);
    }
    const state = this.readiness.get(task.id);
    if (state && !state.settled) {
      const previous = state.abort;
      state.abort = new AbortController();
      previous.abort();
    }
    this.continuousTakeoverAttempt.get(task.id)?.();
  }

  private continuousStartupFailed(task: Task): boolean {
    const outputPath = this.cache?.temporaryOutputPath?.(task);
    if (!outputPath) return false;
    try {
      return readFileSync(outputPath, 'utf8').includes('Build target failed');
    } catch {
      return false;
    }
  }

  private shouldRetryContinuousTakeover(taskId: string): boolean {
    if (
      !this.continuousTakeovers?.has(taskId) ||
      this.stopRequested ||
      this.cleanupPromise ||
      this.bailed
    ) {
      return false;
    }
    const state = this.readiness.get(taskId);
    const entry = this.runningContinuousTasks.get(taskId);
    return !!state && !state.settled && !entry?.stoppingReason;
  }

  private pauseTakeover(deadline: number): Promise<void> {
    const until = Math.min(deadline, Date.now() + 200);
    return new Promise((resolve) => {
      const timer = setInterval(() => {
        if (
          this.stopRequested ||
          this.bailed ||
          this.cleanupPromise ||
          Date.now() >= until
        ) {
          clearInterval(timer);
          resolve();
        }
      }, 50);
    });
  }

  private raceTakeover(
    state: ReadinessState,
    attempt: Promise<void>,
    deadline: number
  ): Promise<'ready' | 'failed' | 'exited' | 'timeout' | 'stopped'> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (
        outcome: 'ready' | 'failed' | 'exited' | 'timeout' | 'stopped'
      ) => {
        if (settled) return;
        settled = true;
        clearInterval(timer);
        resolve(outcome);
      };
      const timer = setInterval(() => {
        if (this.stopRequested || this.bailed || this.cleanupPromise) {
          finish('stopped');
        } else if (Date.now() >= deadline) {
          finish('timeout');
        }
      }, 50);
      state.promise.then(
        () => finish('ready'),
        () => finish('failed')
      );
      attempt.then(() => finish('exited'));
    });
  }

  private ensureContinuousBookkeeping() {
    this.continuousTaskExitHandled ??= new Map();
    this.continuousExitResolvers ??= new Map();
    this.continuousPreludeDone ??= new Set();
    this.continuousStartPublished ??= new Set();
    this.continuousTakeovers ??= new Set();
    this.continuousTakeoverAttempt ??= new Map();
    this.runningContinuousTasks ??= new Map();
  }

  private ensureContinuousExit(taskId: string) {
    if (this.continuousTaskExitHandled.has(taskId)) return;
    let resolveExit: () => void = () => {};
    this.continuousTaskExitHandled.set(
      taskId,
      new Promise<void>((resolve) => {
        resolveExit = resolve;
      })
    );
    this.continuousExitResolvers.set(taskId, resolveExit);
  }

  private finishContinuousExit(taskId: string) {
    const resolveExit = this.continuousExitResolvers.get(taskId);
    this.continuousExitResolvers.delete(taskId);
    resolveExit?.();
  }

  private watchContinuousChild(
    task: Task,
    groupId: number,
    childProcess: RunningTask,
    owned: boolean
  ) {
    this.ensureContinuousExit(task.id);
    childProcess.onExit(async (code) => {
      await this.handleContinuousTaskExit(code, task, groupId, owned);
      if (
        this.continuousTakeovers.has(task.id) &&
        !this.readiness.get(task.id)?.settled
      ) {
        return;
      }
      this.recordContinuousTerminalOutput(task);
      this.finishContinuousExit(task.id);
    });
  }

  private async publishContinuousStart(task: Task) {
    if (this.continuousStartPublished.has(task.id)) return;
    this.continuousStartPublished.add(task.id);
    this.tasksSchedule.markContinuousTaskStarted(task.id);
    await this.scheduleNextTasksAndReleaseThreads();
  }

  // region Readiness
  private getReadyWhen(
    task: Task,
    env: NodeJS.ProcessEnv,
    inputs?: ReadyWhenInputs
  ): NormalizedReadyWhen | null {
    return getReadyWhen(
      task,
      this.projectGraph,
      this.projects,
      workspaceRoot,
      env,
      inputs
    );
  }

  // NX_READY_URL is known only after the wait, so fail now only when the
  // check fails without it and, if a producer may report one, with a URL too
  private checkReadyWhenBeforeWait(
    task: Task,
    env: NodeJS.ProcessEnv,
    inputs: ReadyWhenInputs
  ) {
    const producerIds = getReadyProducerIds(task, this.fullTaskGraph);
    if (!inputs || !producerIds.length) {
      return;
    }
    const envs = [env];
    if (
      producerIds.some((id) =>
        mayReportReadyUrl(this.fullTaskGraph.tasks[id], this.projectGraph)
      )
    ) {
      envs.push({ ...env, [READY_URL_ENV]: 'http://localhost/' });
    }
    const errors = envs.map((checkEnv) => {
      try {
        this.getReadyWhen(task, checkEnv, inputs);
        return null;
      } catch (e) {
        return e;
      }
    });
    if (errors.every(Boolean)) {
      this.getReadinessCheck(task, () => {
        throw errors[errors.length - 1];
      });
    }
  }

  // Only the process that runs a producer knows the env its probe reads
  private getReadyWhenWait(task: Task): ReadyWhenWait | null {
    return getReadyWhenWait(
      task,
      this.projectGraph,
      this.projects,
      workspaceRoot
    );
  }

  // An invalid readyWhen fails the task before it starts only when something
  // in this run waits for it; otherwise the task runs without a check
  private getReadinessCheck<T>(
    task: Task,
    resolve: () => T | null
  ): { readyWhen: T | null; uncheckedReason?: string; readyOnStart?: boolean } {
    try {
      const readyWhen = resolve();
      return {
        readyWhen,
        // A readyWhen resolves to no check when the server picks its port
        readyOnStart:
          readyWhen === null &&
          getReadyWhenConfig(task, this.projectGraph) != null,
      };
    } catch (e) {
      if (
        !(e instanceof InvalidReadyWhenError) ||
        this.hasReadyWaiter(task.id)
      ) {
        throw e;
      }
      return { readyWhen: null, uncheckedReason: e.message };
    }
  }

  // Call it after the start: the TUI replaces the task's terminal when it
  // starts, dropping output appended before
  private warnUncheckedReadiness(task: Task, reason: string) {
    const message = `${reason} Nothing in this run waits for it to be ready, so it runs without a readiness check.`;
    if (this.tuiEnabled) {
      this.options.lifeCycle.appendTaskOutput(
        task.id,
        `\r\n${message}\r\n`,
        false
      );
    } else {
      console.warn(message);
    }
  }

  private async waitForReadyDependencies(task: Task): Promise<void> {
    const producerIds = getReadyProducerIds(task, this.fullTaskGraph);
    for (const producerId of producerIds) {
      const producer = this.fullTaskGraph.tasks[producerId];
      let readyWhen: ReadyWhenWait | null;
      try {
        readyWhen = this.getReadyWhenWait(producer);
      } catch (e) {
        // An owner in another process runs it unchecked and marks its row
        // failed, or drops the row. Without a row, nothing will settle it.
        if (
          !(e instanceof InvalidReadyWhenError) ||
          this.taskGraph.tasks[producerId]
        ) {
          throw e;
        }
        const owned = await this.pollReadinessRow(
          producer,
          { timeout: DEFAULT_READY_TIMEOUT, description: 'invalid' },
          { onPending: () => this.onReadinessHold(producerId) }
        );
        if (!owned) {
          throw e;
        }
        continue;
      }
      if (!readyWhen) {
        if (process.env.NX_VERBOSE_LOGGING === 'true') {
          console.log(
            `Task "${producer.id}" declares no "readyWhen", so "${task.id}" runs once it has started.`
          );
        }
        continue;
      }
      // A producer in this task graph is held by dispatch and settled by its
      // probe or row poll; one outside it (on an agent, another call's) has only its row
      if (this.taskGraph.tasks[producerId]) {
        await this.readinessOf(producerId).promise;
      } else {
        const ready = await this.pollReadinessRow(producer, readyWhen, {
          onPending: () => this.onReadinessHold(producerId),
          // An invalid readyWhen is not retried, so that path still fails as
          // soon as its row disappears.
          tolerateRestart: true,
        });
        // Nobody holds the claim. The process that started the server has
        // already left, so this waiter starts it.
        if (!ready) {
          await this.claimProducerForWaiter(producer, readyWhen);
        }
      }
    }
  }

  // A waiter learns the url of the one ready producer that reported it
  private getReadyUrlEnv(task: Task): NodeJS.ProcessEnv {
    const urls = getReadyProducerIds(task, this.fullTaskGraph)
      .map((id) => this.readyUrls.get(id))
      .filter(Boolean);
    return urls.length === 1 ? { [READY_URL_ENV]: urls[0] } : {};
  }

  private onReadinessHold(producerId: string) {
    if (
      !this.waitingLogged.has(producerId) &&
      !this.tuiEnabled &&
      printsTaskOutput(this.resolvedOutputStyle)
    ) {
      this.waitingLogged.add(producerId);
      console.log(`Waiting for "${producerId}" to be ready...`);
    }
  }

  // A row absent from the start, or one that disappears while nobody is
  // running the producer, resolves false so the caller can start it. A
  // tolerateRestart waiter keeps polling only while some process still holds
  // the claim. A caller following an owner starts the task itself once that
  // owner has released the claim.
  private async pollReadinessRow(
    producer: Task,
    readyWhen: ReadyWhenWait,
    {
      signal,
      ownerObserved = false,
      onPending,
      tolerateRestart = false,
    }: {
      signal?: AbortSignal;
      ownerObserved?: boolean;
      onPending?: () => void;
      tolerateRestart?: boolean;
    } = {}
  ): Promise<boolean> {
    const deadline = Date.now() + readyWhen.timeout;
    let lastStatus: TaskReadiness | null = null;
    // A pid can fail is_task_running for a moment without the owner having
    // released the claim (sysinfo, or SIGKILL, which never writes a departure).
    let missedOwnerReads = 0;
    while (true) {
      if (signal?.aborted) {
        throw notReadyError(producer.id, 'exited');
      }
      if (this.stopRequested || this.bailed) {
        throw notReadyError(producer.id, 'was stopped');
      }
      const status =
        this.runningTasksService?.getTaskReadiness(producer.id) ?? null;
      if (status === null) {
        if (ownerObserved) {
          const stillRunning = !!this.runningTasksService?.getRunningTasks([
            producer.id,
          ])?.length;
          if (!stillRunning) {
            // The owner released the claim. Start the task now; a few empty
            // reads only cover a pid that vanished without that marker.
            if (this.runningTasksService?.takeTaskDeparture?.(producer.id)) {
              return false;
            }
            if (missedOwnerReads >= 3) {
              return false;
            }
            missedOwnerReads++;
          } else {
            missedOwnerReads = 0;
          }
        } else if (
          tolerateRestart &&
          !!this.runningTasksService?.getRunningTasks?.([producer.id])?.length
        ) {
          // The owner is still alive and has not published a row yet.
        } else if (lastStatus !== null && !tolerateRestart) {
          throw notReadyError(producer.id, 'exited');
        } else {
          return false;
        }
      } else {
        missedOwnerReads = 0;
        if (status !== lastStatus) {
          lastStatus = status;
          this.options.lifeCycle.setTaskReadiness?.(producer.id, status);
        }
        if (status === TaskReadiness.Ready) {
          this.readReadyUrl(producer.id);
          return true;
        }
        if (status === TaskReadiness.Failed) {
          throw new ProducerFailedError(producer.id);
        }
      }
      if (Date.now() >= deadline) {
        throw readinessTimeoutError(producer.id, readyWhen);
      }
      onPending?.();
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  private startReadinessProbe(
    task: Task,
    readyWhen: NormalizedReadyWhen,
    runningTask: RunningTask
  ) {
    const state = this.armReadiness(task.id);
    this.options.lifeCycle.setTaskReadiness?.(task.id, TaskReadiness.Pending);
    // Captured: a retry replaces state.abort, and reading it live would treat
    // the abandoned attempt's abort as a failure of the next one.
    const signal = state.abort.signal;
    const probe = waitForReadiness(readyWhen, {
      taskId: task.id,
      runningTask,
      cwd: workspaceRoot,
      signal,
      readySignal: this.readySignal,
    }).then(
      ({ url }) => {
        if (signal.aborted) return;
        if (url) this.readyUrls.set(task.id, url);
        this.recordReadiness(task, TaskReadiness.Ready, url);
        state.resolve();
      },
      (e) => {
        if (signal.aborted) return;
        this.recordReadiness(task, TaskReadiness.Failed);
        this.failReadiness(task, state, e);
      }
    );
    this.readinessProbes.add(probe);
    probe.finally(() => this.readinessProbes.delete(probe));
  }

  // A verdict against a producer something in this run waits for fails the
  // producer, and the skip propagation covers the waiters. Without a waiter
  // the producer is left alone, as a plain `nx serve` with a probe would be.
  private async failReadiness(task: Task, state: ReadinessState, e: any) {
    const message = e?.message ?? String(e);
    const entry = this.runningContinuousTasks.get(task.id);
    if (
      entry &&
      !(e instanceof NotReadyError) &&
      this.hasReadyWaiter(task.id)
    ) {
      if (this.tuiEnabled) {
        this.options.lifeCycle.appendTaskOutput(
          task.id,
          `\r\n${message}\r\n`,
          false
        );
      } else {
        console.error(message);
      }
      this.readinessFailureReasons.set(task.id, message);
      const completion = this.complete(
        [{ task, status: 'failure', terminalOutput: message }],
        entry.groupId
      );
      this.readinessFailures.set(task.id, completion);
      try {
        await completion;
      } finally {
        this.readinessFailures.delete(task.id);
      }
    } else if (process.env.NX_VERBOSE_LOGGING === 'true') {
      console.error(message);
    }
    state.reject(e);
  }

  // On an agent the waiter may run in another process, outside this task graph
  private hasReadyWaiter(producerId: string): boolean {
    return Object.values(this.fullTaskGraph.tasks).some((task) =>
      getReadyProducerIds(task, this.fullTaskGraph).includes(producerId)
    );
  }

  // The producer is not in this task graph, so no skip propagates to the waiter
  private async skipWaiter(task: Task, groupId: number) {
    if (!this.completedTasks.has(task.id)) {
      await this.complete([{ task, status: 'skipped' }], groupId);
    }
  }

  private recordReadiness(task: Task, status: TaskReadiness, url?: string) {
    this.options.lifeCycle.setTaskReadiness?.(task.id, status);
    this.publishReadiness(task, status, url);
  }

  // Only other processes read the row, so a failed write must not fail this one
  private publishReadiness(task: Task, status: TaskReadiness, url?: string) {
    try {
      this.runningTasksService?.setTaskReadiness(task.id, status, url ?? null);
    } catch (e) {
      if (process.env.NX_VERBOSE_LOGGING === 'true') {
        console.error(`Failed to record readiness of "${task.id}":`, e);
      }
    }
  }

  // The url a producer another process runs reported with its readiness
  private readReadyUrl(producerId: string) {
    try {
      const url = this.runningTasksService?.getTaskReadyUrl(producerId);
      if (url) this.readyUrls.set(producerId, url);
    } catch (e) {
      if (process.env.NX_VERBOSE_LOGGING === 'true') {
        console.error(`Failed to read the url of "${producerId}":`, e);
      }
    }
  }

  private readinessOf(taskId: string): ReadinessState {
    return this.readiness.get(taskId) ?? this.armReadiness(taskId);
  }

  // Replaces a state settled by an earlier run so a restart re-arms it
  private armReadiness(taskId: string): ReadinessState {
    let state = this.readiness.get(taskId);
    if (!state || state.settled) {
      this.tasksSchedule.markReadinessPending(taskId);
      state = createReadinessState((outcome) => {
        if (outcome === 'ready') {
          this.tasksSchedule.markReady(taskId);
        } else {
          this.tasksSchedule.markReadinessFailed(taskId);
        }
        this.readinessSettled = true;
        this.releaseThreads();
      });
      this.readiness.set(taskId, state);
    }
    return state;
  }

  private abortReadiness(
    taskId: string,
    reason: 'exited' | 'was stopped' | 'failed'
  ) {
    const state = this.readiness.get(taskId);
    if (!state) return;
    state.abort.abort();
    state.reject(notReadyError(taskId, reason));
  }

  private abortAllReadiness() {
    for (const taskId of this.readiness.keys()) {
      this.abortReadiness(taskId, 'was stopped');
    }
  }

  private async failTaskBeforeStart(
    task: Task,
    groupId: number,
    e: any,
    doNotSkipCache = false
  ): Promise<RunningTask> {
    this.abortReadiness(task.id, 'failed');
    // Already skipped by a failed dependency's propagation
    if (!this.completedTasks.has(task.id)) {
      // Lifecycles pair endTasks with startTasks, so start it before failing it
      await this.preRunSteps([task], { groupId });
      await this.handleDiscreteWorkerFailure(doNotSkipCache, task, groupId, e);
    }
    return new NoopChildProcess({ code: 1, terminalOutput: e?.message ?? '' });
  }
  // endregion Readiness

  // region Lifecycle
  private async preRunSteps(tasks: Task[], metadata: TaskMetadata) {
    const now = Date.now();
    for (const task of tasks) {
      task.startTime = now;
    }
    await this.options.lifeCycle.startTasks(tasks, metadata);
  }

  private async postRunSteps(
    results: {
      task: Task;
      status: TaskStatus;
      terminalOutput?: string;
    }[],
    shouldCache: boolean,
    groupId: number
  ) {
    const now = Date.now();
    for (const { task } of results) {
      // Only set endTime as fallback (batch provides timing via result.task)
      task.endTime ??= now;
    }

    // Caller decides whether these results should be written to the cache.
    // Cache replays pass false so a replayed failure (reported as 'failure' so
    // it counts as a failed run) isn't re-written to the cache on every replay.
    const resultsToCache =
      shouldCache && !this.stopRequested ? this.resultsToCache(results) : [];

    // Resolved before the cache writes so the two never write the same file.
    this.persistTerminalOutputs(results, resultsToCache);

    if (resultsToCache.length > 0) {
      // cache the results
      performance.mark('cache-results-start');
      await Promise.all(
        resultsToCache.map(async ({ task, code, terminalOutput, outputs }) => {
          const files = await this.cache.put(
            task,
            terminalOutput,
            outputs,
            code
          );
          if (files) this.copiedOutputFiles.set(task.id, files);
        })
      );
      performance.mark('cache-results-end');
      performance.measure(
        'cache-results',
        'cache-results-start',
        'cache-results-end'
      );
    }

    const tasksToRecord: TaskOutputs[] = [];
    for (const { task, status } of results) {
      const files = this.copiedOutputFiles.get(task.id);
      this.copiedOutputFiles.delete(task.id);
      // Skip recording for tasks whose outputs already match the cache —
      // the daemon already has the correct hash recorded.
      if (
        !this.stopRequested &&
        task.outputs.length > 0 &&
        status !== 'local-cache-kept-existing'
      ) {
        tasksToRecord.push({ outputs: task.outputs, hash: task.hash, files });
      }
    }
    if (tasksToRecord.length > 0) {
      await this.recordOutputsHashBatch(tasksToRecord);
    }

    await this.complete(results, groupId);
    await this.scheduleNextTasksAndReleaseThreads();
  }

  /**
   * The results `cache.put` will write, in the shape it wants them. Pulled out
   * of postRunSteps so the terminal-output backstop can be told exactly which
   * tasks the cache is already writing a file for.
   */
  private resultsToCache(
    results: {
      task: Task;
      status: TaskStatus;
      terminalOutput?: string;
    }[]
  ) {
    return results
      .filter(
        ({ status }) =>
          status !== 'local-cache' &&
          status !== 'local-cache-kept-existing' &&
          status !== 'remote-cache' &&
          status !== 'skipped' &&
          status !== 'stopped'
      )
      .map((result) => ({
        ...result,
        code:
          result.status === 'local-cache' ||
          result.status === 'local-cache-kept-existing' ||
          result.status === 'remote-cache' ||
          result.status === 'success'
            ? 0
            : 1,
        outputs: result.task.outputs,
      }))
      .filter(({ task, code }) => this.shouldCacheTaskResult(task, code))
      .filter(({ terminalOutput, outputs }) => terminalOutput || outputs);
  }

  /**
   * Guarantee that every task that actually ran leaves its terminal output at
   * `<cacheDir>/terminalOutputs/<hash>`, whatever its cache setting, output
   * style, or batch membership. That path is what `--output-style=summary`
   * addresses each failure by, what the DB cache reads back on a hit
   * (`build_cached_result`), and what Nx Cloud falls back to reading when a
   * task's in-memory output is undefined, so a task that reaches a terminal
   * state without a file there is a dangling reference.
   *
   * Batch tasks are why this exists. Their output only ever arrives over IPC,
   * so the sole thing that ever put it on disk was `cache.put` — leaving a
   * `cache:false` batch task (the shape CI runs under `NX_BATCH_MODE`) with no
   * file at all.
   *
   * Written exactly once per task: tasks whose runner owns the file are
   * recorded in `tasksWithPersistedOutput`, and tasks `cache.put` is about to
   * write are skipped here. Cache hits are skipped by status — their output was
   * read from this very file — except a replayed cached *failure*, which comes
   * back as `failure` and is rewritten with the bytes it was just read with.
   * Skipped tasks never ran, so there is nothing to write.
   *
   * Every file written without a cache entry behind it is then registered with
   * the cache, because `removeOldCacheRecords` only collects hashes it finds in
   * the database — an unregistered file would never be cleaned up. That covers
   * files this method wrote AND ones a runner wrote, which are equally
   * invisible to the GC.
   */
  private persistTerminalOutputs(
    results: {
      task: Task;
      status: TaskStatus;
      terminalOutput?: string;
    }[],
    resultsToCache: { task: Task }[]
  ) {
    const writtenByCache = new Set(resultsToCache.map(({ task }) => task.id));
    const toRecord: { hash: string; size: number }[] = [];
    for (const { task, status, terminalOutput } of results) {
      if (
        terminalOutput === undefined ||
        // A task that failed before it was hashed has no path to write to.
        !task.hash ||
        status === 'skipped' ||
        status === 'local-cache' ||
        status === 'local-cache-kept-existing' ||
        status === 'remote-cache' ||
        // `cache.put` writes the file and records the hash itself.
        writtenByCache.has(task.id)
      ) {
        continue;
      }
      if (!this.tasksWithPersistedOutput.has(task.id)) {
        this.tasksWithPersistedOutput.add(task.id);
        writeFileSync(this.cache.temporaryOutputPath(task), terminalOutput);
      }
      toRecord.push({
        hash: task.hash,
        size: Buffer.byteLength(terminalOutput),
      });
    }
    if (toRecord.length > 0) {
      this.cache.recordTerminalOutputs(toRecord);
    }
  }

  /**
   * Register a continuous task's terminal output with the cache so the GC can
   * collect it. Continuous tasks never reach postRunSteps — their file is
   * written by whichever runner ran them, as the process exits — so this is
   * the only place their hash gets recorded. Read off disk rather than from a
   * result, because a continuous task completes without one.
   */
  private recordContinuousTerminalOutput(task: Task) {
    if (!task.hash) return;
    try {
      const outputPath = this.cache.temporaryOutputPath(task);
      // The runner's exit handler wrote the child's transcript alone
      const reason = this.readinessFailureReasons.get(task.id);
      if (reason) {
        appendFileSync(outputPath, `\n${reason}\n`);
      }
      const { size } = statSync(outputPath);
      this.cache.recordTerminalOutputs([{ hash: task.hash, size }]);
    } catch {
      // Exit handler: a throw here would be an unhandled rejection.
    }
  }

  private async scheduleNextTasksAndReleaseThreads() {
    if (this.stopRequested) {
      this.releaseThreads();
      return;
    }

    await this.tasksSchedule.scheduleNextTasks();
    this.releaseThreads();
  }

  private releaseThreads() {
    this.waitingForTasks.forEach((f) => f(null));
    this.waitingForTasks.length = 0;
  }

  private async complete(
    results: {
      task: Task;
      status: TaskStatus;
      terminalOutput?: string;
      displayStatus?: NativeTaskStatus;
    }[],
    groupId: number
  ): Promise<void> {
    await this.completeTasks(results, groupId);
    this.cleanUpUnneededContinuousTasks();
  }

  /**
   * Unified task completion handler for a set of tasks.
   * - Calls endTasks() lifecycle hook (non-skipped only)
   * - Marks complete in scheduler
   * - Sets completedTasks
   * - Updates TUI status
   * - Skip dependent tasks
   */
  private async completeTasks(
    results: {
      task: Task;
      status: TaskStatus;
      terminalOutput?: string;
      displayStatus?: NativeTaskStatus;
    }[],
    groupId: number
  ): Promise<void> {
    // 1. endTasks FIRST (non-skipped only)
    const tasksToReport: TaskResult[] = [];
    const taskIds: string[] = [];
    for (const { task, status, terminalOutput } of results) {
      taskIds.push(task.id);

      if (!this.completedTasks.has(task.id) && status !== 'skipped') {
        tasksToReport.push({
          task,
          status,
          terminalOutput,
          code:
            status === 'success' ||
            status === 'local-cache' ||
            status === 'local-cache-kept-existing' ||
            status === 'remote-cache'
              ? 0
              : 1,
        });
      }
    }

    if (tasksToReport.length > 0) {
      await this.options.lifeCycle.endTasks(tasksToReport, { groupId });
    }

    // 2. Mark complete in scheduler
    this.tasksSchedule.complete(taskIds);

    // 3. Set completedTasks + update TUI + collect dependent tasks to skip
    const dependentTasksToSkip: { task: Task; status: TaskStatus }[] = [];
    for (const { task, status, displayStatus } of results) {
      if (this.completedTasks.has(task.id)) continue;

      this.completedTasks.set(task.id, status);
      this.releaseTaskInvocation(task);

      if (this.tuiEnabled) {
        this.options.lifeCycle.setTaskStatus(
          task.id,
          displayStatus ?? parseTaskStatus(status)
        );
      }

      if (
        status === 'failure' ||
        status === 'skipped' ||
        status === 'stopped'
      ) {
        if (this.bail) {
          // mark the execution as bailed which will stop all further execution
          // only the tasks that are currently running will finish
          this.bailed = true;
          this.abortAllReadiness();
        } else {
          // Collect reverse deps to skip
          for (const depTaskId of this.reverseTaskDeps[task.id]) {
            const depTask = this.taskGraph.tasks[depTaskId];
            if (depTask) {
              // Don't skip tasks that are still running/stopping — their own
              // exit handler will set the correct terminal status
              if (
                this.runningDiscreteTasks.has(depTaskId) ||
                this.runningContinuousTasks.has(depTaskId)
              ) {
                continue;
              }
              dependentTasksToSkip.push({ task: depTask, status: 'skipped' });
            }
          }
        }
      }
    }

    // 4. Skip dependent tasks
    if (dependentTasksToSkip.length > 0) {
      await this.completeTasks(dependentTasksToSkip, groupId);
    }
  }

  //endregion Lifecycle

  // region utils

  private async pipeOutputCapture(task: Task) {
    try {
      if (process.env.NX_NATIVE_COMMAND_RUNNER !== 'false') {
        return true;
      }

      // The log probe reads the captured output. Read from the config, because
      // the probe resolves against the env that depends on this
      const readyWhen = getReadyWhenConfig(task, this.projectGraph);
      if (
        typeof readyWhen === 'object' &&
        readyWhen &&
        'logMatches' in readyWhen
      ) {
        return true;
      }

      // When TUI is enabled, we need to use pipe output capture to support
      // progressive output streaming via the onOutput callback
      if (this.tuiEnabled) {
        return true;
      }

      const { schema } = getExecutorForTask(task, this.projects);

      return (
        schema.outputCapture === 'pipe' ||
        process.env.NX_STREAM_OUTPUT === 'true'
      );
    } catch (e) {
      return false;
    }
  }

  private shouldCacheTaskResult(task: Task, code: number) {
    return (
      task.cache &&
      (process.env.NX_CACHE_FAILURES == 'true' ? true : code === 0)
    );
  }

  private closeGroup(): number {
    for (let i = 0; i < this.options.parallel; i++) {
      if (!this.groups[i]) {
        this.groups[i] = true;
        return i;
      }
    }
  }

  private openGroup(id: number) {
    this.groups[id] = false;
  }

  private async shouldCopyOutputsFromCacheBatch(
    tasks: { outputs: string[]; hash: string }[]
  ): Promise<Map<string, boolean>> {
    const resultMap = new Map<string, boolean>();
    if (tasks.length === 0) return resultMap;

    if (this.daemon?.enabled()) {
      const matches = await this.daemon.outputsHashesMatchBatch(tasks);
      for (let i = 0; i < tasks.length; i++) {
        resultMap.set(tasks[i].hash, !matches[i]);
      }
    } else {
      // No daemon → can't verify on-disk outputs, always copy.
      for (const task of tasks) {
        resultMap.set(task.hash, true);
      }
    }
    return resultMap;
  }

  private async recordOutputsHashBatch(entries: TaskOutputs[]) {
    if (this.daemon?.enabled()) {
      return this.daemon.recordOutputsHashBatch(entries);
    }
  }

  // endregion utils

  private async handleContinuousTaskExit(
    code: number,
    task: Task,
    groupId: number,
    ownsRunningTasksService: boolean
  ) {
    // file-server runs its buildTarget through the package manager. A missing
    // manager fails the same way on every attempt, so settle now instead of
    // starting the task again until the readyWhen timeout.
    if (this.continuousStartupFailed(task)) {
      this.continuousTakeovers?.delete(task.id);
      const state = this.readiness?.get(task.id);
      if (state && !state.settled) {
        state.reject(new Error('Build target failed'));
      }
      console.error(
        `Task "${task.id}" is continuous but exited with code ${code}`
      );
      await this.completeContinuousTask(
        task,
        groupId,
        ownsRunningTasksService,
        'crashed'
      );
      return;
    }
    // Before the readiness-failure wait: the probe rejects the shared promise
    // when the child exits, and a retry has to keep that promise.
    if (this.shouldRetryOwnedChild(task, ownsRunningTasksService)) {
      this.retryOwnedContinuousTask(task, groupId);
      return;
    }
    await this.readinessFailures.get(task.id);
    // The child exited before ready. Drop the claim and let the takeover
    // start another one; rejecting here would fail every waiter immediately.
    if (this.shouldRetryContinuousTakeover(task.id)) {
      this.abandonContinuousTakeoverAttempt(task, ownsRunningTasksService);
      return;
    }
    // Completed by cleanup, or failed its readiness check while still running
    if (this.completedTasks.has(task.id)) {
      if (
        this.runningContinuousTasks.delete(task.id) &&
        ownsRunningTasksService
      ) {
        this.runningTasksService?.removeRunningTask(task.id);
      }
      return;
    }

    const stoppingReason = this.runningContinuousTasks.get(
      task.id
    )?.stoppingReason;
    if (stoppingReason || EXPECTED_TERMINATION_SIGNALS.has(code)) {
      const reason =
        stoppingReason === 'fulfilled' ? 'fulfilled' : 'interrupted';
      await this.completeContinuousTask(
        task,
        groupId,
        ownsRunningTasksService,
        reason
      );
    } else if (
      !this.isContinuousTaskNeeded(task.id) &&
      !this.isInitiatingTaskFailure(task.id, code)
    ) {
      // No remaining tasks depend on this: a dependency was about to be killed
      // by cleanUpUnneededContinuousTasks anyway, an initiating task exited cleanly.
      await this.completeContinuousTask(
        task,
        groupId,
        ownsRunningTasksService,
        'fulfilled'
      );
    } else {
      console.error(
        `Task "${task.id}" is continuous but exited with code ${code}`
      );
      await this.completeContinuousTask(
        task,
        groupId,
        ownsRunningTasksService,
        'crashed'
      );
    }
  }

  private isContinuousTaskNeeded(taskId: string): boolean {
    return this.tasksSchedule
      .getIncompleteTasks()
      .some((t) =>
        this.taskGraph.continuousDependencies[t.id]?.some(
          (edge) => edge.id === taskId
        )
      );
  }

  // Nothing kills a task the user asked for, so a non-zero exit before the
  // run stops is the task failing on its own.
  private isInitiatingTaskFailure(taskId: string, code: number): boolean {
    return (
      code !== 0 &&
      this.initializingTaskIds.has(taskId) &&
      !this.stopRequested &&
      !this.cleanupPromise
    );
  }

  private async completeContinuousTask(
    task: Task,
    groupId: number,
    ownsRunningTasksService: boolean,
    reason: 'fulfilled' | 'interrupted' | 'crashed'
  ) {
    await this.readinessFailures.get(task.id);
    this.runningContinuousTasks.delete(task.id);
    if (ownsRunningTasksService) {
      this.runningTasksService?.removeRunningTask(task.id);
    }
    // A probe that does not need the child (url, port, command) could still
    // pass during completion and release dependents of an exited producer
    this.readiness.get(task.id)?.abort.abort();
    // Failed its readiness check while still running
    if (this.completedTasks.has(task.id)) return;

    task.endTime = Date.now();
    if (reason === 'fulfilled') {
      await this.complete(
        [
          {
            task,
            status: 'success',
            displayStatus: NativeTaskStatus.Stopped,
          },
        ],
        groupId
      );
    } else if (reason === 'crashed') {
      await this.complete([{ task, status: 'failure' }], groupId);
    } else {
      await this.complete([{ task, status: 'stopped' }], groupId);
    }
    // After the skip propagation above, so a waiter is reported as skipped
    // rather than as failed
    this.abortReadiness(task.id, 'exited');
    // Skipped dependents leave nothing in flight to wake the loops
    this.releaseThreads();
  }

  private async cleanup() {
    if (this.cleanupPromise) {
      return this.cleanupPromise;
    }
    this.cleanupPromise = this.performCleanup();
    return this.cleanupPromise;
  }

  private async performCleanup() {
    // Waiters must not sit out a probe once the run is stopping
    this.abortAllReadiness();
    const probesStopped = Promise.allSettled(this.readinessProbes);
    this.readySignal?.close();

    // Mark all running tasks for intentional stop
    const reason = this.stopRequested ? 'interrupted' : 'fulfilled';
    for (const entry of this.runningContinuousTasks.values()) {
      entry.stoppingReason = reason;
    }
    for (const entry of this.runningDiscreteTasks.values()) {
      entry.stopping = true;
    }

    // Snapshot continuous tasks before clearing the map.
    // We clear first because complete() -> cleanUpUnneededContinuousTasks()
    // iterates runningContinuousTasks and would re-kill already-stopping tasks.
    const continuousSnapshot = Array.from(
      this.runningContinuousTasks.entries()
    );
    this.runningContinuousTasks.clear();

    // Complete continuous tasks directly — don't rely on onExit which may hang
    // when grandchild processes keep the pty slave fd open.
    for (const [
      taskId,
      { groupId, ownsRunningTasksService },
    ] of continuousSnapshot) {
      const task = this.taskGraph.tasks[taskId];
      if (!task) continue;
      await this.completeContinuousTask(
        task,
        groupId,
        ownsRunningTasksService,
        reason
      );
    }

    // Kill all processes — await forked runner cleanup for graceful shutdown
    const forkedCleanup = this.forkedProcessTaskRunner.cleanup();
    const continuousTaskIds = new Set(continuousSnapshot.map(([id]) => id));
    await Promise.all([
      forkedCleanup,
      probesStopped,
      ...continuousSnapshot.map(async ([taskId, { runningTask }]) => {
        try {
          await runningTask.kill();
        } catch (e) {
          console.error(`Unable to terminate ${taskId}\nError:`, e);
        }
      }),
      ...Array.from(this.runningDiscreteTasks).map(
        async ([taskId, { runningTask }]) => {
          try {
            await runningTask.kill();
          } catch (e) {
            console.error(`Unable to terminate ${taskId}\nError:`, e);
          }
        }
      ),
      // Skip tasks already killed via continuousSnapshot to avoid duplicate signals
      ...Array.from(this.runningRunCommandsTasks)
        .filter(([taskId]) => !continuousTaskIds.has(taskId))
        .map(async ([taskId, t]) => {
          try {
            await t.kill();
          } catch (e) {
            console.error(`Unable to terminate ${taskId}\nError:`, e);
          }
        }),
    ]);

    // Discrete exit promises resolve promptly (process kill → getResults →
    // postRunSteps → resolve). Await them so lifecycle endTasks() completes
    // before run() returns and endCommand() is called.
    await Promise.all(this.discreteTaskExitHandled.values());
  }

  private setupSignalHandlers() {
    // Use process.on (not once) so the handler stays registered and absorbs
    // re-raised signals from signal-exit. Without this, signal-exit's handler
    // sees no remaining listeners after our once-handler auto-removes, and
    // re-raises the signal — killing the process before async cleanup completes.
    // The cleanup() idempotency guard (cleanupPromise) prevents double execution.
    const handleSignal = (signal: NodeJS.Signals) => {
      if (this.stopRequested) return;
      this.stopRequested = true;
      if (!this.tuiEnabled) {
        // Synchronously remove DB entries before async cleanup to prevent
        // new nx processes from seeing stale "Waiting for ..." messages.
        for (const [taskId, { ownsRunningTasksService }] of this
          .runningContinuousTasks) {
          if (ownsRunningTasksService) {
            this.runningTasksService?.removeRunningTask(taskId);
          }
        }
      }
      if (signal === 'SIGINT' && !this.tuiEnabled) {
        // Silence output — pnpm (and similar wrappers) may exit before nx
        // finishes cleanup, returning the shell prompt. Any output after
        // that point would appear after the prompt.
        const noop = (_chunk, _encoding, callback) => {
          if (callback) callback();
          return true;
        };
        process.stdout.write = noop as any;
        process.stderr.write = noop as any;
      }
      this.cleanup().finally(() => {
        if (this.resolveStopPromise) {
          this.resolveStopPromise();
        } else {
          process.exit(signalToCode(signal));
        }
      });
    };
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      const handler = () => handleSignal(signal);
      this.signalHandlers.push([signal, handler]);
      process.on(signal, handler);
    }
  }

  // Registered at child creation, so unlike subscribing to RunningTask.onExit
  // after the fact it cannot miss an exit that already happened.
  waitForContinuousTaskExit(taskId: string): Promise<void> {
    return this.continuousTaskExitHandled.get(taskId) ?? Promise.resolve();
  }

  // Releases the process-level listeners registered by setupSignalHandlers.
  // Each closes over `this`, so a long-lived caller (an Nx Cloud agent creates
  // an orchestrator per invocation) leaks whole orchestrators until they run.
  async dispose() {
    // The forked runner's exit handler is the last-resort kill for child
    // processes, and a batch child can outlive its results message. Reap
    // children first so removing the handler cannot orphan a live one.
    try {
      await this.forkedProcessTaskRunner.cleanup();
    } catch (e) {
      console.error('Failed to clean up child processes on dispose:', e);
    }
    for (const [signal, handler] of this.signalHandlers) {
      process.off(signal, handler);
    }
    this.signalHandlers = [];
    this.forkedProcessTaskRunner.removeProcessEventListeners();
  }

  private cleanUpUnneededContinuousTasks() {
    const incompleteTasks = this.tasksSchedule.getIncompleteTasks();
    const neededContinuousTasks = new Set<string>();
    for (const task of incompleteTasks) {
      // Keep initiating tasks that are still incomplete
      if (task.continuous && this.initializingTaskIds.has(task.id)) {
        neededContinuousTasks.add(task.id);
      }

      const continuousDependencies =
        this.taskGraph.continuousDependencies[task.id];
      for (const continuousDependency of continuousDependencies) {
        neededContinuousTasks.add(continuousDependency.id);
      }
    }

    for (const [taskId, entry] of this.runningContinuousTasks) {
      if (!neededContinuousTasks.has(taskId)) {
        // Mark as intentional kill before calling kill()
        // onExit will see this and use success/Stopped
        entry.stoppingReason = 'fulfilled';
        entry.runningTask.kill();
      }
    }
  }
}

// Returned while a shared owner is still being followed, so the caller can
// detach the SharedRunningTask once one is attached.
class SharedFollowHandle extends RunningTask {
  private shared?: SharedRunningTask;
  private killed = false;
  private exitCallbacks: Array<(code: number) => void> = [];

  bind(shared: SharedRunningTask) {
    this.shared = shared;
    for (const cb of this.exitCallbacks) {
      shared.onExit(cb);
    }
    this.exitCallbacks = [];
    if (this.killed) {
      shared.kill();
    }
  }

  getResults(): Promise<{ code: number; terminalOutput: string }> {
    return Promise.reject(
      new Error('Results cannot be retrieved from a shared task')
    );
  }

  kill(): void {
    this.killed = true;
    this.shared?.kill();
  }

  onExit(cb: (code: number) => void): void {
    if (this.shared) {
      this.shared.onExit(cb);
    } else {
      this.exitCallbacks.push(cb);
    }
  }

  onOutput(): void {}

  send(): void {}
}

export function getThreadPoolSize(
  options: NxArgs & DefaultTasksRunnerOptions,
  taskGraph: TaskGraph
): { discrete: number; continuous: number; total: number } {
  if (
    (options as any)['parallel'] === 'false' ||
    (options as any)['parallel'] === false
  ) {
    (options as any)['parallel'] = 1;
  } else if (
    (options as any)['parallel'] === 'true' ||
    (options as any)['parallel'] === true ||
    (options as any)['parallel'] === undefined ||
    (options as any)['parallel'] === ''
  ) {
    (options as any)['parallel'] = Number((options as any)['maxParallel'] || 3);
  }

  const continuousCount = Object.values(taskGraph.tasks).filter(
    (t) => t.continuous
  ).length;

  const discrete = options['parallel'];
  const continuous = continuousCount;
  const total = discrete + continuous;

  return { discrete, continuous, total };
}
