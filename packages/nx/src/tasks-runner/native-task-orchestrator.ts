import { appendFileSync, statSync, writeFileSync } from 'fs';
import { relative } from 'path';
import * as pc from 'picocolors';
import { defaultMaxListeners } from 'events';
import { performance } from 'perf_hooks';
import type { OutputStyle } from '../command-line/yargs-utils/shared-options';
import type { TaskResult as BatchTaskResult } from '../config/misc-interfaces';
import type { NxJsonConfiguration } from '../config/nx-json';
import type { ProjectGraph } from '../config/project-graph';
import type { Task, TaskGraph } from '../config/task-graph';
import type { DaemonClient } from '../daemon/client/client';
import { getTaskDetails, hashTask, hashTasks } from '../hasher/hash-task';
import { nativeTaskGraph } from '../hasher/native-task-hasher-impl';
import {
  hashTaskCommand,
  nativeHashingOf,
  type TaskHasher,
} from '../hasher/task-hasher';
import {
  BatchStatus,
  type CachedOutputs,
  type HostCall,
  AppLifeCycle,
  IS_WASM,
  NativeTaskOrchestrator as RustTaskOrchestrator,
  type NativeOrchestratorTaskStatic,
  type NativeTaskResult,
  type OutputFile,
  TaskStatus as NativeTaskStatus,
  parseTaskStatus,
  type NativeProducerWait,
  TaskReadiness,
  type TaskOutputs,
  type HashInputs,
} from '../native';
import { readProjectsConfigurationFromProjectGraph } from '../project-graph/project-graph';
import type { NxArgs } from '../utils/command-line-utils';
import { getDbConnection, getLocalDbConnection } from '../utils/db-connection';
import { signalToCode } from '../utils/exit-codes';
import { logger } from '../utils/logger';
import { SchemaError } from '../utils/params';
import {
  output,
  printsTaskOutput,
  shouldGroupBatchOutput,
} from '../utils/output';
import { readPerfLoggingMode } from '../utils/perf-logging-mode';
import { workspaceRoot } from '../utils/workspace-root';
import { DbCache, getCache, sweepBatchOutputs } from './cache';
import type { DefaultTasksRunnerOptions } from './default-tasks-runner';
import {
  ForkedProcessTaskRunner,
  logBatchStart,
  workerPath,
} from './forked-process-task-runner';
import { isTuiEnabled } from './is-tui-enabled';
import {
  CompositeLifeCycle,
  type LifeCycle,
  type TaskResult,
} from './life-cycle';
import {
  readProjectDependencies,
  toBatch,
  toOrchestratorTaskGraph,
} from './native-tasks-schedule';
import { waitForReadiness } from './readiness/probes';
import { READY_URL_ENV } from './readiness/ready-signal';
import {
  ReadySignalServer,
  readySignalSocketPath,
} from './readiness/ready-signal-server';
import {
  DEFAULT_READY_TIMEOUT,
  getReadyDependencies,
  getReadyProducerIds,
  getReadyWhen,
  getReadyWhenConfig,
  getReadyWhenInputs,
  getReadyWhenWait,
  InvalidReadyWhenError,
  mayReportReadyUrl,
  type NormalizedReadyWhen,
  NotReadyError,
  readinessTimeoutError,
  type ReadyWhenInputs,
} from './readiness/ready-when';
import { NativeRunningTask } from './running-tasks/native-running-task';
import { NoopChildProcess } from './running-tasks/noop-child-process';
import type { RunningTask } from './running-tasks/running-task';
import { SharedRunningTask } from './running-tasks/shared-running-task';
import {
  getEnvVariablesForBatchProcess,
  getInvocationAncestorPids,
  getInvocationRootPid,
  getOwnerTargetForTask,
  getTaskSpecificEnv,
} from './task-env';
import {
  getTaskLaunchSettings,
  launchTask,
  type NativeForkPlan,
  planNativeFork,
  forkMessage,
  planNativeRunCommands,
  exactJson,
  runCommandsOptionsJson,
  type TaskLaunchContext,
  taskStreamsOutput,
} from './task-launch';
import { getTaskIOService, notifyTaskProcessStart } from './task-io-service';
import { getProcessMetricsService } from './process-metrics-service';
import {
  getProcessRunningTasksService,
  getThreadPoolSize,
} from './task-orchestrator';
import type { TaskStatus } from './tasks-runner';
import type { Batch } from './tasks-schedule';
import {
  applyBatchTaskResult,
  batchTaskResults,
  type BatchRunContext,
  printsBatchOutput,
  renderBatchResults,
  renderCrashedBatch,
  runBatch,
} from './batch-run';
import { BatchMessageType, type BatchResults } from './batch/batch-messages';
import { pruneTaskGraph } from './prune-task-graph';
import {
  discardBatchCapture,
  mintBatchCapturePath,
  warnBatchCaptureFailed,
} from './running-tasks/batch-process';
import {
  expandInitiatingTasksThroughNoop,
  getExecutorForTask,
  getExecutorNameForTask,
  getTaskHash,
  hashTaskOverrides,
  // TODO(v25): remove custom hasher support (NXC-5052).
  getCustomHasher,
} from './utils';

type NativePlan =
  | NonNullable<ReturnType<typeof planNativeRunCommands>>
  | NativeForkPlan;

const DISPLAY_STATUSES = {
  Stopped: NativeTaskStatus.Stopped,
  Skipped: NativeTaskStatus.Skipped,
  Shared: NativeTaskStatus.Shared,
};

interface NativeStatusUpdate {
  taskId: string;
  status: TaskStatus;
  display: 'Stopped' | 'Skipped' | 'Shared' | null;
}

function findTui(lifeCycle: LifeCycle): AppLifeCycle | null {
  const isTui = (l: LifeCycle) => l instanceof AppLifeCycle;
  const tui =
    lifeCycle instanceof CompositeLifeCycle
      ? lifeCycle.find(isTui)
      : isTui(lifeCycle)
        ? lifeCycle
        : undefined;
  return (tui as unknown as AppLifeCycle | undefined) ?? null;
}

// This orchestrator never runs on WASM, the only place the cache isn't DbCache
function dbCache(options: DefaultTasksRunnerOptions): DbCache {
  const cache = getCache(options);
  if (!(cache instanceof DbCache)) {
    throw new Error('The native task orchestrator needs the database cache.');
  }
  return cache;
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

const KNOWN_STATUSES = new Set<string>([
  'success',
  'failure',
  'skipped',
  'stopped',
  'local-cache-kept-existing',
  'local-cache',
  'remote-cache',
] satisfies TaskStatus[]);

const PERF_LOGGING = readPerfLoggingMode().enabled;

/** A `Batch`, as Rust sends it */
interface NativeBatch {
  id: string;
  executorName: string;
  taskIds: string[];
  dependencies: TaskGraph['dependencies'];
  continuousDependencies: TaskGraph['continuousDependencies'];
  roots: string[];
}

function toNativeResults(results: TaskResult[]) {
  return results.map(({ task, status, code, terminalOutput }) => ({
    taskId: task.id,
    // Batch executors report statuses untyped; Rust accepts only known ones
    status: KNOWN_STATUSES.has(status) ? status : 'failure',
    code,
    terminalOutput,
  }));
}

// `orchestrator:js-sync:*` is the time the handler holds the JS thread before
// its first await; `orchestrator:js:*` is until it settles
async function timed(
  kind: string,
  handler: (payload: any) => Promise<unknown>,
  payload: unknown
) {
  const start = performance.now();
  const result = handler(payload);
  performance.measure(`orchestrator:js-sync:${kind}`, {
    start,
    end: performance.now(),
  });
  try {
    return await result;
  } finally {
    performance.measure(`orchestrator:js:${kind}`, {
      start,
      end: performance.now(),
    });
  }
}

/**
 * `TaskOrchestrator` with its run loop in Rust, behind `NX_NATIVE_EXPERIMENT`.
 * The loop decides what runs when; this class does the work only JS can for
 * it - hashing, the remote cache, life cycles and executors - through `host`.
 */
export class NativeTaskOrchestrator {
  private readonly tuiEnabled = isTuiEnabled();
  private readonly tui: AppLifeCycle | null;
  private readonly projects = readProjectsConfigurationFromProjectGraph(
    this.projectGraph
  ).projects;
  private readonly cache = dbCache(this.options);
  private readonly taskDetails = getTaskDetails();
  private readonly forkedProcessTaskRunner = new ForkedProcessTaskRunner(
    this.options,
    this.tuiEnabled
  );
  private readonly native: RustTaskOrchestrator;

  private taskSpecificEnvs = new Map<string, NodeJS.ProcessEnv>();
  private tasksWithPersistedOutput = new Set<string>();
  private runningTasks = new Map<string, RunningTask>();
  // Servers Rust runs for callers of `startContinuousTask`, until they exit
  private nativeRunningTasks = new Map<string, NativeRunningTask>();
  // Taken at launch: a RunningTask drops onExit listeners added after it exits
  private taskResults = new Map<
    string,
    Promise<{ code: number; terminalOutput: string }>
  >();
  private runningRunCommandsTasks = new Map<string, RunningTask>();
  private waitingLogged = new Set<string>();
  private readonly runningTasksService = getProcessRunningTasksService();
  private readonly waitedProducers: Set<string>;
  // Deduplicated, for the readyWhen inputs Rust reads
  private readonly readyWhenSchemas: string[] = [];
  private pendingLaunches = new Map<
    string,
    {
      env: NodeJS.ProcessEnv;
      pipeOutput: boolean;
      temporaryOutputPath: string;
      streamOutput: boolean;
      readyWhenInputs: ReadyWhenInputs;
      readyWhen?: NormalizedReadyWhen | null;
    }
  >();
  private readySignal: ReadySignalServer | undefined;
  private readinessProbes = new Set<Promise<void>>();
  private probeAborts = new Map<string, AbortController>();
  private readinessFailureReasons = new Map<string, string>();
  private disposed = false;
  private continuousTaskExitHandled = new Map<string, Promise<void>>();
  private signalHandlers: Array<[NodeJS.Signals, () => void]> = [];
  // Last resort: children the native side spawned die with this process
  private readonly killSpawnedOnExit = () => this.native.killSpawnedProcesses();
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
    const nativeHashing = nativeHashingOf(hasher);
    const graph = toOrchestratorTaskGraph(taskGraph);
    const statics = graph.tasks.map(({ id }) =>
      this.readTaskStatic(taskGraph.tasks[id], !!nativeHashing)
    );
    const readyProducers: Record<string, string[]> = {};
    for (const task of Object.values(taskGraph.tasks)) {
      const producerIds = getReadyProducerIds(task, fullTaskGraph);
      if (producerIds.length > 0) readyProducers[task.id] = producerIds;
    }
    const producerWaits: Record<string, NativeProducerWait> = {};
    const readyUrlProducers: string[] = [];
    for (const producerId of new Set(Object.values(readyProducers).flat())) {
      producerWaits[producerId] = this.readProducerWait(producerId);
      if (mayReportReadyUrl(fullTaskGraph.tasks[producerId], projectGraph)) {
        readyUrlProducers.push(producerId);
      }
    }
    // On an agent the waiter may run in another process, outside this graph
    this.waitedProducers = new Set(
      Object.values(fullTaskGraph.tasks).flatMap((task) =>
        getReadyProducerIds(task, fullTaskGraph)
      )
    );
    const initiatingTaskIds = expandInitiatingTasksThroughNoop(
      initiatingTasks,
      taskGraph,
      projectGraph
    );
    const forkedTaskExecutor = !!process.env.NX_FORKED_TASK_EXECUTOR;
    this.tui =
      this.tuiEnabled && !IS_WASM ? findTui(this.options.lifeCycle) : null;
    this.native = new RustTaskOrchestrator(
      graph,
      statics,
      {
        notifyTaskPids:
          !forkedTaskExecutor && getTaskIOService().hasTaskPidSubscribers(),
        collectTaskInputs: getTaskIOService().hasTaskInputSubscribers(),
        workspaceRoot,
        execPath: process.execPath,
        forkArgv: [
          process.execPath,
          ...process.execArgv,
          this.forkedProcessTaskRunner.cliPath,
        ],
        forkCwd: process.cwd(),
        parallel: typeof options.parallel === 'number' ? options.parallel : 0,
        bail: !!bail,
        doNotSkipCache:
          options.skipNxCache === false || options.skipNxCache === undefined,
        tuiEnabled: this.tuiEnabled,
        colorSupported: pc.isColorSupported,
        cacheFailures: process.env.NX_CACHE_FAILURES == 'true',
        batch: options.batch,
        initiatingTaskIds: [...initiatingTaskIds],
        initiatingProject: this.initiatingProject ?? undefined,
        ...this.readySignalSocket(),
        hashingDeferredTaskIds: [...(hashingDeferredTaskIds ?? [])],
        probedProducers: getReadyDependencies(fullTaskGraph, projectGraph),
        readyProducers,
        producerWaits,
        waitedProducers: [...this.waitedProducers],
        readyUrlProducers,
        readyWhenSchemas: this.readyWhenSchemas,
        invocationRootPid: IS_WASM ? undefined : getInvocationRootPid(),
        invocationAncestorPids: IS_WASM ? [] : getInvocationAncestorPids(),
      },
      IS_WASM ? null : getLocalDbConnection(),
      IS_WASM ? null : getDbConnection(),
      this.cache.nativeCache,
      nativeHashing?.hasher ?? null,
      nativeHashing?.planner ?? null,
      nativeHashing ? nativeTaskGraph(fullTaskGraph) : null,
      (call) => this.host(call),
      forkedTaskExecutor
        ? null
        : getProcessMetricsService().taskProcessRegistrar(),
      this.tui
    );
  }

  // What the schedule asks about a task, read once; a lookup that throws is
  // reported where the schedule asks, as `TasksSchedule` does
  private readTaskStatic(
    task: Task,
    hashesInRust: boolean
  ): NativeOrchestratorTaskStatic {
    const result: NativeOrchestratorTaskStatic = {
      hasBatchImplementation: false,
      preferBatch: false,
      hasReadyWhenConfig: getReadyWhenConfig(task, this.projectGraph) != null,
      hasOutputs: task.outputs.length > 0,
      overridesHash: hashTaskOverrides(task),
      hash: task.hash,
      streamOutput: this.streamsOutput(task),
      runCommandsOptions: runCommandsOptionsJson(this.projectGraph, task),
    };
    try {
      result.forkMessage = forkMessage(
        this.projectGraph,
        task,
        this.forkedProcessTaskRunner.verbose
      );
    } catch {
      // Left to `runTask`, which throws the same way
    }
    try {
      result.executorName =
        getExecutorNameForTask(task, this.projectGraph) ?? undefined;
    } catch (e) {
      result.executorNameError = errorMessage(e);
    }
    try {
      const { batchImplementationFactory, preferBatch, schema } =
        getExecutorForTask(task, this.projects);
      result.hasBatchImplementation = !!batchImplementationFactory;
      result.preferBatch = !!preferBatch;
      result.readyWhenInputs = this.readyWhenInputs(task, schema);
    } catch (e) {
      result.batchInfoError = errorMessage(e);
    }
    try {
      const [target, nonAtomizedTarget] = getOwnerTargetForTask(
        task,
        this.projectGraph
      );
      if (nonAtomizedTarget) {
        result.envOwnerTarget = [target, nonAtomizedTarget];
      }
    } catch {
      // Left to `processTask`, whose env reads it too
    }
    if (hashesInRust) {
      try {
        // TODO(v25): remove custom hasher support (NXC-5052).
        if (!getCustomHasher(task, this.projects)) {
          result.commandHash = hashTaskCommand(task);
        }
      } catch {
        // Left to `hashTasks`, which reports it
      }
    }
    return result;
  }

  // What `getReadyWhenInputs` reads, as JSON for Rust; undefined leaves the
  // task's readyWhen to JS
  private readyWhenInputs(task: Task, schema: object): string | undefined {
    const readyWhen = getReadyWhenConfig(task, this.projectGraph);
    const node = this.projectGraph.nodes[task.target.project];
    const target = node?.data.targets?.[task.target.target];
    if (readyWhen == null || !target) {
      return undefined;
    }
    const schemaJson = exactJson(schema);
    if (schemaJson === undefined) {
      return undefined;
    }
    let schemaIndex = this.readyWhenSchemas.indexOf(schemaJson);
    if (schemaIndex === -1) {
      schemaIndex = this.readyWhenSchemas.push(schemaJson) - 1;
    }
    return exactJson({
      overrides: task.overrides,
      configuration:
        task.target.configuration ?? target.defaultConfiguration ?? '',
      options: target.options,
      configurations: target.configurations,
      readyWhen,
      runCommands: target.executor === 'nx:run-commands',
      schema: schemaIndex,
      projectRoot: node.data.root,
      projectName: node.name,
      relativeCwd: relative(task.projectRoot ?? workspaceRoot, process.cwd()),
    });
  }

  // Only the process that runs a producer knows the env its probe reads
  private readProducerWait(producerId: string): NativeProducerWait {
    const producer = this.fullTaskGraph.tasks[producerId];
    try {
      const wait = getReadyWhenWait(
        producer,
        this.projectGraph,
        this.projects,
        workspaceRoot
      );
      return wait
        ? {
            kind: 'wait',
            timeoutMs: wait.timeout,
            timeoutMessage: readinessTimeoutError(producerId, wait).message,
          }
        : { kind: 'none' };
    } catch (e) {
      const rowWait = {
        timeout: DEFAULT_READY_TIMEOUT,
        description: 'invalid',
      };
      return {
        kind: 'invalid',
        message: errorMessage(e),
        invalidReadyWhen: e instanceof InvalidReadyWhenError,
        timeoutMs: rowWait.timeout,
        timeoutMessage: readinessTimeoutError(producerId, rowWait).message,
      };
    }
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
        if (this.disposed) return;
        this.stopRequested = true;
        void this.native.stop().catch(() => {});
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

  async startContinuousTask(task: Task, groupId: number): Promise<RunningTask> {
    // Before the start: its output and exit can come before the start resolves
    const nativeTask = new NativeRunningTask(
      (signal) => this.native.killContinuousTask(task.id, signal),
      () => this.native.watchContinuousOutput(task.id)
    );
    this.nativeRunningTasks.set(task.id, nativeTask);
    const { started, terminalOutput } = await this.native.startContinuousTask(
      task.id,
      groupId
    );
    // One JS started or follows in another process
    const runningTask = this.runningTasks.get(task.id);
    if (!started || runningTask) {
      this.nativeRunningTasks.delete(task.id);
    }
    if (!started) {
      return new NoopChildProcess({ code: 1, terminalOutput });
    }
    return runningTask ?? nativeTask;
  }

  // Registered at child creation, so it cannot miss an exit that already happened
  waitForContinuousTaskExit(taskId: string): Promise<void> {
    return (
      this.continuousTaskExitHandled.get(taskId) ??
      this.native.continuousTaskExitHandled(taskId)
    );
  }

  async dispose() {
    this.disposed = true;
    try {
      await this.forkedProcessTaskRunner.cleanup();
    } catch (e) {
      console.error('Failed to clean up child processes on dispose:', e);
    }
    for (const [signal, handler] of this.signalHandlers) {
      process.off(signal, handler);
    }
    this.signalHandlers = [];
    process.off('exit', this.killSpawnedOnExit);
    this.forkedProcessTaskRunner.removeProcessEventListeners();
    // A batch worker can outlive its results; only `run` and `stop` kill it
    this.native.killSpawnedProcesses();
    this.native.dispose();
  }

  private toTaskResult(r: NativeTaskResult): TaskResult {
    return {
      task: this.taskGraph.tasks[r.taskId],
      status: r.status as TaskStatus,
      code: r.code,
      terminalOutput: r.terminalOutput,
    };
  }

  private setupSignalHandlers() {
    if (this.signalHandlers.length > 0) return;
    // `on`, not `once`: the handler stays to absorb signals signal-exit re-raises
    const handleSignal = (signal: NodeJS.Signals) => {
      if (this.stopRequested) return;
      this.stopRequested = true;
      if (!this.tuiEnabled) {
        // Before the async cleanup, so new nx processes do not wait on them.
        // Rust may have claimed any of them
        for (const task of Object.values(this.taskGraph.tasks)) {
          if (task.continuous) this.releaseRow(task.id);
        }
      }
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
        // Only a run without the TUI returns after a signal
        if (!this.running || this.tuiEnabled) {
          process.exit(signalToCode(signal));
        }
      });
    };
    process.on('exit', this.killSpawnedOnExit);
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
      const handler = () => handleSignal(signal);
      this.signalHandlers.push([signal, handler]);
      process.on(signal, handler);
    }
  }

  // Rust takes the ready signals of the servers this run starts, except on
  // Windows, where they need a named pipe
  private readySignalSocket(): {
    readySignalSocket?: string;
    readySignalSocketError?: string;
  } {
    if (
      process.platform === 'win32' ||
      !Object.values(this.taskGraph.tasks).some((task) =>
        mayReportReadyUrl(task, this.projectGraph)
      )
    ) {
      return {};
    }
    try {
      return { readySignalSocket: readySignalSocketPath() };
    } catch (e) {
      return {
        readySignalSocketError: e instanceof Error ? e.message : String(e),
      };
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
      nativeTui: !!this.tui,
    };
  }

  private batchFoldRenders = new Map<string, number>();
  private batchRunCtx: BatchRunContext | undefined;
  /** Fixed for the run, and the bulk of every worker's first message */
  private forkJson: { projectGraph?: string; fullTaskGraph?: string } = {};

  /** The pruned full task graph forked executors get, as JSON */
  private fullTaskGraphJson() {
    return (this.forkJson.fullTaskGraph ??= JSON.stringify(
      pruneTaskGraph(this.fullTaskGraph)
    ));
  }

  private batchRunContext(): BatchRunContext {
    this.batchRunCtx ??= {
      options: this.options,
      projectGraph: this.projectGraph,
      taskGraph: this.taskGraph,
      fullTaskGraph: this.fullTaskGraph,
      forkedProcessTaskRunner: this.forkedProcessTaskRunner,
      tuiEnabled: this.tuiEnabled,
      resolvedOutputStyle: this.resolvedOutputStyle,
      batchFoldRenders: this.batchFoldRenders,
      isStopping: () => this.stopRequested,
    };
    return this.batchRunCtx;
  }

  private batchTaskGraph(batch: NativeBatch): TaskGraph {
    return {
      tasks: Object.fromEntries(batch.taskIds.map((id) => [id, this.task(id)])),
      dependencies: batch.dependencies,
      continuousDependencies: batch.continuousDependencies,
      roots: batch.roots,
    };
  }

  /** The `RunTasks` message `forkProcessForBatch` sends, as JSON */
  private runTasksMessage(executorName: string, batchTaskGraph: TaskGraph) {
    this.forkJson.projectGraph ??= JSON.stringify(this.projectGraph);
    return `{"type":${BatchMessageType.RunTasks},"executorName":${JSON.stringify(
      executorName
    )},"projectGraph":${this.forkJson.projectGraph},"batchTaskGraph":${JSON.stringify(
      pruneTaskGraph(batchTaskGraph)
    )},"fullTaskGraph":${this.fullTaskGraphJson()}}`;
  }
  private batchEnv = getEnvVariablesForBatchProcess(
    this.options.skipNxCache,
    this.options.captureStderr
  );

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
        this.waitedProducers.has(task.id)
      ) {
        throw e;
      }
      return { readyWhen: null, uncheckedReason: e.message };
    }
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
        getReadyWhen(
          task,
          this.projectGraph,
          this.projects,
          workspaceRoot,
          checkEnv,
          inputs
        );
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

  private async startContinuous({
    taskId,
    isLastTask,
    env,
    jsProbes,
  }: {
    taskId: string;
    isLastTask: boolean;
    env: Record<string, string>;
    jsProbes: boolean;
  }): Promise<{ plan: NativePlan | null }> {
    const task = this.task(taskId);
    const launch = this.pendingLaunches.get(taskId)!;
    Object.assign(launch.env, env);
    if (jsProbes && launch.readyWhen?.kind === 'signal') {
      this.readySignal ??= new ReadySignalServer();
      Object.assign(launch.env, await this.readySignal.env(taskId));
    }
    // A log check reads the output of a process JS started
    const plan =
      launch.readyWhen?.kind !== 'logMatches'
        ? this.plan(task, launch.streamOutput, launch.env)
        : undefined;
    if (plan) {
      if (jsProbes) {
        this.startReadinessProbe(taskId);
      }
      return { plan };
    }
    const runningTask = await launchTask(
      this.launchContext(),
      task,
      launch.streamOutput,
      launch.env,
      launch.temporaryOutputPath,
      launch.pipeOutput,
      () => isLastTask
    );
    this.runningTasks.set(taskId, runningTask);
    this.trackContinuousExit(task, runningTask, true);
    // With the launch, so output printed right away reaches the probe
    if (jsProbes) {
      this.startReadinessProbe(taskId);
    }
    return { plan: null };
  }

  // What `launchTask` and `trackContinuousExit` do when a continuous task
  // Rust ran exits
  private continuousTaskOutput({
    taskId,
    code,
    terminalOutput,
  }: {
    taskId: string;
    code: number;
    terminalOutput: string;
  }) {
    const task = this.task(taskId);
    this.printPlannedTaskOutput({ taskId, code, terminalOutput });
    if (task.hash) {
      writeFileSync(this.cache.temporaryOutputPath(task), terminalOutput);
      this.tasksWithPersistedOutput.add(taskId);
    }
    this.recordContinuousTerminalOutput(task);
    this.nativeRunningTasks.get(taskId)?.exited(code, terminalOutput);
    this.nativeRunningTasks.delete(taskId);
  }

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
      // Exit handler: a throw here would be an unhandled rejection
    }
  }

  // Hands the exit to the loop, then lets waitForContinuousTaskExit resolve
  private trackContinuousExit(
    task: Task,
    runningTask: RunningTask,
    owned: boolean
  ) {
    this.continuousTaskExitHandled.set(
      task.id,
      new Promise<void>((resolve) => {
        runningTask.onExit(async (code) => {
          if (owned) {
            // Synchronously, as TaskOrchestrator's exit handler effectively does
            this.releaseRow(task.id);
          }
          try {
            // After dispose there is no run left to report to, as in JS
            if (!this.disposed) {
              await this.native.continuousTaskExited(task.id, code);
            }
          } catch (e) {
            console.error(`Failed to handle the exit of ${task.id}:`, e);
          }
          if (owned) {
            // After the runner's own exit handler, which wrote the file
            this.recordContinuousTerminalOutput(task);
          }
          resolve();
        });
      })
    );
  }

  private startReadinessProbe(taskId: string) {
    const readyWhen = this.pendingLaunches.get(taskId)!.readyWhen!;
    const abort = new AbortController();
    this.probeAborts.set(taskId, abort);
    this.options.lifeCycle.setTaskReadiness?.(taskId, TaskReadiness.Pending);
    const probe = waitForReadiness(readyWhen, {
      taskId,
      runningTask: this.runningTasks.get(taskId)!,
      cwd: workspaceRoot,
      signal: abort.signal,
      readySignal: this.readySignal,
    })
      .then(
        ({ url }) =>
          abort.signal.aborted
            ? undefined
            : this.native.readinessVerdict(taskId, { ready: true, url }),
        (e) =>
          abort.signal.aborted
            ? undefined
            : this.native.readinessVerdict(taskId, {
                ready: false,
                message: e?.message ?? String(e),
                notReady: e instanceof NotReadyError,
              })
      )
      .catch((e) => {
        console.error(`Failed to report the readiness of ${taskId}:`, e);
      });
    this.readinessProbes.add(probe);
    probe.finally(() => this.readinessProbes.delete(probe));
  }

  // Rust claimed the row; a release only removes this process's claim
  private releaseRow(taskId: string) {
    this.runningTasksService?.removeRunningTask(taskId);
  }

  private task(taskId: string): Task {
    return this.taskGraph.tasks[taskId];
  }

  // What `launchTask` does when a run-commands task exits
  private setTaskStatuses(statuses: NativeStatusUpdate[]) {
    for (const { taskId, status, display } of statuses) {
      this.options.lifeCycle.setTaskStatus?.(
        taskId,
        display ? DISPLAY_STATUSES[display] : parseTaskStatus(status)
      );
    }
  }

  private streamsOutput(task: Task) {
    return taskStreamsOutput(
      {
        initiatingProject: this.initiatingProject,
        specifiedOutputStyle: this.specifiedOutputStyle,
        resolvedOutputStyle: this.resolvedOutputStyle,
      },
      task,
      !!task.continuous
    );
  }

  private printPlannedTaskOutput({
    taskId,
    code,
    terminalOutput,
  }: Pick<NativeTaskResult, 'taskId' | 'code' | 'terminalOutput'>) {
    // A plan streams exactly when its task does, whichever side planned it
    const task = this.task(taskId);
    if (!this.streamsOutput(task)) {
      this.options.lifeCycle.printTaskTerminalOutput?.(
        task,
        code === 0 ? 'success' : 'failure',
        terminalOutput ?? ''
      );
    }
  }

  private async outputsMatch(taskIds: string[]) {
    if (!this.daemon?.enabled()) return null;
    return this.daemon.outputsHashesMatchBatch(
      taskIds.map((id) => {
        const task = this.task(id);
        return { outputs: task.outputs, hash: task.hash! };
      })
    );
  }

  private printCacheHits(results: NativeTaskResult[]) {
    for (const r of results) {
      this.options.lifeCycle.printTaskTerminalOutput?.(
        this.task(r.taskId),
        r.status as TaskStatus,
        r.terminalOutput ?? ''
      );
    }
  }

  // Leaves each run task's output at its terminal output path, once
  private persistTerminalOutputs(
    results: NativeTaskResult[],
    writtenByCache: Set<string>
  ) {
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
        writtenByCache.has(taskId)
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
  }

  private async recordOutputs(
    record: { taskId: string; files?: OutputFile[] }[]
  ) {
    if (record.length === 0 || !this.daemon?.enabled()) return;
    await this.daemon.recordOutputsHashBatch(
      record.map(({ taskId, files }): TaskOutputs => {
        const task = this.task(taskId);
        return { outputs: task.outputs, hash: getTaskHash(task), files };
      })
    );
  }

  private async processTask(taskId: string): Promise<string | null> {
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
  }

  private launchSettings(task: Task) {
    return getTaskLaunchSettings(
      {
        ...this.launchContext(),
        specifiedOutputStyle: this.specifiedOutputStyle,
        resolvedOutputStyle: this.resolvedOutputStyle,
        temporaryOutputPath: (t) => this.cache.temporaryOutputPath(t),
      },
      task,
      this.taskSpecificEnvs.get(task.id) ?? {},
      !!task.continuous
    );
  }

  /** What Rust can run itself: run-commands, or a fork over pipes or on a pty */
  private plan(
    task: Task,
    streamOutput: boolean,
    env: NodeJS.ProcessEnv
  ): NativePlan | undefined {
    const context = this.launchContext();
    return (
      planNativeRunCommands(context, task, streamOutput, env) ??
      planNativeFork(context, task, streamOutput, env, () =>
        this.fullTaskGraphJson()
      )
    );
  }

  /** Starts a task's process, or returns the plan for Rust to run */
  private async launch(
    taskId: string,
    extraEnv: Record<string, string>,
    isLastTask: boolean
  ): Promise<NativePlan | null> {
    const task = this.task(taskId);
    const { pipeOutput, temporaryOutputPath, streamOutput, env } =
      await this.launchSettings(task);
    Object.assign(env, extraEnv);
    const plan = this.plan(task, streamOutput, env);
    if (plan) {
      return plan;
    }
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
    const results = runningTask.getResults();
    // Awaited by taskOutcome
    results.catch(() => {});
    this.taskResults.set(taskId, results);
    return null;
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
      .then(() =>
        PERF_LOGGING ? timed(kind, handler, payload) : handler(payload)
      )
      .then(
        (result) => result ?? null,
        // napi reads a rejection as `String(e)`, and JS prints a schema error's
        // message alone; napi rejects anything but an object
        (e) => {
          throw e instanceof SchemaError
            ? Object.assign(new Error(e.message), { name: '' })
            : e;
        }
      );
  }

  private readonly handlers = {
    init: async () => {
      // Rust reads the estimated timings from task history itself
      const projectDependencies = readProjectDependencies(
        this.projectGraph,
        this.taskGraph
      );
      await Promise.all([
        this.forkedProcessTaskRunner.init(),
        this.cache.init(),
      ]);
      return {
        projectDependencies,
        remoteCache: this.cache.remoteCacheKind(),
        daemon: !!this.daemon?.enabled(),
      };
    },

    processTasks: async ({ taskIds }: { taskIds: string[] }) => {
      const settled = await Promise.allSettled(
        taskIds.map((id) => this.processTask(id))
      );
      return Object.fromEntries(
        settled.map((r, i) => [
          taskIds[i],
          r.status === 'fulfilled'
            ? { hash: r.value }
            : { error: (r.reason as Error)?.message ?? String(r.reason) },
        ])
      );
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
      const toHash = tasks.filter((t) => !t.hash);
      if (toHash.length > 0) {
        // Each task's own env, so the cache key matches the single-task path
        const perTaskEnvs: Record<string, NodeJS.ProcessEnv> = {};
        for (const task of toHash) {
          perTaskEnvs[task.id] = getTaskSpecificEnv(task, this.projectGraph);
        }
        await hashTasks(
          this.hasher,
          this.projectGraph,
          this.fullTaskGraph,
          perTaskEnvs,
          this.taskDetails,
          toHash
        );
      }
      return Object.fromEntries(
        tasks.filter((t) => t.hash).map((t) => [t.id, t.hash])
      );
    },

    setTaskHashes: async ({
      hashes,
    }: {
      hashes: {
        taskId: string;
        value: string;
        command: string;
        details: Record<string, string>;
        inputs: HashInputs | null;
      }[];
    }) => {
      const io = getTaskIOService();
      for (const { taskId, value, command, details, inputs } of hashes) {
        const task = this.task(taskId);
        task.hash = value;
        task.hashDetails = {
          command,
          nodes: details,
          implicitDeps: {},
          runtime: {},
        };
        if (inputs) {
          io.notifyTaskInputs(taskId, inputs);
        }
      }
      this.taskDetails?.recordTaskDetails(
        hashes.map(({ taskId, value }) => {
          const { project, target, configuration } = this.task(taskId).target;
          return { hash: value, project, target, configuration };
        })
      );
    },

    remoteCacheGetBatch: async ({ taskIds }: { taskIds: string[] }) => {
      const tasks = taskIds.map((id) => this.task(id));
      const results = await this.cache.getRemoteBatch(tasks);
      return tasks.flatMap((task) => {
        const hit = results.get(getTaskHash(task));
        return hit
          ? [
              {
                taskId: task.id,
                code: hit.code,
                terminalOutput: hit.terminalOutput,
              },
            ]
          : [];
      });
    },

    startCacheHits: async ({
      taskIds,
      start,
      check,
    }: {
      taskIds: string[];
      start: { groupId: number; schedule: string[] } | null;
      check: string[];
    }) => {
      if (start) {
        await this.handlers.scheduleTasks({ taskIds: start.schedule });
        await this.handlers.startTasks({ taskIds, groupId: start.groupId });
      }
      return check.length > 0 ? this.outputsMatch(check) : null;
    },

    printPlannedOutput: async ({ result }: { result: NativeTaskResult }) => {
      this.printPlannedTaskOutput(result);
    },

    printCacheHits: async ({ results }: { results: NativeTaskResult[] }) => {
      this.printCacheHits(results);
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
      statuses,
      groupId,
    }: {
      results: NativeTaskResult[];
      statuses: NativeStatusUpdate[];
      groupId: number;
    }) => {
      await this.options.lifeCycle.endTasks?.(
        results.map((r) => this.toTaskResult(r)),
        { groupId }
      );
      this.setTaskStatuses(statuses);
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

    setTaskStatuses: async ({
      statuses,
    }: {
      statuses: NativeStatusUpdate[];
    }) => {
      this.setTaskStatuses(statuses);
    },

    scheduleTasks: async ({ taskIds }: { taskIds: string[] }) => {
      await Promise.all(
        taskIds.map((id) =>
          this.options.lifeCycle.scheduleTask?.(this.task(id))
        )
      );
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

    postRunSteps: async ({
      results,
      exited,
      replayed,
      endedAt,
      cached,
      record,
      end,
      statuses,
      groupId,
    }: {
      results: NativeTaskResult[];
      exited: string | null;
      replayed: boolean;
      endedAt: number;
      cached: (Pick<CachedOutputs, 'expandedOutputs' | 'outputsBelowALink'> & {
        taskId: string;
        code: number;
        upload: boolean;
      })[];
      record: { taskId: string; files?: OutputFile[] }[];
      end: NativeTaskResult[];
      statuses: NativeStatusUpdate[];
      groupId: number;
    }) => {
      if (replayed) {
        this.printCacheHits(results);
      }
      if (exited !== null) {
        this.printPlannedTaskOutput(results.find((r) => r.taskId === exited)!);
      }
      for (const { taskId } of results) {
        // Batches report their own timing
        this.task(taskId).endTime ??= endedAt;
      }
      this.persistTerminalOutputs(
        results,
        new Set(cached.map(({ taskId }) => taskId))
      );
      if (cached.length > 0) {
        const outputs = new Map(
          results.map((r) => [r.taskId, r.terminalOutput])
        );
        await Promise.all(
          cached.map(({ taskId, code, upload, ...written }) =>
            this.cache.finishPut(
              this.task(taskId),
              outputs.get(taskId)!,
              code,
              written,
              upload
            )
          )
        );
      }
      await this.recordOutputs(record);
      if (end.length > 0) {
        // Rust sends each output once, in `results`
        const outputs = new Map(
          results.map((r) => [r.taskId, r.terminalOutput])
        );
        await this.handlers.endTasks({
          results: end.map((r) => ({
            ...r,
            terminalOutput: outputs.get(r.taskId),
          })),
          statuses,
          groupId,
        });
      } else {
        this.setTaskStatuses(statuses);
      }
    },

    finishRun: async () => {
      this.cache.removeOldCacheRecords();
      sweepBatchOutputs();
    },

    runTask: async ({
      taskId,
      groupId,
      extraEnv,
      isLastTask,
      invocationLoop,
    }: {
      taskId: string;
      groupId: number;
      extraEnv: Record<string, string>;
      isLastTask: boolean;
      invocationLoop: string[] | null;
    }) => {
      await this.handlers.startTasks({ taskIds: [taskId], groupId });
      if (invocationLoop) {
        await this.handlers.reportInvocationLoop({
          chain: invocationLoop,
          taskId,
        });
      }
      try {
        return { plan: await this.launch(taskId, extraEnv, isLastTask) };
      } catch (e) {
        return { error: (e as Error)?.message ?? String(e) };
      }
    },

    forkTaskGraph: async () => this.fullTaskGraphJson(),

    writeTaskOutput: async ({
      chunk,
      stderr,
    }: {
      chunk: string;
      stderr: boolean;
    }) => {
      output.writeTaskOutputChunk(
        chunk,
        stderr ? process.stderr : process.stdout
      );
    },

    noteExternalWrite: async ({ chunk }: { chunk: string }) => {
      output.noteExternalWrite(chunk);
    },

    taskProcessStarted: async ({
      taskId,
      pid,
    }: {
      taskId: string;
      pid: number;
    }) => {
      notifyTaskProcessStart(this.task(taskId), pid);
    },

    taskOutcome: async ({ taskId }: { taskId: string }) => {
      try {
        // Rejects if run-commands cannot start or a forked child died before
        // writing its log, so postRunSteps writes the log instead
        return await this.taskResults.get(taskId)!;
      } catch (e) {
        this.tasksWithPersistedOutput.delete(taskId);
        return {
          code: 1,
          terminalOutput: (e as Error)?.message ?? String(e),
        };
      } finally {
        this.runningTasks.delete(taskId);
        this.taskResults.delete(taskId);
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

    startBatch: async ({ batch }: { batch: NativeBatch }) => {
      // A stop can land after Rust's own check; a worker forked after cleanup
      // would never be killed
      if (this.stopRequested) {
        return {
          results: batch.taskIds.map((taskId) => {
            this.task(taskId).endTime = Date.now();
            return { taskId, status: 'stopped', code: 1, terminalOutput: '' };
          }),
        };
      }
      const taskGraph = this.batchTaskGraph(batch);
      // Node's IPC channel on Windows is a named pipe only libuv opens
      if (
        process.platform === 'win32' ||
        process.env.NX_NATIVE_COMMAND_RUNNER === 'false'
      ) {
        const results = await runBatch(
          this.batchRunContext(),
          { id: batch.id, executorName: batch.executorName, taskGraph },
          this.batchEnv,
          0
        );
        this.forkedProcessTaskRunner.cleanUpBatchProcesses();
        return { results: toNativeResults(results) };
      }
      logBatchStart(batch.executorName, taskGraph);
      const capture =
        shouldGroupBatchOutput() || !printsBatchOutput(this.batchRunContext());
      return {
        fork: {
          argv: [process.execPath, ...process.execArgv, workerPath],
          cwd: process.cwd(),
          env: { ...this.batchEnv, NX_FORKED_TASK_EXECUTOR: 'true' },
          message: this.runTasksMessage(batch.executorName, taskGraph),
          capturePath: capture ? mintBatchCapturePath(batch.id) : null,
        },
      };
    },

    // A worker's messages come as the JSON it sent: Rust's parse would
    // reject a lone surrogate and reorder keys
    batchTaskResult: async ({ message }: { message: string }) => {
      const { task, result } = JSON.parse(message) as {
        task: string;
        result: BatchTaskResult;
      };
      applyBatchTaskResult(this.batchRunContext(), task, result);
    },

    finishBatch: async ({
      batch,
      end,
    }: {
      batch: NativeBatch;
      end: {
        message: string | null;
        error: string | null;
        capturedOutputPath: string | null;
      };
    }) => {
      const ctx = this.batchRunContext();
      const forBatch = {
        id: batch.id,
        executorName: batch.executorName,
        taskGraph: this.batchTaskGraph(batch),
      };
      const capturedOutputPath = end.capturedOutputPath ?? undefined;
      let taskResults: TaskResult[];
      let workerLogAnnounced: boolean;
      if (end.message) {
        const { results } = JSON.parse(end.message) as {
          results: BatchResults;
        };
        taskResults = batchTaskResults(ctx, results);
        workerLogAnnounced = renderBatchResults(
          ctx,
          forBatch,
          taskResults,
          capturedOutputPath
        );
      } else {
        ({ taskResults, workerLogAnnounced } = renderCrashedBatch(
          ctx,
          forBatch,
          { message: end.error ?? '' },
          capturedOutputPath
        ));
      }
      if (capturedOutputPath && !workerLogAnnounced) {
        discardBatchCapture(capturedOutputPath);
      }
      return toNativeResults(taskResults);
    },

    batchCaptureFailed: async ({
      executorName,
      reason,
    }: {
      executorName: string;
      reason: string;
    }) => {
      warnBatchCaptureFailed(executorName, reason);
    },

    sendToParent: async ({ message }: { message: string }) => {
      process.send?.(JSON.parse(message));
    },

    exitProcess: async ({ code }: { code: number }) => {
      process.exit(code);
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

    cleanupProcesses: async ({
      exceptTaskIds,
    }: {
      exceptTaskIds: string[];
    }) => {
      const except = new Set(exceptTaskIds);
      await Promise.all([
        this.forkedProcessTaskRunner.cleanup(),
        ...Array.from(this.runningRunCommandsTasks)
          .filter(([taskId]) => !except.has(taskId))
          .map(async ([taskId, t]) => {
            try {
              await t.kill();
            } catch (e) {
              console.error(`Unable to terminate ${taskId}\nError:`, e);
            }
          }),
      ]);
    },

    setTaskReadiness: async ({
      taskId,
      status,
    }: {
      taskId: string;
      status: TaskReadiness;
    }) => {
      this.options.lifeCycle.setTaskReadiness?.(taskId, status);
    },

    prepareContinuousTask: async ({ taskId }: { taskId: string }) => {
      const task = this.task(taskId);
      const settings = await getTaskLaunchSettings(
        {
          ...this.launchContext(),
          specifiedOutputStyle: this.specifiedOutputStyle,
          resolvedOutputStyle: this.resolvedOutputStyle,
          temporaryOutputPath: (t) => this.cache.temporaryOutputPath(t),
        },
        task,
        this.taskSpecificEnvs.get(taskId) ?? {},
        true
      );
      const readyWhenInputs = getReadyWhenInputs(
        task,
        this.projectGraph,
        this.projects,
        workspaceRoot
      );
      this.checkReadyWhenBeforeWait(task, settings.env, readyWhenInputs);
      this.pendingLaunches.set(taskId, { ...settings, readyWhenInputs });
    },

    resolveContinuousLaunch: async ({
      taskId,
      readyUrlEnv,
    }: {
      taskId: string;
      readyUrlEnv: Record<string, string>;
    }) => {
      const task = this.task(taskId);
      const launch = this.pendingLaunches.get(taskId)!;
      Object.assign(launch.env, readyUrlEnv);
      const { readyWhen, uncheckedReason, readyOnStart } =
        this.getReadinessCheck(task, () =>
          getReadyWhen(
            task,
            this.projectGraph,
            this.projects,
            workspaceRoot,
            launch.env,
            launch.readyWhenInputs
          )
        );
      launch.readyWhen = readyWhen;
      return {
        probe: !!readyWhen,
        uncheckedReason: uncheckedReason ?? null,
        readyOnStart: !!readyOnStart,
        readyWhen: readyWhen ?? null,
      };
    },

    startContinuous: (args: {
      taskId: string;
      isLastTask: boolean;
      env: Record<string, string>;
      jsProbes: boolean;
    }) => this.startContinuous(args),

    continuousOutput: async ({
      taskId,
      output,
      isCommandHeader,
    }: {
      taskId: string;
      output: string;
      isCommandHeader: boolean;
    }) => {
      this.nativeRunningTasks.get(taskId)?.output(output, isCommandHeader);
    },

    continuousTaskOutput: async (args: {
      taskId: string;
      code: number;
      terminalOutput: string;
    }) => this.continuousTaskOutput(args),

    startSharedTask: async ({ taskId }: { taskId: string }) => {
      const runningTask = new SharedRunningTask(
        this.runningTasksService!,
        taskId
      );
      this.runningTasks.set(taskId, runningTask);
      this.trackContinuousExit(this.task(taskId), runningTask, false);
    },

    sharedReadinessCheck: async ({ taskId }: { taskId: string }) => {
      const task = this.task(taskId);
      const { readyWhen, uncheckedReason } = this.getReadinessCheck(task, () =>
        getReadyWhenWait(task, this.projectGraph, this.projects, workspaceRoot)
      );
      return {
        waitTimeoutMs: readyWhen?.timeout ?? null,
        waitTimeoutMessage: readyWhen
          ? readinessTimeoutError(taskId, readyWhen).message
          : null,
        uncheckedReason: uncheckedReason ?? null,
      };
    },

    // Called once the task's process has started: the TUI replaces the task's
    // terminal when it starts, dropping output appended before
    warnUncheckedReadiness: async ({
      taskId,
      reason,
    }: {
      taskId: string;
      reason: string;
    }) => {
      const message = `${reason} Nothing in this run waits for it to be ready, so it runs without a readiness check.`;
      if (this.tuiEnabled) {
        this.options.lifeCycle.appendTaskOutput?.(
          taskId,
          `\r\n${message}\r\n`,
          false
        );
      } else {
        console.warn(message);
      }
    },

    abortReadinessProbe: async ({ taskId }: { taskId: string }) => {
      this.probeAborts.get(taskId)?.abort();
    },

    stopReadinessProbes: async () => {
      for (const abort of this.probeAborts.values()) {
        abort.abort();
      }
      const stopped = Promise.allSettled(this.readinessProbes);
      this.readySignal?.close();
      await stopped;
    },

    reportReadinessFailure: async ({
      taskId,
      message,
    }: {
      taskId: string;
      message: string;
    }) => {
      if (this.tuiEnabled) {
        this.options.lifeCycle.appendTaskOutput?.(
          taskId,
          `\r\n${message}\r\n`,
          false
        );
      } else {
        console.error(message);
      }
      this.readinessFailureReasons.set(taskId, message);
    },

    setEndTime: async ({ taskId }: { taskId: string }) => {
      this.task(taskId).endTime = Date.now();
    },

    warn: async ({
      title,
      bodyLines,
    }: {
      title: string;
      bodyLines: string[];
    }) => {
      output.warn({ title, bodyLines });
    },

    log: async ({
      message,
      error,
      warning,
    }: {
      message: string;
      error: boolean;
      warning?: boolean;
    }) => {
      if (warning) {
        logger.warn(message);
      } else if (error) {
        console.error(message);
      } else {
        console.log(message);
      }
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
