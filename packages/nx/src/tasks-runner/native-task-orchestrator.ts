import { appendFileSync, statSync, writeFileSync } from 'fs';
import { join, relative } from 'path';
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
  writeTerminal,
  ensureTerminalLineStart,
  flushTerminal,
  silenceTerminal,
} from '../native';
import { readProjectsConfigurationFromProjectGraph } from '../project-graph/project-graph';
import type { NxArgs } from '../utils/command-line-utils';
import { getDbConnection, getLocalDbConnection } from '../utils/db-connection';
import { signalToCode } from '../utils/exit-codes';
import { isErrorLike } from '../utils/is-error-like';
import { SchemaError } from '../utils/params';
import {
  isStaticOutputStyle,
  output,
  printsFullTaskOutput,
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
import { getTaskIOService, notifyTaskProcessStart } from './task-io-service';
import { getProcessMetricsService } from './process-metrics-service';
import {
  getProcessRunningTasksService,
  getThreadPoolSize,
  pipeOutputCapture,
} from './task-orchestrator';
import type { TaskStatus } from './tasks-runner';
import type { Batch } from './tasks-schedule';
import { BatchMessageType, type BatchResults } from './batch/batch-messages';
import { pruneTaskGraph } from './prune-task-graph';
import { RustLifeCycles } from './life-cycles/rust-life-cycles';
import { mintBatchCapturePath } from './running-tasks/batch-process';
import {
  expandInitiatingTasksThroughNoop,
  getExecutorForTask,
  getExecutorNameForTask,
  getPrintableCommandArgsForTask,
  getTaskHash,
  hashTaskOverrides,
  shouldStreamOutput,
  // TODO(v25): remove custom hasher support (NXC-5052).
  getCustomHasher,
} from './utils';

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

// Process-wide, as the writes it swaps are: an agent's runs overlap
const sharedTerminal: {
  owners: number;
  ready: Promise<void>;
  saved?: {
    stdout: typeof process.stdout.write;
    stderr: typeof process.stderr.write;
    routed: [typeof process.stdout.write, typeof process.stderr.write];
  };
} = { owners: 0, ready: Promise.resolve() };

const flushTerminalOnExit = () => flushTerminal();

function routeTo(stderr: boolean) {
  return ((
    chunk: string | Uint8Array,
    encoding?: BufferEncoding | ((error?: Error | null) => void),
    callback?: (error?: Error | null) => void
  ) => {
    const done = typeof encoding === 'function' ? encoding : callback;
    writeTerminal(
      typeof chunk !== 'string'
        ? Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
        : typeof encoding === 'string' && Buffer.isEncoding(encoding)
          ? Buffer.from(chunk, encoding)
          : chunk,
      stderr
    );
    if (done) process.nextTick(done);
    return true;
  }) as typeof process.stdout.write;
}

/** @internal Routes JS's writes into Rust's queue for the first owner */
export function shareTerminal(): Promise<void> {
  if (sharedTerminal.owners++ === 0) {
    sharedTerminal.ready = output.drain().then(() => {
      if (sharedTerminal.owners === 0 || sharedTerminal.saved) return;
      sharedTerminal.saved = {
        stdout: process.stdout.write,
        stderr: process.stderr.write,
        routed: [routeTo(false), routeTo(true)],
      };
      [process.stdout.write, process.stderr.write] =
        sharedTerminal.saved.routed;
      output.lineStartDelegate = ensureTerminalLineStart;
      process.on('exit', flushTerminalOnExit);
    });
  }
  return sharedTerminal.ready;
}

/** @internal Gives JS its writes back once the last owner lets go */
export function unshareTerminal() {
  if (sharedTerminal.owners === 0 || --sharedTerminal.owners > 0) return;
  const saved = sharedTerminal.saved;
  if (!saved) return;
  flushTerminal();
  // A write someone swapped in since, such as the Ctrl-C no-op, stays
  if (process.stdout.write === saved.routed[0])
    process.stdout.write = saved.stdout;
  if (process.stderr.write === saved.routed[1])
    process.stderr.write = saved.stderr;
  output.lineStartDelegate = undefined;
  process.off('exit', flushTerminalOnExit);
  sharedTerminal.saved = undefined;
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

let warnedRustLifeCyclesMissing = false;

// A runner that wraps Nx's `CompositeLifeCycle`, as Nx Cloud's does on CI
// without terminal output, hides the Rust set from `findLifeCycle`
export function rustLifeCyclesOf(lifeCycle: LifeCycle) {
  const found = findLifeCycle(lifeCycle, RustLifeCycles);
  if (!found && !warnedRustLifeCyclesMissing) {
    warnedRustLifeCyclesMissing = true;
    output.warn({
      title: 'Nx could not record this run',
      bodyLines: [
        'The tasks runner wrapped the life cycle Nx gave it, so NX_NATIVE_EXPERIMENT could not find its own.',
        'run.json, task history, NX_PERF_LOGGING timings, NX_PROFILE and telemetry are skipped or left empty.',
      ],
    });
  }
  return found?.native ?? null;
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

// Rust cannot hand a forked Node its IPC channel on Windows, so a relay forks
// it there
export function forkedNodeArgv(script: string): string[] {
  const relay =
    process.platform === 'win32'
      ? [join(__dirname, 'native-fork-relay.js')]
      : [];
  return [process.execPath, ...relay, ...process.execArgv, script];
}

/** A batch task's result as Rust resolved it, for `reportBatchTask` */
interface BatchTaskReported {
  taskId: string;
  status: TaskStatus;
  terminalOutput: string;
  print: boolean;
  startTime: number | null;
  endTime: number | null;
}

/** What Rust decided to show of a batch, for `renderBatch` */
interface BatchRender {
  batchId: string;
  fold: {
    label: string;
    worst: TaskStatus;
    capturedOutputPath: string | null;
    trailer: string | null;
    redirects: { taskId: string; status: Exclude<TaskStatus, 'skipped'> }[];
  } | null;
  prints: { taskId: string; status: TaskStatus; terminalOutput: string }[];
}

/** A batch task's result for Rust, which resolves its status */
function batchTaskReport(taskId: string, result: BatchTaskResult) {
  return {
    taskId,
    success: !!result.success,
    status: result.status ?? null,
    terminalOutput: result.terminalOutput ?? null,
    startTime: result.startTime ?? null,
    endTime: result.endTime ?? null,
  };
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

  private tasksWithPersistedOutput = new Set<string>();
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
      this.tuiEnabled && !IS_WASM
        ? findLifeCycle(this.options.lifeCycle, AppLifeCycle)
        : null;
    this.native = new RustTaskOrchestrator(
      graph,
      statics,
      {
        notifyTaskPids:
          !forkedTaskExecutor && getTaskIOService().hasTaskPidSubscribers(),
        collectTaskInputs: getTaskIOService().hasTaskInputSubscribers(),
        workspaceRoot,
        execPath: process.execPath,
        forkArgv: forkedNodeArgv(this.forkedProcessTaskRunner.cliPath),
        forkCwd: process.cwd(),
        parallel: typeof options.parallel === 'number' ? options.parallel : 0,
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
      this.cache.nativeCache,
      nativeHashing?.hasher ?? null,
      nativeHashing?.planner ?? null,
      nativeHashing ? nativeTaskGraph(fullTaskGraph) : null,
      (call) => this.host(call),
      forkedTaskExecutor
        ? null
        : getProcessMetricsService().taskProcessRegistrar(),
      this.tui,
      rustLifeCyclesOf(this.options.lifeCycle)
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
    await this.ownTerminal();
    await this.native.init();
  }

  // Rust writes the terminal itself, so JS's writes join its queue until
  // `dispose`. The TUI swallows them instead.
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
  private forkJson: { projectGraph?: string; fullTaskGraph?: string } = {};

  /** The pruned full task graph forked executors get, as JSON */
  private fullTaskGraphJson() {
    return (this.forkJson.fullTaskGraph ??= JSON.stringify(
      pruneTaskGraph(this.fullTaskGraph)
    ));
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

  // What `runTask` does when a continuous task Rust ran exits
  private continuousTaskOutput({
    taskId,
    code,
    terminalOutput,
    readinessFailure,
    print,
    writtenByChild,
  }: {
    taskId: string;
    code: number;
    terminalOutput: string;
    readinessFailure?: string | null;
    print: boolean;
    writtenByChild: boolean;
  }) {
    try {
      const task = this.task(taskId);
      if (print) {
        this.printPlannedTaskOutput({ taskId, code, terminalOutput });
      }
      // As the runner of a fork that writes its own output leaves its file
      if (task.hash && !writtenByChild) {
        writeFileSync(this.cache.temporaryOutputPath(task), terminalOutput);
        this.tasksWithPersistedOutput.add(taskId);
      }
      this.recordContinuousTerminalOutput(task, readinessFailure);
    } finally {
      // As a JS handle's caller hears its exit after JS handled it
      this.nativeRunningTasks.get(taskId)?.exited(code, terminalOutput);
    }
  }

  private recordContinuousTerminalOutput(
    task: Task,
    readinessFailure?: string | null
  ) {
    if (!task.hash) return;
    try {
      const outputPath = this.cache.temporaryOutputPath(task);
      // The runner's exit handler wrote the child's transcript alone
      if (readinessFailure) {
        appendFileSync(outputPath, `\n${readinessFailure}\n`);
      }
      const { size } = statSync(outputPath);
      this.cache.recordTerminalOutputs([{ hash: task.hash, size }]);
    } catch {
      // Exit handler: a throw here would be an unhandled rejection
    }
  }

  // Rust claimed the row; a release only removes this process's claim
  private releaseRow(taskId: string) {
    this.runningTasksService?.removeRunningTask(taskId);
  }

  private task(taskId: string): Task {
    return this.taskGraph.tasks[taskId];
  }

  private batchResults(message: string) {
    const { results } = JSON.parse(message) as { results: BatchResults };
    return Object.entries(results).map(([taskId, result]) => {
      const task = this.task(taskId);
      task.startTime = result.startTime;
      task.endTime = result.endTime;
      return batchTaskReport(taskId, result);
    });
  }

  private reportBatchTask({
    taskId,
    status,
    terminalOutput,
    print,
    startTime,
    endTime,
  }: BatchTaskReported) {
    const task = this.task(taskId);
    // Appended first, so the life cycle's print finds the pane filled
    if (terminalOutput) {
      this.options.lifeCycle.appendTaskOutput?.(taskId, terminalOutput, false);
    }
    if (print) {
      this.options.lifeCycle.printTaskTerminalOutput?.(
        task,
        status,
        terminalOutput
      );
    }
    task.startTime = startTime ?? undefined;
    task.endTime = endTime ?? undefined;
    if (startTime && endTime) {
      this.options.lifeCycle.setTaskTiming?.(taskId, startTime, endTime);
    }
    this.options.lifeCycle.setTaskStatus?.(taskId, parseTaskStatus(status));
  }

  // Synchronous, as `renderBatchOutputSafely` is, so nothing lands in the fold
  private renderBatch({ batchId, fold, prints }: BatchRender) {
    try {
      if (fold) {
        output.logBatchGroup(
          fold.label,
          {
            capturedOutputPath: fold.capturedOutputPath ?? undefined,
            trailer: fold.trailer ?? undefined,
          },
          fold.worst
        );
        for (const { taskId, status } of fold.redirects) {
          output.logCommandRedirect(
            getPrintableCommandArgsForTask(this.task(taskId)).join(' '),
            status,
            `(output in "${fold.label}" above)`
          );
        }
      }
      for (const { taskId, status, terminalOutput } of prints) {
        this.options.lifeCycle.printTaskTerminalOutput?.(
          this.task(taskId),
          status,
          terminalOutput
        );
      }
    } catch (e) {
      output.warn({
        title: `Could not render output for batch ${batchId}`,
        bodyLines: [isErrorLike(e) ? e.message : String(e)],
      });
    }
  }

  // What `runTask` does when a run-commands task exits
  private setTaskStatuses(statuses: NativeStatusUpdate[]) {
    for (const { taskId, status, display } of statuses) {
      this.options.lifeCycle.setTaskStatus?.(
        taskId,
        display ? DISPLAY_STATUSES[display] : parseTaskStatus(status)
      );
    }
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
      await this.cache.init();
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

    printPlannedOutput: async ({ result }: { result: NativeTaskResult }) => {
      this.printPlannedTaskOutput(result);
    },

    printCacheHits: async ({ results }: { results: NativeTaskResult[] }) => {
      this.printCacheHits(results);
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

    forkTaskGraph: async () => this.fullTaskGraphJson(),

    taskProcessStarted: async ({
      taskId,
      pid,
    }: {
      taskId: string;
      pid: number;
    }) => {
      notifyTaskProcessStart(this.task(taskId), pid);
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
        return { stopped: true };
      }
      const taskGraph = this.batchTaskGraph(batch);
      logBatchStart(batch.executorName, taskGraph);
      return {
        fork: {
          argv: forkedNodeArgv(workerPath),
          cwd: process.cwd(),
          env: { ...this.batchEnv, NX_FORKED_TASK_EXECUTOR: 'true' },
          message: this.runTasksMessage(batch.executorName, taskGraph),
          // Rust uses it where the output is not printed as it comes
          capturePath: mintBatchCapturePath(batch.id),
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
      return batchTaskReport(task, result);
    },

    batchResults: async ({ message }: { message: string }) =>
      this.batchResults(message),

    reportBatchTask: async (report: BatchTaskReported) =>
      this.reportBatchTask(report),

    batchOutputAvailable: async ({
      batchId,
      path,
    }: {
      batchId: string;
      path: string;
    }) => {
      this.options.lifeCycle.batchOutputAvailable?.(batchId, path);
    },

    renderBatch: async (render: BatchRender) => this.renderBatch(render),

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

    setTaskReadiness: async ({
      taskId,
      status,
    }: {
      taskId: string;
      status: TaskReadiness;
    }) => {
      this.options.lifeCycle.setTaskReadiness?.(taskId, status);
    },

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
      readinessFailure: string | null;
      print: boolean;
      writtenByChild: boolean;
    }) => this.continuousTaskOutput(args),

    setEndTime: async ({
      taskId,
      endTime,
    }: {
      taskId: string;
      endTime: number;
    }) => {
      this.task(taskId).endTime = endTime;
    },
  };
}
