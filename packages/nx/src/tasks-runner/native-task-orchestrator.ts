import { join, parse } from 'path';
import * as pc from 'picocolors';
import { performance } from 'perf_hooks';
import type { OutputStyle } from '../command-line/yargs-utils/shared-options';
import type { NxJsonConfiguration } from '../config/nx-json';
import type { ProjectGraph } from '../config/project-graph';
import type { Task, TaskGraph } from '../config/task-graph';
import type { DaemonClient } from '../daemon/client/daemon-client';
import { toClientError } from '../daemon/client/native-client';
import { getTaskDetails, hashTasks } from '../hasher/hash-task';
import { nativeTaskGraph } from '../hasher/native-task-hasher-impl';
import { transformProjectGraphForRust } from '../native/transform-objects';
import {
  hashTaskCommand,
  daemonHashingOf,
  nativeHashingOf,
  type TaskHasher,
} from '../hasher/task-hasher';
import {
  type CommandEnd,
  type HostCall,
  HttpRemoteCache,
  IS_WASM,
  nativeExperimentEnabled,
  TaskOrchestrator as RustTaskOrchestrator,
  type TaskStatic,
  type OrchestratorTaskResult,
  type PerformanceSummaryPayload,
  type ScheduledBatch,
  killProcessesLeftRunning,
  silenceTerminal,
  taskGraphReference,
  TuiSummary,
  type TuiOptions,
} from '../native';
import { readProjectsConfigurationFromProjectGraph } from '../project-graph/project-graph';
import { ultracacheEligibilityOptions } from '../ultracache/overrides';
import type { NxArgs } from '../utils/command-line-utils';
import { sharedWorkspaceDataDirectory } from '../utils/db-connection';
import { signalToCode } from '../utils/exit-codes';
import { output } from '../utils/output';
import { SchemaError } from '../utils/params';
import { workspaceRoot } from '../utils/workspace-root';
import { isFatalRemoteCacheError, loadRemoteCache } from './cache';
import { cacheDir, workspaceDataDirectory } from '../utils/cache-directory';
import { isNxCloudUsed } from '../utils/nx-cloud-utils';
import { shareTerminal, unshareTerminal } from './native-terminal';
import type {
  DefaultTasksRunnerOptions,
  RemoteCacheV2,
} from './default-tasks-runner';
import { workerPath } from './forked-process-task-runner';
import { isTuiEnabled } from './is-tui-enabled';
import {
  CompositeLifeCycle,
  type LifeCycle,
  type TaskResult,
} from './life-cycle';
import { getReadyProducerIds } from './readiness/ready-when';
import { NativeRunningTask } from './running-tasks/native-running-task';
import { NoopChildProcess } from './running-tasks/noop-child-process';
import type { RunningTask } from './running-tasks/running-task';
import { SharedRunningTask } from './running-tasks/shared-running-task';
import { getTaskSpecificEnv } from './task-env';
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
import {
  getExecutorForTask,
  hashTaskOverrides,
  // TODO(v25): remove custom hasher support (NXC-5052).
  getCustomHasher,
  getCliPath,
} from './utils';

/** `NX_NATIVE_EXPERIMENT=true` picks this orchestrator; WASM has no native half */
export function nativeOrchestratorEnabled(): boolean {
  return nativeExperimentEnabled() && !IS_WASM;
}

/** Rust rejects a daemon failure as the daemon client's binding does */
function clientErrors<T>(call: Promise<T>): Promise<T> {
  return call.catch((e) => {
    throw toClientError(e);
  });
}

let killsLeftRunningOnExit = false;

let nativeTui: {
  options: TuiOptions;
  resolve: () => void;
  made: boolean;
  cloudMessage?: string;
  orchestrator?: RustTaskOrchestrator;
} | null = null;

/**
 * Has the native orchestrator make the run's TUI; resolves once it closes,
 * or once `releaseNativeTui` finds none was made
 */
export function prepareNativeTui(options: TuiOptions): Promise<void> {
  return new Promise((resolve) => {
    nativeTui = { options, resolve, made: false };
  });
}

export function releaseNativeTui(): void {
  if (nativeTui && !nativeTui.made) nativeTui.resolve();
}

/** Nx Cloud's latest message, for the TUI */
export function setNativeTuiCloudMessage(message: string): void {
  if (!nativeTui) return;
  nativeTui.cloudMessage = message;
  nativeTui.orchestrator?.setCloudMessage(message);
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

/** The `Batch` JS runs: Rust's batch, holding the run's own tasks */
function toBatch(
  { id, executorName, roots, ...edges }: ScheduledBatch,
  tasks: Record<string, Task>
): Batch {
  const ids = Object.keys(edges.dependencies);
  const taskGraph: TaskGraph = {
    tasks: Object.fromEntries(ids.map((t) => [t, tasks[t]])),
    ...edges,
    roots,
  };
  return { id, executorName, taskGraph };
}

// Rust reads overrides from each fork message, so values N-API cannot
// convert never reach it
function forRust(task: Task): Task {
  return { ...pruneTask(task), overrides: {} };
}

// napi reads null as absent, but `resolveMaxCacheSize` reads
// `maxCacheSize: null` as no limit, as '0' is
export function nxJsonForRust(
  nxJson: NxJsonConfiguration
): NxJsonConfiguration {
  return nxJson.maxCacheSize === null
    ? { ...nxJson, maxCacheSize: '0' }
    : nxJson;
}

/**
 * `output.cliName` and `formatCommand` where a wrapper such as Lerna changed
 * them. Rust takes the command as what it puts around its argument.
 */
export function outputNames(): { cliName?: string; commandFormat?: string[] } {
  const marker = '\u0000';
  const [before, after, ...extra] = output.formatCommand(marker).split(marker);
  const changed =
    extra.length === 0 &&
    after !== undefined &&
    (before !== `${pc.dim('nx run')} ` || after !== '');
  return {
    cliName: output.cliName === 'NX' ? undefined : output.cliName,
    commandFormat: changed ? [before, after] : undefined,
  };
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function remoteCacheFailure(e: unknown): { error: string } {
  if (isFatalRemoteCacheError(e)) throw e;
  return { error: errorMessage(e) };
}

type ForkJsonKey = 'fullTaskGraph' | 'taskGraph' | 'projectGraph';

/** Rust's times for batch tasks and tasks Rust stopped; `startTime` only once a batch reported it */
type ReportedTimes = {
  taskId: string;
  startTime?: number | null;
  endTime: number;
}[];

export function forkedNodeArgv(script: string): string[] {
  return [process.execPath, ...process.execArgv, script];
}

/**
 * `TaskOrchestrator` with its run loop in Rust, behind `NX_NATIVE_EXPERIMENT`.
 * The loop decides what runs when; this class does the work only JS can for
 * it - hashing, the remote cache, life cycles and executors - through `host`.
 */
export class NativeTaskOrchestrator {
  private readonly tuiEnabled = isTuiEnabled();
  private readonly hasTui: boolean;
  private readonly projects = readProjectsConfigurationFromProjectGraph(
    this.projectGraph
  ).projects;
  private remoteCache: RemoteCacheV2 | null = null;
  private readonly taskDetails = getTaskDetails();
  private readonly native: RustTaskOrchestrator;

  // Deduplicated; an executor's schema is read from JSON
  private readonly executorSchemas: string[] = [];
  private readonly schemaIndexes = new Map<object, number>();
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
    daemon: DaemonClient,
    private readonly specifiedOutputStyle: OutputStyle | undefined,
    private readonly resolvedOutputStyle: OutputStyle,
    private readonly fullTaskGraph: TaskGraph = taskGraph,
    private readonly hashingDeferredTaskIds?: ReadonlySet<string>
  ) {
    const nativeHashing = nativeHashingOf(hasher);
    // Rust calls the daemon itself, through the client it is handed
    const nativeDaemon =
      (daemon?.enabled() && daemon.nativeBinding?.()) || null;
    const hashingRequest = nativeHashing ? null : daemonHashingOf(hasher);
    const daemonHashing =
      hashingRequest?.client === nativeDaemon ? hashingRequest : null;
    const tasks = Object.values(taskGraph.tasks);
    const statics = tasks.map((task) =>
      this.readTaskStatic(task, !!nativeHashing || !!daemonHashing)
    );
    // Hashing and readiness read the full graph; without either, the run's will do
    const runsOnFullGraph =
      fullTaskGraph !== taskGraph &&
      (!!nativeHashing ||
        Object.values(fullTaskGraph.continuousDependencies).some((edges) =>
          edges.some((e) => e.waitFor === 'ready')
        ));
    const producerStatics: Record<string, TaskStatic> = {};
    const producerIds = Object.values(taskGraph.tasks).flatMap((task) =>
      getReadyProducerIds(task, fullTaskGraph)
    );
    for (const producerId of new Set(producerIds)) {
      if (!taskGraph.tasks[producerId]) {
        producerStatics[producerId] = this.readTaskStatic(
          fullTaskGraph.tasks[producerId],
          false
        );
      }
    }
    // The first orchestrator of the run makes the TUI
    const tui =
      this.tuiEnabled && nativeTui && !nativeTui.made ? nativeTui : null;
    this.hasTui = !!tui;
    const graph = runsOnFullGraph ? fullTaskGraph : taskGraph;
    this.native = new RustTaskOrchestrator(
      // The hasher's, when it hashes here
      nativeHashing
        ? nativeTaskGraph(graph)
        : taskGraphReference({
            ...graph,
            tasks: Object.fromEntries(
              Object.entries(graph.tasks).map(([id, t]) => [id, forRust(t)])
            ),
          }),
      transformProjectGraphForRust(projectGraph),
      statics,
      {
        options,
        outputStyle: this.resolvedOutputStyle,
        specifiedOutputStyle: this.specifiedOutputStyle,
        workspaceRoot,
        workspaceDataDirectory,
        sharedWorkspaceDataDirectory:
          sharedWorkspaceDataDirectory(workspaceRoot),
        cacheDirectory: cacheDir,
        nxJson: nxJsonForRust(this.nxJson),
        lifeCycles: {
          command: `${parse(process.argv[1]).name} ${process.argv.slice(2).join(' ')}`,
        },
        execPath: process.execPath,
        forkArgv: forkedNodeArgv(getCliPath()),
        batchWorkerArgv: forkedNodeArgv(workerPath),
        forkRelay: join(__dirname, 'fork.js'),
        bail: !!bail,
        colorSupported: pc.isColorSupported,
        ...outputNames(),
        initiatingTaskIds: initiatingTasks.map((t) => t.id),
        initiatingProject: this.initiatingProject ?? undefined,
        tui: tui?.options,
        hashingDeferredTaskIds: [...(hashingDeferredTaskIds ?? [])],
        customHasherTaskIds:
          nativeHashing?.ultracacheConfigurations &&
          ultracacheEligibilityOptions(projectGraph, fullTaskGraph)
            .customHasherTaskIds,
        runTasks: runsOnFullGraph ? tasks.map(forRust) : undefined,
        // Hashed before the run, as `hashTasksThatDoNotDependOnOutputsOfOtherTasks` does
        hashes: tasks.map((t) => t.hash ?? null),
        producerStatics,
        executorSchemas: this.executorSchemas,
      },
      nativeHashing?.hasher ?? null,
      nativeHashing?.planner ?? null,
      nativeHashing?.ultracacheConfigurations ?? null,
      nativeDaemon,
      daemonHashing && {
        runnerOptions: daemonHashing.runnerOptions ?? null,
        taskGraph: pruneTaskGraph(fullTaskGraph),
        ultracacheConfigurationsVersion:
          daemonHashing.ultracacheConfigurationsVersion,
      },
      (call) => this.host(call),
      findLifeCycle(this.options.lifeCycle, TuiSummary),
      tui ? () => tui.resolve() : undefined
    );
    if (tui) {
      tui.made = true;
      tui.orchestrator = this.native;
      if (tui.cloudMessage) this.native.setCloudMessage(tui.cloudMessage);
    }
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
      overridesHash: hashTaskOverrides(task),
    };
    try {
      result.overrides = JSON.stringify(task.overrides);
    } catch {
      // Rust fails the tasks that need them
    }
    try {
      const { batchImplementationFactory, preferBatch, schema } =
        getExecutorForTask(task, this.projects);
      result.hasBatchImplementation = !!batchImplementationFactory;
      result.preferBatch = !!preferBatch;
      result.schema = this.schemaIndex(schema);
    } catch (e) {
      result.batchInfoError = errorMessage(e);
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

  private schemaIndex(schema: object): number {
    let index = this.schemaIndexes.get(schema);
    if (index === undefined) {
      index = this.executorSchemas.push(JSON.stringify(schema)) - 1;
      this.schemaIndexes.set(schema, index);
    }
    return index;
  }

  async init() {
    this.setupSignalHandlers();
    await this.ownTerminal();
    await clientErrors(this.native.init());
  }

  // Rust writes the terminal itself, so JS's writes join its queue while it
  // runs. The TUI swallows them instead.
  private async ownTerminal() {
    if (this.hasTui || this.ownsTerminal || this.disposed) return;
    this.ownsTerminal = true;
    await shareTerminal();
  }

  private async releaseTerminal() {
    if (!this.ownsTerminal) return;
    this.ownsTerminal = false;
    await unshareTerminal();
  }

  async run(): Promise<Record<string, TaskStatus>> {
    this.setupSignalHandlers();
    await this.ownTerminal();
    this.running = true;
    try {
      const { statuses, execution, commandEnd } = await clientErrors(
        this.native.run()
      );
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
    const results = await clientErrors(
      this.native.applyFromCacheOrRunBatch(doNotSkipCache, batch.id, groupId)
    );
    return results.map((r) => this.toTaskResult(r));
  }

  async resolveCachedTasks(
    doNotSkipCache: boolean,
    tasks: Task[],
    groupId: number
  ): Promise<TaskResult[]> {
    const results = await clientErrors(
      this.native.resolveCachedTasks(
        doNotSkipCache,
        tasks.map((t) => t.id),
        groupId
      )
    );
    return results.map((r) => this.toTaskResult(r));
  }

  async runTaskDirectly(
    doNotSkipCache: boolean,
    task: Task,
    groupId: number
  ): Promise<TaskResult> {
    return this.toTaskResult(
      await clientErrors(
        this.native.runTaskDirectly(doNotSkipCache, task.id, groupId)
      )
    );
  }

  async startContinuousTask(task: Task, groupId: number): Promise<RunningTask> {
    // Before the start: its output and exit can come before the start resolves
    const nativeTask = new NativeRunningTask(
      (signal) => this.native.killContinuousTask(task.id, signal),
      (watch) => this.native.watchContinuousOutput(task.id, watch)
    );
    const start = await clientErrors(
      this.native.startContinuousTask(
        task.id,
        groupId,
        ({ output, isCommandHeader, exit }) => {
          if (exit) {
            nativeTask.exited(exit.code, exit.terminalOutput);
          } else {
            nativeTask.output(output!, isCommandHeader!);
          }
        }
      )
    );
    if (!start.started) {
      return new NoopChildProcess({
        code: 1,
        terminalOutput: start.terminalOutput,
      });
    }
    if (start.shared) {
      const rows = {
        getRunningTasks: (ids: string[]) => this.native.runningTasks(ids),
      };
      return new SharedRunningTask(rows, task.id, {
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
      .then(() => nativeTask.close());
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
    this.removeSignalHandlers();
    process.off('exit', this.killSpawnedOnExit);
    this.native.dispose();
    if (!killsLeftRunningOnExit) {
      killsLeftRunningOnExit = true;
      process.on('exit', killProcessesLeftRunning);
    }
    await this.releaseTerminal();
  }

  /** What only JS can do of the Rust life cycles' `endCommand` */
  private finishCommandEnd({ writes, telemetry, flakyTasks }: CommandEnd) {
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
  }

  private toTaskResult(r: OrchestratorTaskResult): TaskResult {
    return {
      task: this.taskGraph.tasks[r.taskId],
      status: r.status as TaskStatus,
      code: r.code,
      terminalOutput: r.terminalOutput,
    };
  }

  private async endCommand({
    batchLogs,
  }: {
    batchLogs: { batchId: string; path: string }[];
  }) {
    // As JS's `run()` disposes first: a signal while the end's output drains
    // does what it does once no run is left
    this.removeSignalHandlers();
    for (const { batchId, path } of batchLogs) {
      this.options.lifeCycle.batchOutputAvailable?.(batchId, path);
    }
    await this.options.lifeCycle.endCommand?.(this.exitSummary());
  }

  private removeSignalHandlers() {
    for (const [signal, handler] of this.signalHandlers) {
      process.off(signal, handler);
    }
    this.signalHandlers = [];
  }

  private setupSignalHandlers() {
    if (this.signalHandlers.length > 0) return;
    // `on`, not `once`: the handler stays to absorb signals signal-exit re-raises
    const handleSignal = (signal: NodeJS.Signals) => {
      if (this.stopRequested) return;
      this.stopRequested = true;
      if (!this.tuiEnabled) {
        // Before the async cleanup, so new nx processes do not wait on them
        this.native.releaseContinuousRows();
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

  /** Fixed for the run, and the bulk of every worker's first message */
  private readonly forkJsons = new Map<ForkJsonKey, string>();

  /** The pruned full or run task graph, or batch workers' project graph */
  private forkJson(key: ForkJsonKey): string {
    // The run's graph is the full one when it is not an agent's
    if (key === 'taskGraph' && this.taskGraph === this.fullTaskGraph) {
      key = 'fullTaskGraph';
    }
    let json = this.forkJsons.get(key);
    if (json === undefined) {
      json = JSON.stringify(
        key === 'projectGraph'
          ? this.projectGraph
          : pruneTaskGraph(
              key === 'taskGraph' ? this.taskGraph : this.fullTaskGraph
            )
      );
      this.forkJsons.set(key, json);
    }
    return json;
  }

  private exitSummaryRead = false;
  private exitSummaryPayload: PerformanceSummaryPayload | undefined;

  /** `getPerformanceReport`, read once: reading it consumes the report */
  private exitSummary(): PerformanceSummaryPayload | undefined {
    if (!this.exitSummaryRead) {
      this.exitSummaryRead = true;
      this.exitSummaryPayload = getPerformanceReport(
        Object.keys(this.taskGraph.tasks).length
      );
    }
    return this.exitSummaryPayload;
  }

  /** For a run that failed before it started the TUI's command */
  endTui(threadCount: number, summary: PerformanceSummaryPayload | undefined) {
    this.native.endTui(threadCount, summary);
  }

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
      await this.options.lifeCycle.startCommand?.(total, discrete);
      performance.mark('task-execution-lifecycle:start');
    },

    endCommand: (payload: { batchLogs: { batchId: string; path: string }[] }) =>
      this.endCommand(payload),

    // Rust hands the TUI its exit summary before `endCommand`, which hands its
    // hooks the same one
    exitSummary: async () => this.exitSummary() ?? null,

    init: async () => {
      this.remoteCache = await loadRemoteCache({
        nxCloudRemoteCache: isNxCloudUsed(this.nxJson)
          ? this.options.remoteCache
          : null,
        skipRemoteCache: this.options.skipRemoteCache,
      });
      return {
        remoteCache: !this.remoteCache
          ? null
          : this.remoteCache instanceof HttpRemoteCache
            ? 'http'
            : 'js',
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
      // Rust hashes the rest, so these are mostly custom hashers, which
      // hash each task alone anyway
      const errors: Record<string, string> = {};
      await Promise.all(
        tasks
          .filter((t) => !t.hash)
          .map(async (task) => {
            try {
              await hashTasks(
                this.hasher,
                this.projectGraph,
                this.fullTaskGraph,
                { [task.id]: getTaskSpecificEnv(task, this.projectGraph) },
                this.taskDetails,
                [task]
              );
            } catch (e) {
              task.hash = undefined;
              task.hashDetails = undefined;
              errors[task.id] = errorMessage(e);
            }
          })
      );
      return {
        hashes: Object.fromEntries(
          tasks.filter((t) => t.hash).map((t) => [t.id, t.hash])
        ),
        errors,
      };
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
      // One throw does not cost the other tasks their output
      let failed: unknown;
      for (const { taskId, status, terminalOutput } of outputs) {
        const task = this.task(taskId);
        try {
          this.options.lifeCycle.printTaskTerminalOutput?.(
            task,
            status,
            terminalOutput
          );
        } catch (e) {
          failed ??= e;
        }
      }
      if (failed !== undefined) throw failed;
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
      print,
      endedAt,
      end,
      times,
      groupId,
    }: {
      results: OrchestratorTaskResult[];
      print: { taskId: string; status: TaskStatus }[];
      endedAt: number;
      end: OrchestratorTaskResult[];
      times: ReportedTimes;
      groupId: number;
    }) => {
      // Rust sends each output once, in `results`
      const outputs = new Map(results.map((r) => [r.taskId, r.terminalOutput]));
      // Rust warns of a throwing hook, as when it calls the hook alone; the
      // rest fails the run
      const hookErrors: { kind: string; error: string }[] = [];
      for (const { taskId, status } of print) {
        const task = this.task(taskId);
        try {
          this.options.lifeCycle.printTaskTerminalOutput?.(
            task,
            status,
            outputs.get(taskId) ?? ''
          );
        } catch (e) {
          hookErrors.push({
            kind: 'printTaskTerminalOutput',
            error: String(e),
          });
        }
      }
      for (const { taskId } of results) {
        // A batch's times, and a stop's, come with `endTasks`
        this.task(taskId).endTime ??= endedAt;
      }
      if (end.length > 0) {
        try {
          await this.handlers.endTasks({
            results: end.map((r) => ({
              ...r,
              terminalOutput: outputs.get(r.taskId),
            })),
            times,
            groupId,
          });
        } catch (e) {
          hookErrors.push({ kind: 'endTasks', error: String(e) });
        }
      }
      return { hookErrors };
    },

    forkJson: async ({ key }: { key: ForkJsonKey }) => this.forkJson(key),

    sendToParent: async ({ message }: { message: string }) => {
      process.send?.(JSON.parse(message));
    },

    exitProcess: async ({ code }: { code: number }) => {
      process.exit(code);
    },
  };
}
