import { join, parse, relative, resolve } from 'path';
import * as pc from 'picocolors';
import { defaultMaxListeners } from 'events';
import { performance } from 'perf_hooks';
import type { OutputStyle } from '../command-line/yargs-utils/shared-options';
import type { NxJsonConfiguration } from '../config/nx-json';
import type { ProjectGraph } from '../config/project-graph';
import type { Task, TaskGraph } from '../config/task-graph';
import type { DaemonClient } from '../daemon/client/client';
import { getTaskDetails, hashTasks } from '../hasher/hash-task';
import { nativeTaskGraph } from '../hasher/native-task-hasher-impl';
import { transformProjectGraphForOrchestrator } from '../native/transform-objects';
import {
  hashTaskCommand,
  nativeHashingOf,
  type TaskHasher,
} from '../hasher/task-hasher';
import {
  type CommandEnd,
  type HostCall,
  AppLifeCycle,
  HttpRemoteCache,
  IS_WASM,
  nativeExperimentEnabled,
  TaskOrchestrator as RustTaskOrchestrator,
  type TaskStatic,
  type OrchestratorTaskResult,
  type OutputFile,
  type ProducerWait,
  type ScheduledBatch,
  type TaskOutputs,
  flushTerminal,
  silenceTerminal,
  hasTaskPidSubscribers,
  hasTaskInputSubscribers,
} from '../native';
import { readProjectsConfigurationFromProjectGraph } from '../project-graph/project-graph';
import type { NxArgs } from '../utils/command-line-utils';
import { getDbConnection, getLocalDbConnection } from '../utils/db-connection';
import { signalToCode } from '../utils/exit-codes';
import { SchemaError } from '../utils/params';
import {
  isStaticOutputStyle,
  printsFullTaskOutput,
  printsTaskOutput,
  shouldGroupBatchOutput,
} from '../utils/output';
import { readPerfLoggingMode } from '../utils/perf-logging-mode';
import { workspaceRoot } from '../utils/workspace-root';
import {
  DbCache,
  getCache,
  isFatalRemoteCacheError,
  resolveMaxCacheSize,
} from './cache';
import { cacheDir } from '../utils/cache-directory';
import { shareTerminal, unshareTerminal } from './native-terminal';
import type {
  DefaultTasksRunnerOptions,
  RemoteCacheV2,
} from './default-tasks-runner';
import {
  ForkedProcessTaskRunner,
  workerPath,
} from './forked-process-task-runner';
import { isTuiEnabled } from './is-tui-enabled';
import {
  CompositeLifeCycle,
  type LifeCycle,
  type TaskResult,
} from './life-cycle';
import { readySignalSocketPath } from './readiness/ready-signal-server';
import {
  DEFAULT_READY_TIMEOUT,
  getReadyDependencies,
  getReadyProducerIds,
  getReadyWhenConfig,
  getReadyWhenWait,
  InvalidReadyWhenError,
  mayReportReadyUrl,
  readinessTimeoutError,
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
  exactJson,
  forkMessage,
  runCommandsOptionsJson,
} from './native-task-json';
import {
  getProcessRunningTasksService,
  pipeOutputCapture,
} from './task-orchestrator';
import type { TaskStatus } from './tasks-runner';
import type { Batch } from './tasks-schedule';
import { pruneTask, pruneTaskGraph } from './prune-task-graph';
import { customDimensions } from '../analytics';
import { performanceEnv } from './life-cycles/performance-analysis';
import {
  getPerformanceReport,
  setActivePerformanceSource,
} from './life-cycles/performance-life-cycle';
import {
  printFlakyTasksMessage,
  setNativeFlakyTasks,
} from './life-cycles/task-history-life-cycle';
import { RustTuiSummaryLifeCycle } from './life-cycles/rust-tui-summary-life-cycle';
import {
  expandInitiatingTasksThroughNoop,
  getExecutorForTask,
  getTaskHash,
  hashTaskOverrides,
  shouldStreamOutput,
  // TODO(v25): remove custom hasher support (NXC-5052).
  getCustomHasher,
} from './utils';

/** `NX_NATIVE_EXPERIMENT=true` picks this orchestrator; WASM has no native half */
export function nativeOrchestratorEnabled(): boolean {
  return nativeExperimentEnabled() && !IS_WASM;
}

function findLifeCycle<T>(
  lifeCycle: LifeCycle,
  type: abstract new (...args: any[]) => T
): T | null {
  const isType = (l: LifeCycle) => l instanceof type;
  const found =
    lifeCycle instanceof CompositeLifeCycle
      ? lifeCycle.find(isType)
      : isType(lifeCycle)
        ? lifeCycle
        : undefined;
  return (found as unknown as T | undefined) ?? null;
}

/** `taskGraph` without the run results the orchestrator does not read */
function toOrchestratorTaskGraph(taskGraph: TaskGraph): TaskGraph {
  const tasks: Record<string, Task> = {};
  for (const id in taskGraph.tasks) {
    const task = taskGraph.tasks[id];
    // Hashed before the run, as `hashTasksThatDoNotDependOnOutputsOfOtherTasks` does.
    // Rust reads overrides from each fork message, so they are not converted twice
    tasks[id] = { ...pruneTask(task), hash: task.hash, overrides: {} };
  }
  return { ...taskGraph, tasks };
}

function toBatch(batch: ScheduledBatch, tasks: Record<string, Task>): Batch {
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

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function remoteCacheFailure(e: unknown): { error: string } {
  if (isFatalRemoteCacheError(e)) throw e;
  return { error: errorMessage(e) };
}

// This orchestrator never runs on WASM, the only place the cache isn't DbCache
function dbCache(options: DefaultTasksRunnerOptions): DbCache {
  const cache = getCache(options, true);
  if (!(cache instanceof DbCache)) {
    throw new Error('The native task orchestrator needs the database cache.');
  }
  return cache;
}

const PERF_LOGGING = readPerfLoggingMode().enabled;

/** Rust's times for batch tasks and tasks Rust stopped; `startTime` only once a batch reported it */
type ReportedTimes = {
  taskId: string;
  startTime?: number | null;
  endTime: number;
}[];

// Rust cannot hand a forked Node its IPC channel on Windows, so a relay forks
// it there
export function forkedNodeArgv(script: string): string[] {
  const relay =
    process.platform === 'win32'
      ? [join(__dirname, 'native-fork-relay.js')]
      : [];
  return [process.execPath, ...relay, ...process.execArgv, script];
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
  private remoteCache: RemoteCacheV2 | null = null;
  private readonly taskDetails = getTaskDetails();
  private readonly forkedProcessTaskRunner = new ForkedProcessTaskRunner(
    this.options,
    this.tuiEnabled
  );
  private readonly native: RustTaskOrchestrator;

  // Servers Rust runs for callers of `startContinuousTask`, until they exit
  private nativeRunningTasks = new Map<string, NativeRunningTask>();
  private readonly runningTasksService = getProcessRunningTasksService();
  private readonly waitedProducers: Set<string>;
  // Deduplicated, for the readyWhen inputs Rust reads
  private readonly readyWhenSchemas: string[] = [];
  private disposed = false;
  private signalHandlers: Array<[NodeJS.Signals, () => void]> = [];
  private ownsTerminal = false;
  // Last resort: children the native side spawned die with this process
  private readonly killSpawnedOnExit = () => this.native.killSpawnedProcesses();
  private stopRequested = false;
  private running = false;
  /** Whether `run()` reached the runner's `startCommand` */
  commandStarted = false;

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
    const statics = Object.keys(graph.tasks).map((id) =>
      this.readTaskStatic(taskGraph.tasks[id], !!nativeHashing)
    );
    const readyProducers: Record<string, string[]> = {};
    for (const task of Object.values(taskGraph.tasks)) {
      const producerIds = getReadyProducerIds(task, fullTaskGraph);
      if (producerIds.length > 0) readyProducers[task.id] = producerIds;
    }
    const producerWaits: Record<string, ProducerWait> = {};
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
      this.tuiEnabled && !IS_WASM
        ? findLifeCycle(this.options.lifeCycle, AppLifeCycle)
        : null;
    this.native = new RustTaskOrchestrator(
      graph,
      transformProjectGraphForOrchestrator(projectGraph),
      statics,
      {
        notifyTaskPids: !forkedTaskExecutor && hasTaskPidSubscribers(),
        collectTaskInputs: hasTaskInputSubscribers(),
        workspaceRoot,
        cacheDirectory: cacheDir,
        maxCacheSize: resolveMaxCacheSize(this.nxJson),
        lifeCycles: {
          runInformationPath: join(cacheDir, 'run.json'),
          command: `${parse(process.argv[1]).name} ${process.argv.slice(2).join(' ')}`,
          verbose: process.env.NX_VERBOSE_LOGGING === 'true',
          timings: readPerfLoggingMode().enabled,
          profileFile: process.env.NX_PROFILE
            ? resolve(process.cwd(), process.env.NX_PROFILE)
            : undefined,
        },
        execPath: process.execPath,
        forkArgv: forkedNodeArgv(this.forkedProcessTaskRunner.cliPath),
        forkCwd: process.cwd(),
        batchWorker: statics.some((s) => s.batchTaskJson !== undefined)
          ? this.batchWorker()
          : undefined,
        parallel: options.parallel,
        maxParallel: (options as any).maxParallel,
        bail: !!bail,
        doNotSkipCache:
          options.skipNxCache === false || options.skipNxCache === undefined,
        captureStderr: !!options.captureStderr,
        tuiEnabled: this.tuiEnabled,
        printsTaskOutput: printsTaskOutput(this.resolvedOutputStyle),
        printsFullTaskOutput: printsFullTaskOutput({
          verbose: options.verbose,
          outputStyle: this.resolvedOutputStyle,
        }),
        groupBatchOutput: shouldGroupBatchOutput(),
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
      nativeHashing?.hasher ?? null,
      nativeHashing?.planner ?? null,
      nativeHashing ? nativeTaskGraph(fullTaskGraph) : null,
      (call) => this.host(call),
      !forkedTaskExecutor,
      this.tui,
      findLifeCycle(this.options.lifeCycle, RustTuiSummaryLifeCycle)?.native ??
        null
    );
    // Not `this`: the source outlives the run until the next one replaces it
    const native = this.native;
    setActivePerformanceSource({
      getSummary: () =>
        native.performanceSummary(
          performanceEnv({ skipNxCache: options.skipNxCache, nxJson })
        ),
    });
  }

  // What the schedule asks about a task, read once; a lookup that throws is
  // reported where the schedule asks, as `TasksSchedule` does
  private readTaskStatic(task: Task, hashesInRust: boolean): TaskStatic {
    const result: TaskStatic = {
      hasBatchImplementation: false,
      preferBatch: false,
      hasReadyWhenConfig: getReadyWhenConfig(task, this.projectGraph) != null,
      overridesHash: hashTaskOverrides(task),
      streamOutput: this.streamsOutput(task),
      runCommandsOptions: runCommandsOptionsJson(this.projectGraph, task),
      directOutput: !pipeOutputCapture(
        task,
        this.projectGraph,
        this.projects,
        this.tuiEnabled
      ),
    };
    try {
      result.forkMessage = forkMessage(
        this.projectGraph,
        task,
        this.forkedProcessTaskRunner.verbose
      );
    } catch {
      // Rust fails the task, as it cannot fork it
    }
    try {
      const { batchImplementationFactory, preferBatch, schema } =
        getExecutorForTask(task, this.projects);
      result.hasBatchImplementation = !!batchImplementationFactory;
      result.preferBatch = !!preferBatch;
      if (result.hasBatchImplementation && this.mayBatch(!!preferBatch)) {
        result.batchTaskJson = JSON.stringify(
          pruneTaskGraph(this.taskGraph).tasks[task.id]
        );
      }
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
      // Only a project missing from the graph throws; the env then reads the task's own target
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

  // What `getReadyWhenInputs` reads, as JSON for Rust; undefined fails a task
  // with a readyWhen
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
  private readProducerWait(producerId: string): ProducerWait {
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
    await this.ownTerminal();
    await this.native.init();
  }

  // Rust writes the terminal itself, so JS's writes join its queue while it
  // runs. The TUI swallows them instead.
  private async ownTerminal() {
    if (this.tuiEnabled || this.ownsTerminal || this.disposed) return;
    this.ownsTerminal = true;
    await shareTerminal();
  }

  private releaseTerminal() {
    if (!this.ownsTerminal) return;
    this.ownsTerminal = false;
    unshareTerminal();
  }

  async run(): Promise<Record<string, TaskStatus>> {
    this.setupSignalHandlers();
    await this.ownTerminal();
    if (this.tuiEnabled) {
      this.options.lifeCycle.registerForcedShutdownCallback?.(() => {
        if (this.disposed) return;
        this.stopRequested = true;
        void this.native.stop().catch(() => {});
      });
    }

    this.running = true;
    try {
      const { statuses, execution, commandEnd } = await this.native.run();
      if (execution) {
        const now = performance.now();
        performance.measure('task-execution', {
          start: now - execution.sinceStart,
          end: now - execution.sinceEnd,
        });
      }
      if (commandEnd) this.finishCommandEnd(commandEnd);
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
      (watch) => this.native.watchContinuousOutput(task.id, watch)
    );
    this.nativeRunningTasks.set(task.id, nativeTask);
    const start = await this.native
      .startContinuousTask(task.id, groupId)
      .catch((e) => {
        this.nativeRunningTasks.delete(task.id);
        throw e;
      });
    if (!start.started || start.shared) {
      this.nativeRunningTasks.delete(task.id);
    }
    if (!start.started) {
      return new NoopChildProcess({
        code: 1,
        terminalOutput: start.terminalOutput,
      });
    }
    if (start.shared) {
      return new SharedRunningTask(this.runningTasksService!, task.id, {
        // Disposed: its own polling still hears the other process end
        stopped: this.native
          .continuousTaskExitHandled(task.id)
          .catch(() => new Promise<void>(() => {})),
        detach: () =>
          void this.native.killContinuousTask(task.id).catch(() => {}),
      });
    }
    // Commands a readyWhen match leaves running print past the exit
    void this.native
      .continuousTaskExitHandled(task.id)
      .catch(() => {})
      .then(() => {
        nativeTask.close();
        if (this.nativeRunningTasks.get(task.id) === nativeTask) {
          this.nativeRunningTasks.delete(task.id);
        }
      });
    nativeTask.returned();
    return nativeTask;
  }

  waitForContinuousTaskExit(taskId: string): Promise<void> {
    // Disposed: nothing is left running to wait for
    if (this.disposed) {
      return Promise.resolve();
    }
    return this.native.continuousTaskExitHandled(taskId);
  }

  async dispose() {
    this.disposed = true;
    for (const [signal, handler] of this.signalHandlers) {
      process.off(signal, handler);
    }
    this.signalHandlers = [];
    process.off('exit', this.killSpawnedOnExit);
    // A batch worker can outlive its results; only `run` and `stop` kill it
    this.native.killSpawnedProcesses();
    this.native.dispose();
    this.releaseTerminal();
  }

  /** What only JS can do of the Rust life cycles' `endCommand` */
  private finishCommandEnd({
    writes,
    telemetry,
    flakyTasks,
    error,
  }: CommandEnd) {
    for (const { text, stderr } of writes) {
      (stderr ? process.stderr : process.stdout).write(text);
    }
    if (telemetry) {
      // Telemetry's turn, as TaskTelemetryLifeCycle marked it, before history's work
      performance.mark('task-execution-lifecycle:end', {
        startTime: performance.now() - telemetry.sinceTurn,
      });
      performance.measure('task-execution', {
        start: 'task-execution-lifecycle:start',
        end: 'task-execution-lifecycle:end',
        detail: {
          track: true,
          ...(customDimensions && {
            [customDimensions.taskCount]: telemetry.taskCount,
            [customDimensions.cachedTaskCount]: telemetry.cachedTaskCount,
            [customDimensions.projectCount]: telemetry.projectCount,
          }),
        },
      });
    }
    if (flakyTasks) {
      if (this.tuiEnabled) {
        setNativeFlakyTasks(flakyTasks);
      } else {
        printFlakyTasksMessage(flakyTasks, (target) => target);
      }
    }
    if (error) {
      throw new Error(error);
    }
  }

  private toTaskResult(r: OrchestratorTaskResult): TaskResult {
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
        silenceTerminal();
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

  // Rust takes the ready signals of the servers this run starts
  private readySignalSocket(): {
    readySignalSocket?: string;
    readySignalSocketError?: string;
  } {
    if (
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

  /** Fixed for the run, and the bulk of every worker's first message */
  private forkJson: { fullTaskGraph?: string; projectGraph?: string } = {};

  // As the schedule decides from `--batch` and `NX_BATCH_MODE`
  private mayBatch(preferBatch: boolean) {
    const mode = process.env.NX_BATCH_MODE;
    if (this.options.batch === false || mode === 'false') return false;
    return preferBatch || this.options.batch === true || mode === 'true';
  }

  private batchWorker() {
    const env = getEnvVariablesForBatchProcess(
      this.options.skipNxCache,
      this.options.captureStderr
    );
    return {
      argv: forkedNodeArgv(workerPath),
      env: Object.fromEntries(
        Object.entries(env).filter(
          (entry): entry is [string, string] => entry[1] !== undefined
        )
      ),
    };
  }

  /** The project graph batch workers get, as JSON */
  private projectGraphJson() {
    return (this.forkJson.projectGraph ??= JSON.stringify(this.projectGraph));
  }

  /** The pruned full task graph forked executors get, as JSON */
  private fullTaskGraphJson() {
    return (this.forkJson.fullTaskGraph ??= JSON.stringify(
      pruneTaskGraph(this.fullTaskGraph)
    ));
  }

  // Rust claimed the row; a release only removes this process's claim
  private releaseRow(taskId: string) {
    this.runningTasksService?.removeRunningTask(taskId);
  }

  private task(taskId: string): Task {
    return this.taskGraph.tasks[taskId];
  }

  // `summary` prints log paths, so only a server streams under it
  private streamsOutput(task: Task) {
    return isStaticOutputStyle(this.specifiedOutputStyle) ||
      (!task.continuous && !printsTaskOutput(this.resolvedOutputStyle))
      ? false
      : shouldStreamOutput(task, this.initiatingProject);
  }

  private printPlannedTaskOutput({
    taskId,
    code,
    terminalOutput,
  }: Pick<OrchestratorTaskResult, 'taskId' | 'code' | 'terminalOutput'>) {
    // Rust sends only a task that did not stream
    this.options.lifeCycle.printTaskTerminalOutput?.(
      this.task(taskId),
      code === 0 ? 'success' : 'failure',
      terminalOutput ?? ''
    );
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

  private printCacheHits(results: OrchestratorTaskResult[]) {
    for (const r of results) {
      this.options.lifeCycle.printTaskTerminalOutput?.(
        this.task(r.taskId),
        r.status as TaskStatus,
        r.terminalOutput ?? ''
      );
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
    startCommand: async ({
      total,
      discrete,
    }: {
      total: number;
      discrete: number;
    }) => {
      this.commandStarted = true;
      process.stdout.setMaxListeners(total + defaultMaxListeners);
      process.stderr.setMaxListeners(total + defaultMaxListeners);
      process.setMaxListeners(total + defaultMaxListeners);
      await this.options.lifeCycle.startCommand?.(total, discrete);
      performance.mark('task-execution-lifecycle:start');
    },

    endCommand: async ({
      batchLogs,
    }: {
      batchLogs: { batchId: string; path: string }[];
    }) => {
      for (const { batchId, path } of batchLogs) {
        this.options.lifeCycle.batchOutputAvailable?.(batchId, path);
      }
      await this.options.lifeCycle.endCommand?.(
        getPerformanceReport(Object.keys(this.taskGraph.tasks).length)
      );
    },

    init: async () => {
      this.remoteCache = await this.cache.getRemoteCache();
      return {
        remoteCache: !this.remoteCache
          ? null
          : this.remoteCache instanceof HttpRemoteCache
            ? 'http'
            : 'js',
        daemon: !!this.daemon?.enabled(),
      };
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
        try {
          await hashTasks(
            this.hasher,
            this.projectGraph,
            this.fullTaskGraph,
            perTaskEnvs,
            this.taskDetails,
            toHash
          );
        } catch (e) {
          // A failed group records no task details, so Rust's per-task retry hashes all again
          for (const task of toHash) {
            task.hash = undefined;
            task.hashDetails = undefined;
          }
          throw e;
        }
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
      }[];
    }) => {
      for (const { taskId, value, command, details } of hashes) {
        const task = this.task(taskId);
        task.hash = value;
        task.hashDetails = {
          command,
          nodes: details,
          implicitDeps: {},
          runtime: {},
        };
      }
      this.taskDetails?.recordTaskDetails(
        hashes.map(({ taskId, value }) => {
          const { project, target, configuration } = this.task(taskId).target;
          return { hash: value, project, target, configuration };
        })
      );
    },

    // Rust applies, retries and warns. A fatal failure is thrown to stop the run
    remoteCacheRetrieve: async ({
      hash,
      cacheDirectory,
    }: {
      hash: string;
      cacheDirectory: string;
    }) => {
      try {
        return { hit: await this.remoteCache!.retrieve(hash, cacheDirectory) };
      } catch (e) {
        return remoteCacheFailure(e);
      }
    },

    remoteCacheStore: async ({
      hash,
      cacheDirectory,
      terminalOutput,
      code,
    }: {
      hash: string;
      cacheDirectory: string;
      terminalOutput: string;
      code: number;
    }) => {
      try {
        await this.remoteCache!.store(
          hash,
          cacheDirectory,
          terminalOutput,
          code
        );
        return {};
      } catch (e) {
        return remoteCacheFailure(e);
      }
    },

    startCacheHits: async ({
      taskIds,
      start,
      check,
    }: {
      taskIds: string[];
      start: { groupId: number; schedule: string[]; startTime: number } | null;
      check: string[];
    }) => {
      if (start) {
        await this.handlers.scheduleTasks({ taskIds: start.schedule });
        await this.handlers.startTasks({
          taskIds,
          groupId: start.groupId,
          startTime: start.startTime,
        });
      }
      return check.length > 0 ? this.outputsMatch(check) : null;
    },

    startTasks: async ({
      taskIds,
      groupId,
      startTime,
    }: {
      taskIds: string[];
      groupId: number;
      startTime: number;
    }) => {
      const tasks = taskIds.map((id) => this.task(id));
      for (const task of tasks) {
        task.startTime = startTime;
      }
      await this.options.lifeCycle.startTasks?.(tasks, { groupId });
    },

    endTasks: async ({
      results,
      times,
      groupId,
    }: {
      results: OrchestratorTaskResult[];
      times: ReportedTimes;
      groupId: number;
    }) => {
      for (const { taskId, startTime, endTime } of times) {
        const task = this.task(taskId);
        // No `startTime` for a task Rust stopped before its batch reported it
        if (startTime !== undefined) task.startTime = startTime ?? undefined;
        task.endTime = endTime;
      }
      await this.options.lifeCycle.endTasks?.(
        results.map((r) => this.toTaskResult(r)),
        { groupId }
      );
    },

    printTaskTerminalOutput: async ({
      outputs,
    }: {
      outputs: { taskId: string; status: TaskStatus; terminalOutput: string }[];
    }) => {
      for (const { taskId, status, terminalOutput } of outputs) {
        this.options.lifeCycle.printTaskTerminalOutput?.(
          this.task(taskId),
          status,
          terminalOutput
        );
      }
    },

    scheduleTasks: async ({ taskIds }: { taskIds: string[] }) => {
      await Promise.all(
        taskIds.map((id) =>
          this.options.lifeCycle.scheduleTask?.(this.task(id))
        )
      );
    },

    postRunSteps: async ({
      results,
      exited,
      replayed,
      endedAt,
      record,
      end,
      times,
      groupId,
    }: {
      results: OrchestratorTaskResult[];
      exited: string | null;
      replayed: boolean;
      endedAt: number;
      record: { taskId: string; files?: OutputFile[] }[];
      end: OrchestratorTaskResult[];
      times: ReportedTimes;
      groupId: number;
    }) => {
      if (replayed) {
        this.printCacheHits(results);
      }
      if (exited !== null) {
        this.printPlannedTaskOutput(results.find((r) => r.taskId === exited)!);
      }
      for (const { taskId } of results) {
        // A batch's times, and a stop's, come with `endTasks`
        this.task(taskId).endTime ??= endedAt;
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
          times,
          groupId,
        });
      }
    },

    forkJson: async ({ key }: { key: 'fullTaskGraph' | 'projectGraph' }) =>
      key === 'projectGraph'
        ? this.projectGraphJson()
        : this.fullTaskGraphJson(),

    sendToParent: async ({ message }: { message: string }) => {
      process.send?.(JSON.parse(message));
    },

    exitProcess: async ({ code }: { code: number }) => {
      process.exit(code);
    },

    continuousOutput: async ({
      taskId,
      output,
      isCommandHeader,
      exit,
    }: {
      taskId: string;
      output?: string;
      isCommandHeader?: boolean;
      exit?: { code: number; terminalOutput: string };
    }) => {
      const handle = this.nativeRunningTasks.get(taskId);
      if (exit) {
        handle?.exited(exit.code, exit.terminalOutput);
      } else {
        handle?.output(output!, isCommandHeader!);
      }
    },
  };
}
