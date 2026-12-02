import { writeFileSync } from 'fs';
import { defaultMaxListeners } from 'events';
import { performance } from 'perf_hooks';
import type { OutputStyle } from '../command-line/yargs-utils/shared-options';
import type { NxJsonConfiguration } from '../config/nx-json';
import type { ProjectGraph } from '../config/project-graph';
import type { Task, TaskGraph } from '../config/task-graph';
import type { DaemonClient } from '../daemon/client/client';
import { getTaskDetails, hashTask, hashTasks } from '../hasher/hash-task';
import type { TaskHasher } from '../hasher/task-hasher';
import {
  BatchStatus,
  type HostCall,
  IS_WASM,
  NativeTaskOrchestrator as RustTaskOrchestrator,
  type NativeOrchestratorTaskStatic,
  type NativeTaskResult,
  type OutputFile,
  TaskStatus as NativeTaskStatus,
  parseTaskStatus,
  type TaskOutputs,
} from '../native';
import { readProjectsConfigurationFromProjectGraph } from '../project-graph/project-graph';
import type { NxArgs } from '../utils/command-line-utils';
import { getLocalDbConnection } from '../utils/db-connection';
import { signalToCode } from '../utils/exit-codes';
import { output, printsTaskOutput } from '../utils/output';
import {
  type Cache,
  type CachedResult,
  type DbCache,
  dbCacheEnabled,
  getCache,
  sweepBatchOutputs,
} from './cache';
import type { DefaultTasksRunnerOptions } from './default-tasks-runner';
import { ForkedProcessTaskRunner } from './forked-process-task-runner';
import { isTuiEnabled } from './is-tui-enabled';
import type { TaskResult } from './life-cycle';
import {
  readScheduleInitData,
  toBatch,
  toOrchestratorTaskGraph,
} from './native-tasks-schedule';
import {
  getReadyDependencies,
  getReadyWhenConfig,
} from './readiness/ready-when';
import type { RunningTask } from './running-tasks/running-task';
import {
  getEnvVariablesForBatchProcess,
  getInvocationAncestorPids,
  getInvocationRootPid,
  getTaskSpecificEnv,
} from './task-env';
import {
  getTaskLaunchSettings,
  launchTask,
  type TaskLaunchContext,
} from './task-launch';
import { getThreadPoolSize } from './task-orchestrator';
import type { TaskStatus } from './tasks-runner';
import type { Batch } from './tasks-schedule';
import { runBatch } from './batch-run';
import {
  expandInitiatingTasksThroughNoop,
  getExecutorForTask,
  getExecutorNameForTask,
  getTaskHash,
  hashTaskOverrides,
} from './utils';

const DISPLAY_STATUSES = {
  Stopped: NativeTaskStatus.Stopped,
  Skipped: NativeTaskStatus.Skipped,
  Shared: NativeTaskStatus.Shared,
};

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * `TaskOrchestrator` with its run loop in Rust (`NX_RUST_TASK_ORCHESTRATOR`).
 * The loop decides what runs when; this class does the work only JS can for
 * it - hashing, the cache, life cycles and executors - through `host`.
 */
export class NativeTaskOrchestrator {
  private readonly tuiEnabled = isTuiEnabled();
  private readonly projects = readProjectsConfigurationFromProjectGraph(
    this.projectGraph
  ).projects;
  private readonly cache: DbCache | Cache = getCache(this.options);
  private readonly taskDetails = getTaskDetails();
  private readonly forkedProcessTaskRunner = new ForkedProcessTaskRunner(
    this.options,
    this.tuiEnabled
  );
  private readonly native: RustTaskOrchestrator;

  private taskSpecificEnvs = new Map<string, NodeJS.ProcessEnv>();
  private cachedResults = new Map<string, CachedResult & { remote: boolean }>();
  private copiedOutputFiles = new Map<string, OutputFile[]>();
  private tasksWithPersistedOutput = new Set<string>();
  private runningTasks = new Map<string, RunningTask>();
  private runningRunCommandsTasks = new Map<string, RunningTask>();
  private waitingLogged = new Set<string>();
  private signalHandlers: Array<[NodeJS.Signals, () => void]> = [];
  private stopRequested = false;
  private running = false;

  constructor(
    private readonly hasher: TaskHasher,
    private readonly initiatingProject: string | null | undefined,
    private readonly initiatingTasks: Task[],
    private readonly projectGraph: ProjectGraph,
    private readonly taskGraph: TaskGraph,
    private readonly nxJson: NxJsonConfiguration,
    private readonly options: NxArgs & DefaultTasksRunnerOptions,
    private readonly bail: boolean | undefined,
    private readonly daemon: DaemonClient,
    private readonly specifiedOutputStyle: OutputStyle | undefined,
    private readonly resolvedOutputStyle: OutputStyle,
    private readonly fullTaskGraph: TaskGraph = taskGraph,
    private readonly hashingDeferredTaskIds?: ReadonlySet<string>
  ) {
    const graph = toOrchestratorTaskGraph(taskGraph);
    const statics = graph.tasks.map(({ id }) =>
      this.readTaskStatic(taskGraph.tasks[id])
    );
    const initiatingTaskIds = expandInitiatingTasksThroughNoop(
      initiatingTasks,
      taskGraph,
      projectGraph
    );
    this.native = new RustTaskOrchestrator(
      graph,
      statics,
      {
        parallel: typeof options.parallel === 'number' ? options.parallel : 0,
        bail: !!bail,
        doNotSkipCache:
          options.skipNxCache === false || options.skipNxCache === undefined,
        tuiEnabled: this.tuiEnabled,
        cacheFailures: process.env.NX_CACHE_FAILURES == 'true',
        usesDbCache: dbCacheEnabled(),
        batch: options.batch,
        initiatingTaskIds: [...initiatingTaskIds],
        hashingDeferredTaskIds: [...(hashingDeferredTaskIds ?? [])],
        probedProducers: getReadyDependencies(fullTaskGraph, projectGraph),
        invocationRootPid: IS_WASM ? undefined : getInvocationRootPid(),
        invocationAncestorPids: IS_WASM ? [] : getInvocationAncestorPids(),
      },
      IS_WASM ? null : getLocalDbConnection(),
      (call) => this.host(call)
    );
  }

  // What the schedule asks about a task, read once; a lookup that throws is
  // reported where the schedule asks, as `TasksSchedule` does
  private readTaskStatic(task: Task): NativeOrchestratorTaskStatic {
    const result: NativeOrchestratorTaskStatic = {
      hasBatchImplementation: false,
      preferBatch: false,
      hasReadyWhenConfig: getReadyWhenConfig(task, this.projectGraph) != null,
      hasOutputs: task.outputs.length > 0,
      overridesHash: hashTaskOverrides(task),
    };
    try {
      result.executorName =
        getExecutorNameForTask(task, this.projectGraph) ?? undefined;
    } catch (e) {
      result.executorNameError = errorMessage(e);
    }
    try {
      const { batchImplementationFactory, preferBatch } = getExecutorForTask(
        task,
        this.projects
      );
      result.hasBatchImplementation = !!batchImplementationFactory;
      result.preferBatch = !!preferBatch;
    } catch (e) {
      result.batchInfoError = errorMessage(e);
    }
    return result;
  }

  async init() {
    this.setupSignalHandlers();
    await this.native.init();
  }

  async run(): Promise<Record<string, TaskStatus>> {
    this.setupSignalHandlers();
    const { discrete, continuous, total } = getThreadPoolSize(
      this.options,
      this.taskGraph
    );
    process.stdout.setMaxListeners(total + defaultMaxListeners);
    process.stderr.setMaxListeners(total + defaultMaxListeners);
    process.setMaxListeners(total + defaultMaxListeners);
    if (this.tuiEnabled) {
      this.options.lifeCycle.registerForcedShutdownCallback?.(() => {
        this.stopRequested = true;
        void this.native.stop();
      });
    }

    this.running = true;
    try {
      const statuses = await this.native.run(discrete, continuous);
      return Object.fromEntries(
        statuses.map(({ taskId, status }) => [taskId, status as TaskStatus])
      );
    } finally {
      this.running = false;
      await this.dispose();
    }
  }

  // Synchronous, like TaskOrchestrator's; a failure surfaces where the task
  // is awaited
  processTasks(taskIds: string[]) {
    this.native.processTasks(taskIds).catch(() => {});
  }

  nextBatch(): Batch | null {
    const batch = this.native.nextBatch();
    return batch ? toBatch(batch, this.taskGraph.tasks) : null;
  }

  async applyFromCacheOrRunBatch(
    doNotSkipCache: boolean,
    batch: Batch,
    groupId: number
  ): Promise<TaskResult[]> {
    const taskIds = Object.keys(batch.taskGraph.tasks);
    const results = await this.native.applyFromCacheOrRunBatch(
      doNotSkipCache,
      {
        id: batch.id,
        executorName: batch.executorName,
        taskIds,
        dependencies: taskIds.map((id) => batch.taskGraph.dependencies[id]),
        continuousDependencies: taskIds.map(
          (id) => batch.taskGraph.continuousDependencies[id] ?? []
        ),
        roots: batch.taskGraph.roots,
      },
      groupId
    );
    return results.map((r) => this.toTaskResult(r));
  }

  async resolveCachedTasks(
    doNotSkipCache: boolean,
    tasks: Task[],
    groupId: number
  ): Promise<TaskResult[]> {
    const results = await this.native.resolveCachedTasks(
      doNotSkipCache,
      tasks.map((t) => t.id),
      groupId
    );
    return results.map((r) => this.toTaskResult(r));
  }

  async runTaskDirectly(
    doNotSkipCache: boolean,
    task: Task,
    groupId: number
  ): Promise<TaskResult> {
    return this.toTaskResult(
      await this.native.runTaskDirectly(doNotSkipCache, task.id, groupId)
    );
  }

  async dispose() {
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
    this.native.dispose();
  }

  private toTaskResult(r: NativeTaskResult): TaskResult {
    return {
      task: this.taskGraph.tasks[r.taskId],
      status: r.status as TaskStatus,
      code: r.code,
      terminalOutput: r.terminalOutput ?? undefined,
    };
  }

  private setupSignalHandlers() {
    if (this.signalHandlers.length > 0) return;
    // `on`, not `once`: the handler stays to absorb signals signal-exit re-raises
    const handleSignal = (signal: NodeJS.Signals) => {
      if (this.stopRequested) return;
      this.stopRequested = true;
      if (signal === 'SIGINT' && !this.tuiEnabled) {
        // A wrapper like pnpm may return the prompt before cleanup finishes
        const noop = (
          _chunk: unknown,
          _encoding: unknown,
          callback?: () => void
        ) => {
          if (callback) callback();
          return true;
        };
        process.stdout.write = noop as any;
        process.stderr.write = noop as any;
      }
      this.native.stop().finally(() => {
        if (!this.running) {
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

  private launchContext(): TaskLaunchContext {
    return {
      options: this.options,
      projectGraph: this.projectGraph,
      projects: this.projects,
      fullTaskGraph: this.fullTaskGraph,
      tuiEnabled: this.tuiEnabled,
      initiatingProject: this.initiatingProject,
      initiatingTasks: this.initiatingTasks,
      forkedProcessTaskRunner: this.forkedProcessTaskRunner,
      tasksWithPersistedOutput: this.tasksWithPersistedOutput,
      runningRunCommandsTasks: this.runningRunCommandsTasks,
    };
  }

  private batchFoldRenders = new Map<string, number>();
  private batchEnv = getEnvVariablesForBatchProcess(
    this.options.skipNxCache,
    this.options.captureStderr
  );

  private task(taskId: string): Task {
    return this.taskGraph.tasks[taskId];
  }

  private host({ kind, payload }: HostCall): Promise<unknown> {
    const handler = this.handlers[kind as keyof typeof this.handlers] as
      | ((payload: any) => Promise<unknown>)
      | undefined;
    if (!handler) {
      return Promise.reject(
        new Error(`Unknown task orchestrator call "${kind}"`)
      );
    }
    // `undefined` has no JSON form
    return Promise.resolve()
      .then(() => handler(payload))
      .then((result) => result ?? null);
  }

  private readonly handlers = {
    init: async () => {
      const [data] = await Promise.all([
        readScheduleInitData(this.projectGraph, this.taskGraph),
        this.forkedProcessTaskRunner.init(),
        'init' in this.cache ? this.cache.init() : null,
      ]);
      return data;
    },

    processTask: async ({ taskId }: { taskId: string }) => {
      const task = this.task(taskId);
      const taskSpecificEnv = getTaskSpecificEnv(task, this.projectGraph);
      this.taskSpecificEnvs.set(taskId, taskSpecificEnv);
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
      await this.options.lifeCycle.scheduleTask?.(task);
      return task.hash ?? null;
    },

    hashTasks: async ({
      taskIds,
      rehash,
    }: {
      taskIds: string[];
      rehash: boolean;
    }) => {
      const tasks = taskIds.map((id) => this.task(id));
      if (rehash) {
        // hashTasks skips tasks that already have a hash
        for (const task of tasks) {
          task.hash = undefined;
          task.hashDetails = undefined;
        }
      }
      // Each task's own env, so the cache key matches the single-task path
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
      return Object.fromEntries(
        tasks.filter((t) => t.hash).map((t) => [t.id, t.hash])
      );
    },

    cacheGetBatch: async ({ taskIds }: { taskIds: string[] }) => {
      const tasks = taskIds.map((id) => this.task(id)) as (Task & {
        hash: string;
      })[];
      const results = await this.cache.getBatch(tasks);
      const hits = [];
      for (const task of tasks) {
        const cachedResult = results.get(task.hash);
        if (!cachedResult) continue;
        this.cachedResults.set(task.id, cachedResult);
        hits.push({
          taskId: task.id,
          code: cachedResult.code,
          terminalOutput: cachedResult.terminalOutput,
          remote: cachedResult.remote,
        });
      }
      return hits;
    },

    outputsMatch: async ({ taskIds }: { taskIds: string[] }) => {
      if (!this.daemon?.enabled()) return null;
      return this.daemon.outputsHashesMatchBatch(
        taskIds.map((id) => {
          const task = this.task(id);
          return { outputs: task.outputs, hash: task.hash! };
        })
      );
    },

    copyFilesFromCache: async ({ taskId }: { taskId: string }) => {
      const task = this.task(taskId);
      const files = await this.cache.copyFilesFromCache(
        task.hash!,
        this.cachedResults.get(taskId)!,
        task.outputs
      );
      if (files) this.copiedOutputFiles.set(taskId, files);
    },

    startTasks: async ({
      taskIds,
      groupId,
    }: {
      taskIds: string[];
      groupId: number;
    }) => {
      const tasks = taskIds.map((id) => this.task(id));
      const now = Date.now();
      for (const task of tasks) {
        task.startTime = now;
      }
      await this.options.lifeCycle.startTasks?.(tasks, { groupId });
    },

    endTasks: async ({
      results,
      groupId,
    }: {
      results: NativeTaskResult[];
      groupId: number;
    }) => {
      await this.options.lifeCycle.endTasks?.(
        results.map((r) => this.toTaskResult(r)),
        { groupId }
      );
    },

    markEnded: async ({ taskIds }: { taskIds: string[] }) => {
      const now = Date.now();
      for (const id of taskIds) {
        // Batches report their own timing
        this.task(id).endTime ??= now;
      }
    },

    printTaskTerminalOutput: async ({
      taskId,
      status,
      terminalOutput,
    }: {
      taskId: string;
      status: TaskStatus;
      terminalOutput: string;
    }) => {
      this.options.lifeCycle.printTaskTerminalOutput?.(
        this.task(taskId),
        status,
        terminalOutput
      );
    },

    setTaskStatus: async ({
      taskId,
      status,
      display,
    }: {
      taskId: string;
      status: TaskStatus;
      display: 'Stopped' | 'Skipped' | 'Shared' | null;
    }) => {
      this.options.lifeCycle.setTaskStatus?.(
        taskId,
        display ? DISPLAY_STATUSES[display] : parseTaskStatus(status)
      );
    },

    scheduleTask: async ({ taskId }: { taskId: string }) => {
      await this.options.lifeCycle.scheduleTask?.(this.task(taskId));
    },

    onReadinessHold: async ({ producerIds }: { producerIds: string[] }) => {
      for (const producerId of producerIds) {
        if (
          !this.waitingLogged.has(producerId) &&
          !this.tuiEnabled &&
          printsTaskOutput(this.resolvedOutputStyle)
        ) {
          this.waitingLogged.add(producerId);
          console.log(`Waiting for "${producerId}" to be ready...`);
        }
      }
    },

    setEstimatedTaskTimings: async ({
      timings,
    }: {
      timings: Record<string, number>;
    }) => {
      this.options.lifeCycle.setEstimatedTaskTimings?.(timings);
    },

    performanceMark: async ({ name }: { name: string }) => {
      performance.mark(name);
      if (name === 'task-execution:end') {
        performance.measure(
          'task-execution',
          'task-execution:start',
          'task-execution:end'
        );
      }
    },

    finishRun: async () => {
      this.cache.removeOldCacheRecords();
      sweepBatchOutputs();
    },

    persistTerminalOutputs: async ({
      results,
      writtenByCache,
    }: {
      results: NativeTaskResult[];
      writtenByCache: string[];
    }) => {
      const written = new Set(writtenByCache);
      const toRecord: { hash: string; size: number }[] = [];
      for (const { taskId, status, terminalOutput } of results) {
        const task = this.task(taskId);
        if (
          terminalOutput === undefined ||
          terminalOutput === null ||
          // A task that failed before it was hashed has no path to write to
          !task.hash ||
          status === 'skipped' ||
          status === 'local-cache' ||
          status === 'local-cache-kept-existing' ||
          status === 'remote-cache' ||
          written.has(taskId)
        ) {
          continue;
        }
        if (!this.tasksWithPersistedOutput.has(taskId)) {
          this.tasksWithPersistedOutput.add(taskId);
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
    },

    cachePut: async ({ results }: { results: NativeTaskResult[] }) => {
      performance.mark('cache-results-start');
      await Promise.all(
        results.map(async ({ taskId, code, terminalOutput }) => {
          const task = this.task(taskId);
          if (terminalOutput === undefined || terminalOutput === null) {
            throw new Error(`Task ${task.id} has no terminal output to cache.`);
          }
          const files = await this.cache.put(
            task,
            terminalOutput,
            task.outputs,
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
    },

    recordOutputs: async ({
      record,
      release,
    }: {
      record: string[];
      release: string[];
    }) => {
      const recorded = new Set(record);
      const entries: TaskOutputs[] = [];
      for (const taskId of release) {
        const files = this.copiedOutputFiles.get(taskId);
        this.copiedOutputFiles.delete(taskId);
        if (recorded.has(taskId)) {
          const task = this.task(taskId);
          entries.push({
            outputs: task.outputs,
            hash: getTaskHash(task),
            files,
          });
        }
      }
      if (entries.length > 0 && this.daemon?.enabled()) {
        await this.daemon.recordOutputsHashBatch(entries);
      }
    },

    runTask: async ({
      taskId,
      extraEnv,
      isLastTask,
    }: {
      taskId: string;
      extraEnv: Record<string, string>;
      isLastTask: boolean;
    }) => {
      const task = this.task(taskId);
      const { pipeOutput, temporaryOutputPath, streamOutput, env } =
        await getTaskLaunchSettings(
          {
            ...this.launchContext(),
            specifiedOutputStyle: this.specifiedOutputStyle,
            resolvedOutputStyle: this.resolvedOutputStyle,
            temporaryOutputPath: (t) => this.cache.temporaryOutputPath(t),
          },
          task,
          this.taskSpecificEnvs.get(taskId) ?? {},
          !!task.continuous
        );
      Object.assign(env, extraEnv);
      const runningTask = await launchTask(
        this.launchContext(),
        task,
        streamOutput,
        env,
        temporaryOutputPath,
        pipeOutput,
        () => isLastTask
      );
      this.runningTasks.set(taskId, runningTask);
    },

    taskOutcome: async ({ taskId }: { taskId: string }) => {
      const runningTask = this.runningTasks.get(taskId);
      try {
        // Rejects if run-commands cannot start or a forked child died before
        // writing its log, so postRunSteps writes the log instead
        return await runningTask!.getResults();
      } catch (e) {
        this.tasksWithPersistedOutput.delete(taskId);
        return {
          code: 1,
          terminalOutput: (e as Error)?.message ?? String(e),
        };
      } finally {
        this.runningTasks.delete(taskId);
      }
    },

    killTask: async ({ taskId }: { taskId: string }) => {
      try {
        await this.runningTasks.get(taskId)?.kill();
      } catch (e) {
        console.error(`Unable to terminate ${taskId}\nError:`, e);
      }
    },

    forgetPersistedOutput: async ({ taskId }: { taskId: string }) => {
      this.tasksWithPersistedOutput.delete(taskId);
    },

    registerRunningBatch: async ({
      batchId,
      executorName,
      taskIds,
    }: {
      batchId: string;
      executorName: string;
      taskIds: string[];
    }) => {
      this.options.lifeCycle.registerRunningBatch?.(batchId, {
        executorName,
        taskIds,
      });
    },

    runBatch: async ({
      batch,
    }: {
      batch: {
        id: string;
        executorName: string;
        taskIds: string[];
        dependencies: TaskGraph['dependencies'];
        continuousDependencies: TaskGraph['continuousDependencies'];
        roots: string[];
      };
    }) => {
      const taskGraph: TaskGraph = {
        tasks: Object.fromEntries(
          batch.taskIds.map((id) => [id, this.task(id)])
        ),
        dependencies: batch.dependencies,
        continuousDependencies: batch.continuousDependencies,
        roots: batch.roots,
      };
      const results = await runBatch(
        {
          options: this.options,
          projectGraph: this.projectGraph,
          taskGraph: this.taskGraph,
          fullTaskGraph: this.fullTaskGraph,
          forkedProcessTaskRunner: this.forkedProcessTaskRunner,
          tuiEnabled: this.tuiEnabled,
          resolvedOutputStyle: this.resolvedOutputStyle,
          batchFoldRenders: this.batchFoldRenders,
          isStopping: () => this.stopRequested,
        },
        { id: batch.id, executorName: batch.executorName, taskGraph },
        this.batchEnv,
        0
      );
      this.forkedProcessTaskRunner.cleanUpBatchProcesses();
      return results.map(({ task, status, code, terminalOutput }) => ({
        taskId: task.id,
        status,
        code,
        terminalOutput,
      }));
    },

    setBatchStatus: async ({
      batchId,
      success,
    }: {
      batchId: string;
      success: boolean;
    }) => {
      this.options.lifeCycle.setBatchStatus?.(
        batchId,
        success ? BatchStatus.Success : BatchStatus.Failure
      );
    },

    cleanupProcesses: async () => {
      await Promise.all([
        this.forkedProcessTaskRunner.cleanup(),
        ...Array.from(this.runningRunCommandsTasks).map(async ([taskId, t]) => {
          try {
            await t.kill();
          } catch (e) {
            console.error(`Unable to terminate ${taskId}\nError:`, e);
          }
        }),
      ]);
    },

    reportInvocationLoop: async ({
      chain,
      taskId,
    }: {
      chain: string[];
      taskId: string;
    }) => {
      const task = this.task(taskId);
      output.error({
        title: 'Recursive task invocation detected',
        bodyLines: [
          `Nx detected a recursive loop of task invocations:`,
          ``,
          `  ${chain.join(' -> ')} -> ${task.id}`,
          ``,
          `Task "${task.id}" was already invoked by a parent Nx process in this chain.`,
          `This typically happens when a task's command (e.g., "nx ${task.target.target} ${task.target.project}")`,
          `triggers a chain of tasks that eventually re-invokes itself.`,
          ``,
          `To fix this, review the command configuration for the tasks in the chain above.`,
        ],
      });
      process.exit(1);
    },
  };
}

export function nativeTaskOrchestratorEnabled() {
  return process.env.NX_RUST_TASK_ORCHESTRATOR === 'true' && !IS_WASM;
}
