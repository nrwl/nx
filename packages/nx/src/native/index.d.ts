/**
 * Opaque branded types for native ExternalObject handles.
 *
 * These types are not constructed directly — they exist only to brand
 * ExternalObject<T> so that different native handles are not interchangeable.
 */

interface NxDbConnection {
  readonly __brand: unique symbol;
}

interface ParserArc {
  readonly __brand: unique symbol;
}

interface WriterArc {
  readonly __brand: unique symbol;
}

interface MasterArc {
  readonly __brand: unique symbol;
}

interface HashInstruction {
  readonly __brand: unique symbol;
}

interface DaemonProjectGraph {
  readonly __brand: unique symbol;
}

/**
 * @deprecated Use `expandFilesInputUsingContext` from
 * `nx/src/utils/workspace-context` instead. This will be removed in Nx 25.
 */
export declare function expandFilesInput(
  workspaceRoot: string,
  globs: Array<string>,
  projectRoots?: Array<string> | undefined | null
): Array<string>;
interface NativeFileMapCache {
  readonly __brand: unique symbol;
}

interface NativeGraphState {
  readonly __brand: unique symbol;
}

interface NativeGraphOutput {
  readonly __brand: unique symbol;
}

export declare class ExternalObject<T> {
  readonly '': {
    readonly '': unique symbol
    [K: symbol]: T
  }
}

/**
 * Which binding artifact the generated loader actually loaded: `'native'` for
 * a native addon, otherwise the `platformArchABI` of the WASI flavor. Every
 * flavor napi-rs can build is listed, because `NAPI_RS_NATIVE_LIBRARY_PATH`
 * can point the loader at a WASI artifact this package does not build itself.
 */
export declare const __napiBindingTarget: 'native' | 'wasm32-wasi' | 'wasm32-wasip1'

export declare class AppLifeCycle {
  constructor(tasks: Array<Task>, initiatingTasks: Array<string>, runMode: RunMode, pinnedTasks: Array<string>, tuiCliArgs: TuiCliArgs, tuiConfig: TuiConfig, titleText: string, workspaceRoot: string, taskGraph: TaskGraph, readyDependencies: Record<string, Array<string>>, isCloudEnabled?: boolean | undefined | null)
  startCommand(threadCount?: number | undefined | null): void
  scheduleTask(task: Task): void
  startTasks(tasks: Array<Task>, metadata: object): void
  printTaskTerminalOutput(task: Task, status: string, output: string): void
  endTasks(taskResults: Array<TaskResult>, metadata: object): void
  endCommand(summary?: PerformanceSummaryPayload | undefined | null): void
  __init(doneCallback: (() => unknown)): void
  registerRunningTask(taskId: string, ptyHandles: ExternalObject<[ParserArc, WriterArc, MasterArc]>): void
  registerRunningTaskWithEmptyParser(taskId: string): void
  appendTaskOutput(taskId: string, output: string, isPtyOutput: boolean): void
  setTaskStatus(taskId: string, status: TaskStatus): void
  setTaskReadiness(taskId: string, readiness: TaskReadiness): void
  setTaskTiming(taskId: string, startTime: number, endTime: number): void
  registerForcedShutdownCallback(forcedShutdownCallback: (() => unknown)): void
  __setCloudMessage(message: string): void
  setEstimatedTaskTimings(timings: Record<string, number>): void
  registerRunningBatch(batchId: string, batchInfo: BatchInfo): void
  appendBatchOutput(batchId: string, output: string): void
  setBatchStatus(batchId: string, status: BatchStatus): void
  /**
   * Set a clickable Nx Cloud link in the TUI: `label` is the text shown,
   * `url` is opened when it's clicked. This is a `LifeCycle` method so the Nx
   * Cloud client can call it via the lifecycle it already receives.
   */
  setCloudLink(label: string, url: string): void
}

export declare class ChildProcess {
  getPtyHandles(): ExternalObject<[ParserArc, WriterArc, MasterArc]>
  getPid(): number
  kill(signal?: NodeJS.Signals | number): void
  onExit(callback: (message: string) => void): void
  onOutput(callback: (message: string, isCommandHeader: boolean) => void): void
  cleanup(): void
}

export declare class DynamicOutput {
  /**
   * What `startCommand` writes, and whether rendering is done, as run-many's
   * is with no projects. JS calls it once its own writes are out
   */
  writeStart(): boolean
  /** Where JS builds its renderer, after `getRunner`, which this predates */
  startClock(): void
  /** What `endCommand` writes; JS calls it once its own writes are out */
  writeEnd(): void
  startTasks(tasks: Array<OutputTask>): void
  printTaskTerminalOutput(task: OutputTask, status: string, output?: string | undefined | null): void
  endTasks(results: Array<OutputResult>): void
  setColumns(columns?: number | undefined | null): void
  /** `clearInterval`, for an exit or the end of rendering */
  stop(): void
  stopBySignal(): void
}

export declare class FileLock {
  locked: boolean
  constructor(lockFilePath: string)
  unlock(): void
  /**
   * Whether anybody holds the lock, the caller included. A free lock is
   * briefly taken and released to answer.
   */
  check(): boolean
  wait(): Promise<void>
  /**
   * Resolves `true` once nobody holds the lock, `false` if `timeoutMs` passes
   * first. `Infinity` is `wait()`; negative or NaN throws synchronously.
   * Leaves `locked` as it was.
   */
  waitTimeout(timeoutMs: number): Promise<boolean>
  lock(): void
  /**
   * `lock()` that gives up: `false` if the lock is still held after
   * `timeoutMs`. `0` is a single attempt and `Infinity` is `lock()`;
   * negative or NaN throws. As with `tryLock()`, `false` leaves `locked` true.
   */
  lockTimeout(timeoutMs: number): boolean
  /** Takes the lock without blocking; false means another handle holds it. */
  tryLock(): boolean
}

export declare class HashPlanInspector {
  constructor(allWorkspaceFiles: ExternalObject<Array<FileData>>, projectFileMap: ExternalObject<Record<string, Array<FileData>>>, ignoredIndex: ExternalObject<IgnoredIndexReader>, workspaceRoot: string)
  /** @deprecated Use `inspectInputs()` instead for structured output. */
  inspect(hashPlans: ExternalObject<Record<string, Array<HashInstruction>>>): Record<string, string[]>
  /**
   * Like `inspect()` but returns structured `HashInputs` objects instead of flat strings.
   * Each `HashInstruction` is categorized into the appropriate bucket (files, runtime,
   * environment, depOutputs, external). TsConfiguration is resolved to the root tsconfig
   * file path. JsonFileSet is resolved to the matched JSON file paths (field/excludeField
   * filters only affect hashing, not which files are reported as inputs).
   * ProjectConfiguration is skipped for now. Cwd is skipped as it's ambient.
   */
  inspectInputs(hashPlans: ExternalObject<Record<string, Array<HashInstruction>>>): Record<string, HashInputs>
}

/** Shares its state, memos included, with clones such as the native orchestrator's */
export declare class HashPlanner {
  constructor(nxJson: NxJson, projectGraph: ExternalObject<HashingProjectGraph>)
  /**
   * `configurations` is this run's Ultracache configurations; a task with an
   * eligible entry hashes its observed reads instead of its declared
   * filesets, except `always` ones.
   * `options` carries the task ids decided in JS, where executors and
   * target configuration are resolved.
   */
  getPlans(taskIds: Array<string>, taskGraph: TaskGraph, configurations?: UltracacheConfigurations | undefined | null, options?: UltracacheEligibilityOptions | undefined | null): Record<string, string[]>
  /**
   * `task_graph` is a `taskGraphReference`, so a graph planned against many
   * times crosses N-API once
   */
  getPlansReference(taskIds: Array<string>, taskGraph: ExternalObject<TaskGraph>, configurations?: UltracacheConfigurations | undefined | null, options?: UltracacheEligibilityOptions | undefined | null): ExternalObject<Record<string, Array<HashInstruction>>>
  /**
   * `getPlansReference`, with each task that fails to plan kept for
   * `hashPlansSettled` to report instead of failing the rest
   */
  getPlansReferenceSettled(taskIds: Array<string>, taskGraph: ExternalObject<TaskGraph>, configurations?: UltracacheConfigurations | undefined | null, options?: UltracacheEligibilityOptions | undefined | null): ExternalObject<Record<string, Array<HashInstruction>>>
}

export declare class HttpRemoteCache {
  constructor()
  retrieve(hash: string, cacheDirectory: string): Promise<CachedResult | null>
  store(hash: string, cacheDirectory: string, terminalOutput: string, code: number): Promise<boolean>
}

export declare class IgnoredIndexReader {}

export declare class ImportResult {
  file: string
  sourceProject: string
  dynamicImportExpressions: Array<string>
  staticImportExpressions: Array<string>
}

/**
 * Done once every pattern has appeared in the fed output, in any order, even
 * split across chunks or interleaved with terminal control sequences.
 */
export declare class LogMatcher {
  constructor(patterns: Array<string>)
  feed(chunk: string): boolean
}

export declare class NativeCreateNodesPrefetch {
  static start(host: NativePluginWorkerHost, configFiles: Array<string>, nxJson: import('../config/nx-json').NxJsonConfiguration, workspaceRoot: string): NativeCreateNodesPrefetch
  /** Closes the graph session the call opened, once the call settles. */
  release(): void
}

export declare class NativeDaemonClient {
  /**
   * The environment is read once, here on the JS thread: Node writes
   * `process.env` into the C environment without the lock Rust's env reads
   * take, so reading it from a tokio thread can race a write and crash. It
   * describes this client to the daemon on its first message, so later
   * changes in this process do not need to reach it.
   */
  constructor(options: NativeDaemonClientOptions, onConnected?: (pid: number | null) => void, onLog?: (log: EmitLog) => void)
  requestShutdown(): Promise<void>
  /** `handle` keeps the graph in Rust for `projectGraphForHashing`. */
  getProjectGraphAndSourceMaps(onProgress?: (message: string) => void): Promise<{ projectGraph: import('../config/project-graph').ProjectGraph; sourceMaps: import('../project-graph/utils/project-configuration/source-maps').ConfigurationSourceMaps; handle: ExternalObject<DaemonProjectGraph> }>
  hashTasks(request: NativeHashTasksRequest): Promise<Array<import('../hasher/task-hasher').Hash>>
  hashTasksUpfront(request: NativeHashTasksRequest): Promise<Record<string, import('../hasher/task-hasher').Hash>>
  processInBackground(requirePath: string, data: any): Promise<any>
  recordOutputsHashBatch(entries: Array<TaskOutputs>): Promise<void>
  outputsHashesMatchBatch(entries: Array<TaskOutputs>): Promise<Array<boolean>>
  glob(globs: Array<string>, exclude?: Array<string> | undefined | null): Promise<Array<string>>
  multiGlob(globs: Array<string>, exclude?: Array<string> | undefined | null): Promise<Array<Array<string>>>
  globPluginFiles(plugins: Array<PluginGlobs>): Promise<Array<Array<string>>>
  getWorkspaceContextFileData(): Promise<Array<import('../config/project-graph').FileData>>
  getWorkspaceFiles(projectRootMap: Record<string, string>): Promise<NxWorkspaceFiles>
  getFilesInDirectory(dir: string): Promise<Array<string>>
  expandFilesInput(globs: Array<string>, projectRoots: Array<string>): Promise<Array<string>>
  hashGlob(globs: Array<string>, exclude?: Array<string> | undefined | null): Promise<string>
  hashMultiGlob(globGroups: Array<Array<string>>): Promise<Array<string>>
  getFlakyTasks(hashes: Array<string>): Promise<Array<string>>
  getEstimatedTaskTimings(targets: Array<TaskTarget>): Promise<Record<string, number>>
  recordTaskRuns(taskRuns: Array<TaskRun>): Promise<void>
  getSyncGeneratorChanges(generators: Array<string>): Promise<Array<import('../utils/sync-generators').SyncGeneratorRunResult>>
  flushSyncGeneratorChangesToDisk(generators: Array<string>): Promise<import('../utils/sync-generators').FlushSyncGeneratorChangesResult>
  getRegisteredSyncGenerators(): Promise<RegisteredSyncGenerators>
  getPluginCapabilities(): Promise<Array<import('../project-graph/plugins/nx-plugin-capabilities').NxPluginCapabilities>>
  selectAffectedTasks(request: import('../project-graph/affected/affected-tasks').AffectedTasksRequest, onProgress?: (message: string) => void): Promise<SelectAffectedTasksResponse>
  updateWorkspaceContext(createdFiles: Array<string>, updatedFiles: Array<string>, deletedFiles: Array<string>): Promise<void>
  runPreTasksExecution(context: import('../project-graph/plugins').PreTasksExecutionContext): Promise<Array<NodeJS.ProcessEnv>>
  shouldRunPostTasksExecution(): Promise<boolean>
  runPostTasksExecution(context: import('../project-graph/plugins/task-results-stub').MaybeStubbedPostTasksExecutionContext): Promise<void>
  getNxConsoleStatus(): Promise<NxConsoleStatusResponse>
  setNxConsolePreferenceAndInstall(preference: boolean): Promise<SetNxConsolePreferenceAndInstallResponse>
  getConfigureAiAgentsStatus(): Promise<ConfigureAiAgentsStatusResponse>
  resetConfigureAiAgentsStatus(): Promise<ResetConfigureAiAgentsStatusResponse>
  isServerAvailable(): Promise<boolean>
  startInBackground(): Promise<number>
  stop(): void
  reset(): Promise<void>
  /** Resolves once the daemon acknowledges the registration. */
  registerFileWatcher(config: FileWatcherConfig, callback: (event: NativeDaemonSubscriptionEvent) => void, onProgress?: (message: string) => void): Promise<NativeDaemonSubscription>
  registerProjectGraphListener(callback: (event: NativeDaemonSubscriptionEvent) => void): Promise<NativeDaemonSubscription>
}

/** One registration; `unsubscribe` ends it. */
export declare class NativeDaemonSubscription {
  unsubscribe(): void
}

export declare class NativeIsolatedPluginClient {
  /**
   * Only this and `setSpawnEnv` read the environment. Both run on the JS
   * thread, where no write to `process.env` can race the read.
   */
  constructor(options: NativeIsolatedPluginClientOptions, onLog?: (log: EmitLog) => void, onOutput?: (output: PluginWorkerOutput) => void, onSpawned?: (pid: number) => void)
  /** Whether a worker is up. A hook call on a client that is not up starts one. */
  get alive(): boolean
  get pid(): number | null
  load(): Promise<PluginWorkerLoadResult>
  createNodes(configFiles: Array<string>, context: import('../project-graph/plugins/public-api').CreateNodesContext, options?: PluginHookCallOptions | undefined | null): Promise<Array<readonly [plugin: string, file: string, result: import('../project-graph/plugins/public-api').CreateNodesResult]> | null>
  createDependencies(context: import('../project-graph/plugins/public-api').CreateDependenciesContext): Promise<Array<import('../project-graph/project-graph-builder').RawProjectGraphDependency> | null>
  createMetadata(graph: import('../config/project-graph').ProjectGraph, context: import('../project-graph/plugins/public-api').CreateMetadataContext): Promise<import('../project-graph/plugins/public-api').ProjectsMetadata | null>
  preTasksExecution(context: import('../project-graph/plugins/public-api').PreTasksExecutionContext): Promise<Record<string, string> | null>
  postTasksExecution(context: import('../project-graph/plugins/task-results-stub').MaybeStubbedPostTasksExecutionContext): Promise<void>
  /**
   * Sends `workerEnv` to a running worker. Resolves without sending when no
   * worker is running.
   */
  setWorkerEnv(workerEnv: Record<string, string>): Promise<void>
  /**
   * The environment the next worker starts with. Its socket directory is
   * resolved again too, from this process's environment.
   */
  setSpawnEnv(env: Record<string, string>): void
  notifyPhaseAborted(phase: string, lastCompletedHook: string): void
  dispose(): void
  shutdown(): void
}

export declare class NxCache {
  cacheDirectory: string
  constructor(workspaceRoot: string, cachePath: string, dbConnection: ExternalObject<NxDbConnection>, linkTaskDetails?: boolean | undefined | null, maxCacheSize?: number | undefined | null)
  get(hash: string): CachedResult | null
  /**
   * Batch version of get() that fetches multiple cache entries in a single
   * SQL query and reads terminal output files in parallel via Rayon.
   */
  getBatch(hashes: Array<string>): Array<CachedResult | undefined | null>
  put(hash: string, terminalOutput: string, outputs: Array<string>, code: number): CachedOutputs
  /**
   * Restores and records a result fetched from a remote cache, returning
   * its terminal output as stored for replay. Returns `None`, discarding
   * the artifact, when its outputs hold a link that leaves the workspace.
   */
  applyRemoteCacheResults(hash: string, result: CachedResult, outputs?: Array<string> | undefined | null): string | null
  /**
   * Register terminal outputs that were written without a cache entry —
   * uncacheable tasks, and cacheable ones run with `--skip-nx-cache`.
   *
   * Without a row the file is invisible to `remove_old_cache_records`,
   * which only ever walks hashes it finds in the database, so these files
   * would accumulate forever. The row carries `is_cache_entry = FALSE` so it
   * can never be served as a cache hit.
   *
   * On conflict `accessed_at` always moves: the reads filter these rows out,
   * so they would otherwise age from the first write and be collected out
   * from under a task that is still being run daily. `size` moves only while
   * the row is still output-only (`NOT is_cache_entry`), so a task rerun with
   * a longer log stops undercounting against `maxCacheSize`. `is_cache_entry`
   * is never touched, and a row that already has artifacts keeps the size
   * `put` recorded, so a rewrite can neither demote a real entry nor replace
   * its whole-entry size with the terminal output's.
   */
  recordTerminalOutputs(records: Array<TerminalOutputRecord>): void
  getTaskOutputsPath(hash: string): string
  /**
   * Keeps `hashes` out of size eviction by every cache on this db until
   * `holder` unpins them or the pin is a day old, so a remote cache upload
   * reading `<cacheDir>/<hash>` does not lose it midway. Pinning again
   * renews the pin.
   */
  pin(hashes: Array<string>, holder: string): void
  unpin(hashes: Array<string>, holder: string): void
  getCacheSize(): number
  /**
   * Restores `outputs`. Returns each file written, stamped as it is now,
   * when those are all the output files the workspace now holds: every
   * output a path, and each one that exists replaced from the cache. A
   * glob or a negation can leave other matching files in place.
   */
  copyFilesFromCache(cachedResult: CachedResult, outputs: Array<string>): Array<OutputFile> | null
  removeOldCacheRecords(): void
  checkCacheFsInSync(): boolean
}

export declare class NxConsolePreferences {
  constructor(homeDir: string)
  getAutoInstallPreference(): boolean | null
  setAutoInstallPreference(autoInstall: boolean): void
}

export declare class NxPluginCapabilities {
  constructor(db: ExternalObject<NxDbConnection>)
  record(computedAt: number, capabilities: Array<CachedPluginCapabilities>): void
  /**
   * The capabilities recorded with the graph computed at `computed_at`, or
   * null when what is recorded belongs to another build or nothing is.
   */
  get(computedAt: number): Array<CachedPluginCapabilities> | null
}

export declare class NxTaskHistory {
  constructor(db: ExternalObject<NxDbConnection>)
  recordTaskRuns(taskRuns: Array<TaskRun>): void
  getFlakyTasks(hashes: Array<string>): Array<string>
  getEstimatedTaskTimings(targets: Array<TaskTarget>): Record<string, number>
}

export declare class PluginCache {
  constructor(db: ExternalObject<NxDbConnection>)
  /**
   * The slot's entries `workspace_root` may use: those it has used first,
   * then the most recently used.
   */
  candidates(slot: string, workspaceRoot: string): Array<PluginCacheCandidate>
  record(id: string, workspaceRoot: string): PluginCacheRecord | null
  result(id: string): string | null
  /** Notes that `workspace_root` used the entry, with the stats it took on. */
  markUsed(id: string, workspaceRoot: string, stats?: string | undefined | null): void
  baseline(slot: string, workspaceRoot: string): PluginCacheBaseline | null
  /** Stores an entry and makes it the checkout's baseline. */
  store(entry: NewPluginCacheEntry): void
  /** Drops the checkout's baseline. The slot's entries still hold. */
  forgetBaseline(slot: string, workspaceRoot: string): void
}

/**
 * Retries a probe until it passes, the timeout elapses or `cancel` is called.
 * A failing attempt is never an error.
 */
export declare class ReadinessProbe {
  constructor(config: ReadinessProbeConfig, cwd: string)
  /** False once the timeout elapses or `cancel` is called. */
  wait(): Promise<boolean>
  cancel(): void
}

export declare class RepoKeys {
  constructor(db: ExternalObject<NxDbConnection>)
  /**
   * The key stored for `workspace_root`, if it was derived from the same
   * `fingerprint`.
   */
  get(workspaceRoot: string, fingerprint: string): StoredRepoKey | null
  record(workspaceRoot: string, fingerprint: string, repoKey?: string | undefined | null): void
}

export declare class RunningTask {
  getResults(): Promise<{ code: number; terminalOutput: string }>
  onExit(cb: (code: number, terminalOutput: string) => void): void
  onOutput(cb: (output: string, isCommandHeader?: boolean) => void): void
  kill(signal?: NodeJS.Signals | number): Promise<undefined>
  /** Another Nx process runs it, so disposal does not wait for its exit */
  get shared(): boolean
}
export type JsRunningTask = RunningTask

export declare class RunningTasksService {
  constructor(db: ExternalObject<NxDbConnection>)
  getRunningTasks(ids: Array<string>): Array<string>
  addRunningTask(taskId: string): void
  /**
   * Release this process's claim on a task and its readiness. A row another
   * process has since taken over is left in place.
   */
  removeRunningTask(taskId: string): void
  /**
   * No-op unless this process holds the task's claim, so a late or displaced
   * probe result cannot overwrite the current owner's verdict. `url` is the
   * address the task reported, written with its status so a reader never
   * sees one without the other.
   */
  setTaskReadiness(taskId: string, status: TaskReadiness, url?: string | undefined | null): void
  /** `None` when the task is not running. */
  getTaskReadiness(taskId: string): TaskReadiness | null
  /** The address a running task reported with its readiness, if any. */
  getTaskReadyUrl(taskId: string): string | null
}

export declare class RustPseudoTerminal {
  constructor()
  runCommand(command: string, commandDir?: string | undefined | null, jsEnv?: Record<string, string> | undefined | null, execArgv?: Array<string> | undefined | null, quiet?: boolean | undefined | null, tty?: boolean | undefined | null, commandLabel?: string | undefined | null): ChildProcess
  /**
   * This allows us to run a pseudoterminal with a fake node ipc channel
   * this makes it possible to be backwards compatible with the old implementation
   */
  fork(id: string, forkScript: string, pseudoIpcPath: string, commandDir: string | undefined | null, jsEnv: Record<string, string> | undefined | null, execArgv: Array<string> | undefined | null, quiet: boolean, commandLabel?: string | undefined | null): ChildProcess
  /**
   * Release the pty master and slave file descriptors. Idempotent, and a
   * no-op while a command is still running.
   */
  shutdown(): void
}

export declare class TaskDetails {
  constructor(db: ExternalObject<NxDbConnection>)
  recordTaskDetails(tasks: Array<HashedTask>): void
}

/** Shares its state, caches included, with clones such as the native orchestrator's */
export declare class TaskHasher {
  constructor(workspaceRoot: string, projectGraph: ExternalObject<HashingProjectGraph>, projectFileMap: ExternalObject<Record<string, Array<FileData>>>, allWorkspaceFiles: ExternalObject<Array<FileData>>, tsConfig: Buffer, tsConfigPaths: Record<string, Array<string>>, rootTsconfigPath: string | undefined | null, options: HasherOptions | undefined | null, ignoredIndex: ExternalObject<IgnoredIndexReader>)
  /**
   * Hash each task's instructions using the env map keyed by `task.id`.
   * Every task in `hash_plans` must have an entry in `per_task_envs` —
   * a missing id surfaces as an error rather than silently hashing
   * against an empty env. Callers that want to hash all tasks against
   * the same env should build `per_task_envs` by keying that env under
   * every task id.
   */
  hashPlans(hashPlans: ExternalObject<Record<string, Array<HashInstruction>>>, perTaskEnvs: Record<string, Record<string, string>>, cwd: string, collectTaskInputs?: boolean | undefined | null): Record<string, HashDetails>
  /**
   * Like `hash_plans`, but only for the plans the planner did not defer
   * (`HashPlans::deferred`: a task that reads another task's outputs, or a
   * disk-backed fileset whose directory contains, or sits inside, an
   * upstream task's output, or one that hashes its absolute cwd). The rest
   * are left out and hash where they run; their ids are absent from the
   * result and need no entry in `per_task_envs`.
   */
  hashPlansUpfront(hashPlans: ExternalObject<Record<string, Array<HashInstruction>>>, perTaskEnvs: Record<string, Record<string, string>>, cwd: string, collectTaskInputs?: boolean | undefined | null): Record<string, HashDetails>
  /**
   * Hashes `task_ids` from plans built earlier, so a task the up-front batch
   * deferred needs no second planning pass. Ids without a plan are absent
   * from the result.
   */
  hashPlansFor(hashPlans: ExternalObject<Record<string, Array<HashInstruction>>>, taskIds: Array<string>, perTaskEnvs: Record<string, Record<string, string>>, cwd: string, collectTaskInputs?: boolean | undefined | null): Record<string, HashDetails>
  /**
   * `hashPlansFor`, with each task that failed to plan or hash in `errors`
   * instead of failing the rest
   */
  hashPlansSettled(hashPlans: ExternalObject<Record<string, Array<HashInstruction>>>, taskIds: Array<string>, perTaskEnvs: Record<string, Record<string, string>>, cwd: string, collectTaskInputs?: boolean | undefined | null): { hashes: Record<string, HashDetails>, errors: Record<string, string> }
}

/**
 * Tracks which tasks each Nx process in a nested process tree is running, so
 * that a task which re-invokes itself can be reported instead of looping
 * forever.
 *
 * Every process in the tree shares a `root_pid`, but sharing a root does not
 * imply a parent/child relationship: sibling Nx processes are common and
 * legitimate (N atomized e2e specs each spawning the same `serve-static` web
 * server, or two parallel tasks that each shell out to `nx run lib:build`).
 * Only an invocation belonging to an actual *ancestor* of this process is a
 * loop, so the check is scoped to `ancestor_pids` rather than to the whole
 * tree.
 */
export declare class TaskInvocationTracker {
  constructor(db: ExternalObject<NxDbConnection>, rootPid: number, ancestorPids: Array<number>)
  /**
   * Register a task as invoked by the process identified by `pid`.
   *
   * Returns the invocation chain when an ancestor process is already running
   * this task, which is a genuine loop. The chain lists every task invoked
   * along the ancestry path, outermost first. Returns `null` when the task
   * was registered, including when a *sibling* process is already running it.
   *
   * An ancestor running this task with the *same* overrides is a loop
   * immediately. An ancestor running it with different overrides is allowed
   * up to `MAX_ANCESTOR_INVOCATIONS_PER_TASK`, which lets a terminating
   * `app:build -> app:build --flag` chain through while still bounding a
   * recursion whose forwarded arguments grow on every hop.
   */
  registerTask(pid: number, taskId: string, overridesHash: string): Array<InvocationRecord> | null
  /**
   * Remove a task invocation record after the task completes. Scoped to the
   * registering process so that a sibling finishing the same task does not
   * drop this process's record.
   */
  unregisterTask(pid: number, taskId: string): void
  /** Clean up stale invocations older than 1 day (handles PID recycling). */
  cleanupStale(): void
}

/** What Nx Cloud's client reads from `nx/src/tasks-runner/task-io-service` */
export declare class TaskIOService {
  subscribeToTaskPids(callback: (update: TaskPidUpdate) => void): void
  subscribeToTaskInputs(callback: (info: TaskInputInfo) => void): void
  subscribeToTaskOutputs(callback: (update: TaskOutputsUpdate) => void): void
}
export type TaskIoService = TaskIOService

export declare class TaskOrchestrator {
  constructor(graph: ExternalObject<TaskGraph>, projectGraph: ExternalObject<HashingProjectGraph>, statics: Array<TaskStatic>, options: OrchestratorOptions, hasher: TaskHasher | undefined | null, planner: HashPlanner | undefined | null, ultracacheConfigurations: UltracacheConfigurations | undefined | null, daemon: NativeDaemonClient | undefined | null, daemonHashing: DaemonHashing | undefined | null, host: (call: HostCall) => Promise<any>, tuiSummary?: TuiSummary | undefined | null, tuiDone?: () => void)
  /** Nx Cloud's latest message, for the TUI to show */
  setCloudMessage(message: string): void
  /** Starts and ends the TUI's command, for a run that failed before it started one */
  endTui(threadCount: number, summary?: PerformanceSummaryPayload | undefined | null): void
  init(): Promise<undefined>
  /**
   * `run()` between JS's `startCommand` and `endCommand`, after which the
   * Rust life cycles end
   */
  run(): Promise<RunOutcome>
  /** `PerformanceAnalysis.summary()` from the Rust life cycles */
  performanceSummary(env: PerformanceEnv): PerformanceSummary | null
  /** Stops the run; resolves once cleanup has run */
  stop(): Promise<undefined>
  processTasks(taskIds: Array<string>): Promise<undefined>
  resolveCachedTasks(doNotSkipCache: boolean, taskIds: Array<string>, groupId: number): Promise<Array<OrchestratorTaskResult>>
  runTaskDirectly(doNotSkipCache: boolean, taskId: string, groupId: number): Promise<OrchestratorTaskResult>
  /** The next batch the schedule holds, if any */
  nextBatch(): ScheduledBatch | null
  applyFromCacheOrRunBatch(doNotSkipCache: boolean, batchId: string, groupId: number): Promise<Array<OrchestratorTaskResult>>
  /** Resolves to the task's `RunningTask` once it started, or did not */
  startContinuousTask(taskId: string, groupId: number): Promise<RunningTask>
  /**
   * Resolves once the exit of a continuous task this thread started or
   * watches is handled, and no command it left runs
   */
  continuousTaskExitHandled(taskId: string): Promise<undefined>
  /** Removes this process's claims on the run's continuous tasks' rows */
  releaseContinuousRows(): void
  /** Kills the children this orchestrator spawned, for a process exit hook */
  killSpawnedProcesses(): void
  /**
   * Kills the forks and batch workers still running, as JS's `dispose`
   * does, and ends the orchestrator thread once no shared task is watched
   * and no child is read; calls still in flight then are cancelled and reject
   */
  dispose(): void
}

export declare class TerminalOutput {
  /** What `startCommand` writes; JS calls it once its own writes are out */
  writeStart(columns?: number | undefined | null): void
  /** What `endCommand` writes; JS calls it once its own writes are out */
  writeEnd(columns?: number | undefined | null): void
  endTasks(results: Array<OutputResult>): void
  printTaskTerminalOutput(task: OutputTask, status: string, output?: string | undefined | null): void
  setCloudLink(label: string, url: string): void
  batchOutputAvailable(batchId: string, path: string): void
}

export declare class TuiSummary {
  startTasks(tasks: Array<OutputTask>): void
  appendTaskOutput(taskId: string, output: string): void
  printTaskTerminalOutput(task: OutputTask, status: string, output?: string | undefined | null): void
  /** Only stopped and skipped tasks change the summary */
  setTaskStatus(taskId: string, status: TaskStatus): void
  endTasks(results: Array<OutputResult>): void
  batchOutputAvailable(batchId: string, path: string): void
  endCommand(): void
  /** `targets` is `formatTargetsAndProjects`' text */
  printSummary(targets: string, columns?: number | undefined | null): void
}

/**
 * One pinned version of a commit's configurations. Reads and caches only the
 * requested tasks, their distinct input lists, and the globs those lists use.
 */
export declare class UltracacheConfigurations {
  get commit(): string
  get resolution(): UltracacheConfigurationResolution
}

/** The workspace database's Ultracache configurations, pinned by commit and fetch time. */
export declare class UltracacheConfigurationStore {
  constructor(db: ExternalObject<NxDbConnection>)
  /** Compatibility with consumers of the original native JSON importer. */
  import(options: UltracacheConfigurationImportOptions): UltracacheConfigurations
  /** Imports the older Cloud API one JS property at a time. */
  importEntries(requestedCommit: string, configurations: Readonly<Record<string, { commit: string; inputs: readonly string[]; includeUnstableFiles?: boolean }>>): UltracacheConfigurations
  /**
   * Verifies and imports the immutable manifest and its referenced objects,
   * unless `get` already returns the set this manifest stored.
   */
  importFiles(requestedCommit: string, manifestPath: string, filesDirectory: string): UltracacheConfigurations
  /**
   * The newest stored set for this commit, reading only its summary. A set
   * in the second half of its retention is not returned, so a run that
   * starts from this has the other half before a publish deletes its set.
   */
  get(commit: string): UltracacheConfigurations | null
  /** The exact version handed to the worker by its coordinator. */
  getVersion(commit: string, fetchedAt: number): UltracacheConfigurations | null
}

export declare class WorkspaceContext {
  /**
   * Sets up the graph engine. Plugin hosts start on the first build; the
   * environment they read is captured here, on the JS thread.
   */
  configureProjectGraph(readInputs: () => Promise<import('../project-graph/build-project-graph-native').NativeProjectGraphBuildInput>, resolvePlugins: (resolution: { plugins: import('../config/nx-json').PluginConfiguration[]; projects: Record<string, import('../config/workspace-json-project-json').ProjectConfiguration> | null }) => Promise<ResolvedPlugin[]>, resolveExecutors: (lookup: { executors: string[]; projects: Record<string, import('../config/workspace-json-project-json').ProjectConfiguration> }) => Promise<Record<string, boolean>>, onLog?: (log: PluginWorkerLog) => void, onOutput?: (output: PluginWorkerOutput) => void, onSpawned?: (worker: SpawnedPluginWorker) => void): void
  /**
   * Builds the graph from this context's files, updating the last build
   * without errors from the files changed since. A context's first build
   * reads the file map cache at `fileMapCachePath`, when given;
   * `onPluginsReady` hears which plugins the build runs before any hook
   * does, and `onHookSettled` each hook's end.
   */
  buildProjectGraph(fileMapCachePath?: string | undefined | null, onPluginsReady?: (plugins: GraphPluginInfo[]) => void, onHookSettled?: (settled: GraphHookSettled) => void): Promise<NativeProjectGraphBuild>
  /**
   * Rebuilds the graph whenever this context's files change, reporting
   * each change and each rebuild to `onStatus`. The first build reads the
   * file map cache at `fileMapCachePath`, when given.
   */
  watchProjectGraph(fileMapCachePath: string | undefined | null, onStatus: (status: ProjectGraphStatus) => void): void
  /**
   * The watched graph for the files as of now, once it is rebuilt; without
   * its build when that is `knownRevision`.
   */
  projectGraph(knownRevision?: number | undefined | null): Promise<ProjectGraphRevision>
  /**
   * The generation of the files the watched graph is being built for:
   * bumped by every change, and reached by `projectGraph`.
   */
  projectGraphGeneration(): number
  /**
   * Marks the watched graph stale for a change outside the files, such as
   * the environment plugins run in.
   */
  invalidateProjectGraph(): void
  /** Stops the engine's recompute and plugin workers. */
  disposeProjectGraph(): void
  /**
   * No disk-backed walk enters the workspace data directory or the Nx
   * cache directory, given as absolute paths.
   */
  constructor(workspaceRoot: string, workspaceDataDirectory: string, cacheDirectory?: string | WorkspaceContextOptions | undefined | null, options?: WorkspaceContextOptions | undefined | null)
  /**
   * Loads the files the last walk recorded instead of walking. For a
   * process whose host already walked, such as a plugin worker.
   */
  static fromArchive(workspaceRoot: string, workspaceDataDirectory: string, cacheDirectory?: string | WorkspaceContextOptions | undefined | null, options?: WorkspaceContextOptions | undefined | null): WorkspaceContext
  get workspaceRoot(): string
  /**
   * Bumped once per applied batch that changed anything. Equal values
   * mean equal files, so a consumer that remembers the value it computed
   * from can skip recomputing.
   */
  changeSeq(): number
  /**
   * Walks the workspace again into this context, so it and the archive
   * include writes made since the last walk. Does nothing while a walk is
   * in progress. Await `ready()` before reading. What the walk finds
   * changed goes to the subscriber.
   *
   * For a graph built without the daemon, where nothing watches: see
   * `refreshWorkspaceContext`, called by
   * `buildProjectGraphAndSourceMapsWithoutDaemon`.
   */
  refresh(): boolean
  /**
   * Resolves once the files behind this context exist. The readers below
   * block the calling thread until they do; awaiting this first keeps a
   * plugin host responsive while its workers are connecting.
   */
  ready(): Promise<void>
  /** On wasm the files are gathered when the context is constructed. */
  ready(): void
  getWorkspaceFiles(projectRootMap: Record<string, string>): NxWorkspaceFiles
  glob(globs: Array<string>, exclude?: Array<string> | undefined | null): Array<string>
  /**
   * Performs multiple glob pattern matches against workspace files in parallel
   * @returns An array of arrays, where each inner array contains the file paths
   * that matched the corresponding glob pattern in the input. The outer array maintains the same order
   * as the input globs.
   */
  multiGlob(globs: Array<string>, exclude?: Array<string> | undefined | null): Array<Array<string>>
  /**
   * The files each plugin's `createNodes` pattern, `include` and `exclude`
   * select, one list per plugin in input order.
   */
  globPluginFiles(plugins: Array<PluginGlobs>): Array<Array<string>>
  hashFilesMatchingGlobs(globGroups: Array<Array<string>>): Array<string>
  hashFilesMatchingGlob(globs: Array<string>, exclude?: Array<string> | undefined | null): string
  /**
   * Applies changes a caller learned of on its own. Waits through a walk in
   * progress so the answer reflects them. Returns what really changed; the
   * batch is not published to subscribers, only told to the observer.
   */
  incrementalUpdate(updatedFiles: Array<string>, deletedFiles: Array<string>): ChangeBatch
  updateProjectFiles(projectRootMappings: Record<string, string>, projectFiles: ExternalObject<Record<string, Array<FileData>>>, globalFiles: ExternalObject<Array<FileData>>, updatedFiles: Record<string, string>, deletedFiles: Array<string>): UpdatedWorkspaceFiles
  allFileData(): Array<FileData>
  /**
   * Recover from dropped watch events: re-walk, and report what changed
   * against the files this context was holding. The fresh files are
   * adopted, so the caller only has to feed the returned changes through
   * its normal recomputation path; subscribers do not see them.
   */
  rescanAndDiff(): ChangeBatch
  /**
   * The subset of `paths` the file map holds: what the watch tracks, with
   * the ignore rules applied. A path it does not hold is gitignored, gone,
   * or not yet reported. Applies what the watch delivered first, as every
   * other read of the files does, so a write already reported counts.
   */
  trackedFiles(paths: Array<string>): Array<string>
  /**
   * Remembers each task's outputs, as given or else as they are on disk
   * now, so `outputs_unchanged` can tell whether they still are.
   */
  recordOutputs(entries: Array<TaskOutputs>): void
  /** Whether each task's outputs are still as last recorded for its hash. */
  outputsUnchanged(entries: Array<TaskOutputs>): Array<boolean>
  /**
   * The files an `includeIgnored` fileset group matches on disk, sorted,
   * skipping what this context's index skips. Given the workspace's
   * project roots, an entry skips projects nested below the one it reads
   * from, as hashing does.
   */
  expandFilesInput(globs: Array<string>, projectRoots?: Array<string> | undefined | null): Array<string>
  getFilesInDirectory(directory: string): Array<string>
  /**
   * Subscribes to the context's changes: the callback is called whenever
   * something was applied or delivered, with everything not yet taken by
   * it or by `settle`. Replaces any earlier subscriber.
   */
  onChanges(callback: (err: Error | null, batch: ChangeBatch | null) => void): void
  /**
   * Subscribes to every event the watch delivers, whether or not it
   * concerns the files: writes under ignored directories included, and
   * the `rescan` marker when the kernel dropped events. Replaces any
   * earlier subscriber. Batches applied to the files are `onChanges`.
   */
  onWatchEvents(callback: (err: Error | null, events: WatchEvent[] | null) => void): void
  /**
   * Applies everything the watch has delivered, waiting out the kernel hop,
   * then takes every change applied and not yet taken, one entry per path
   * at its latest state. The change subscriber takes from the same place,
   * so no change is handed out twice.
   */
  settle(): ChangeBatch
  /**
   * Takes every change applied and not yet taken, without waiting for the
   * watch: for a caller that just applied changes itself, through
   * `incrementalUpdate` or `rescanAndDiff`.
   */
  takeAppliedChanges(): ChangeBatch
  /**
   * Stops the watcher and forgets the subscribers. The files stay as they
   * were; reads no longer pull anything in.
   */
  stopWatching(): void
}

export interface AffectedOptions {
  /**
   * `createNodes` globs of every loaded plugin. Resolved in TypeScript because
   * `getPlugins` is async and spawns plugin workers.
   */
  projectGlobPatterns: Array<string>
  projectDeletionAffectsAllProjects: boolean
  workspaceRoot: string
}

/**
 * Why the change reached each task. Covers every task it reached, not just
 * the selection, so a reason naming a producer can be looked up too.
 */
export interface AffectedTaskExplanation {
  /**
   * The reached tasks the change touched directly, sorted: a matched input,
   * or always touched. Every other reached task was carried through outputs.
   */
  touched: Array<string>
  /** Consumer -> the reached producers whose outputs it reads. */
  producersOf: Record<string, Array<string>>
  /** Changed project configs no longer on disk. Every task was seeded for them. */
  deletedProjectConfigs: Array<string>
  /**
   * What each matching plan instruction matched. Shared rather than copied
   * per task: one lib's fileset can be in the plan of every dependent.
   */
  inputMatches: Array<TaskInputMatches>
  /** Per reached task, the indexes of the matches above that its plan holds. */
  taskInputMatches: Record<string, Array<number>>
}

export declare function affectedTasks(projectGraph: ExternalObject<HashingProjectGraph>, hashPlans: ExternalObject<Record<string, Array<HashInstruction>>>, taskGraph: TaskGraph, changedFiles: Array<string>, options: AffectedTasksOptions, projectFiles?: ExternalObject<Record<string, Array<FileData>>> | undefined | null): AffectedTaskSelection

export interface AffectedTaskSelection {
  /** Every affected task, sorted. */
  affected: Array<string>
  /** `affected` plus everything it depends on, sorted: what a run keeps. */
  required: Array<string>
  /** Why the change reached each task. Only when `explain` was asked for. */
  explanation?: AffectedTaskExplanation
}

export interface AffectedTasksOptions {
  /**
   * `createNodes` globs of every loaded plugin. Resolved in TypeScript because
   * `getPlugins` is async and spawns plugin workers.
   */
  projectGlobPatterns: Array<string>
  workspaceRoot: string
  /**
   * Tasks touched whatever their plan says: those of projects a dependency
   * change names outright (`projectsAffectedByDependencyUpdates`, or a
   * workspace project the root package.json depends on), and those whose
   * executor hashes outside its plan. Ids not in the task graph are ignored.
   */
  alwaysTouchedTaskIds: Array<string>
  /**
   * External node names whose version or integrity moved. A plan carries them
   * as `External(name)`, so a package is matched the way a path is.
   */
  changedExternals: Array<string>
  /**
   * Ecosystems whose manifest changed without the change being pinnable to
   * packages, `npm` for a lock file. Every node of that type counts as
   * moved, and a node of any other type does not: a pnpm lock file cannot
   * have moved a Maven artifact.
   */
  changedExternalTypes: Array<string>
  /**
   * Projects `--exclude` names. Their tasks are dropped from the selection
   * after the walk, so they still carry a change to the tasks reading them.
   */
  excludedProjects: Array<string>
  /**
   * The targets the command asked for. The graph also holds what they depend
   * on, which carries a change but is only ever run as a dependency.
   */
  targets: Array<string>
  /**
   * Where a field-filtered JSON input's file is read at both ends of the diff.
   * Unset, as for `--files`, such a file counts as changed whole.
   */
  revisions?: FileRevisions
  /**
   * The runner's `selectivelyHashTsConfig`: a task hashes only its own
   * project's tsconfig `paths` entries, rather than none.
   */
  selectivelyHashTsConfig: boolean
  /** Whether to return why each task was reached, for `--explain`. */
  explain: boolean
  /**
   * Whether each changed file was added, edited or deleted, keyed by its
   * path as in the changed files. Unset when the files were named rather
   * than diffed (`--files`, `--stdin`): the folder-state check then guesses.
   */
  changedFileStatuses?: Record<string, 'added' | 'modified' | 'deleted'>
}

export interface AgentStatusInfo {
  name: string
  displayName: string
}

export interface BatchInfo {
  executorName: string
  taskIds: Array<string>
}

export declare const enum BatchStatus {
  Running = 'Running',
  Success = 'Success',
  Failure = 'Failure',
}

/**
 * Builds the project graph from the plugins up: createNodes, merging
 * project configurations, workspace files and assembly, with every plugin
 * hosted by the Rust plugin host. `hosts[i]` serves `plugins[i]`.
 */
export declare function buildProjectGraphNative(input: import('../project-graph/build-project-graph-native').NativeProjectGraphBuildInput, context: WorkspaceContext, hosts: Array<NativePluginWorkerHost | undefined | null>, plugins: Array<NativeGraphPlugin>, prefetches: Array<NativeCreateNodesPrefetch | undefined | null>, previous: ExternalObject<NativeGraphState> | null, changes: NativeFileChanges | undefined | null, previousCache: ExternalObject<NativeFileMapCache> | null, resolveExecutors: (lookup: { executors: string[]; projects: Record<string, import('../config/workspace-json-project-json').ProjectConfiguration> }) => Promise<Record<string, boolean>>, onHookSettled?: (settled: GraphHookSettled) => void): Promise<NativeProjectGraphBuild>

/** What `put` copied into the cache. */
export interface CachedOutputs {
  /** The output entries that exist, as `expand_outputs` finds them. */
  expandedOutputs: Array<string>
  /** Each file copied, stamped as it is in the workspace. */
  files: Array<OutputFile>
  /**
   * Outputs that exist only through a linked directory. When there are
   * any, nothing is stored and the task is not cached.
   */
  outputsBelowALink: Array<string>
}

export interface CachedPluginCapabilities {
  createNodesPattern?: string
  hasCreateDependencies: boolean
  hasCreateMetadata: boolean
  hasPreTasksExecution: boolean
  hasPostTasksExecution: boolean
}

export interface CachedResult {
  code: number
  terminalOutput?: string
  outputsPath: string
  size?: number
}

/**
 * Cache hits vs total; present only when there was a cache outcome. A bypassed
 * cache is signalled separately by `cache_skipped`.
 */
export interface CacheStat {
  hits: number
  total: number
}

export declare function canInstallNxConsole(): Promise<boolean>

export declare function canInstallNxConsoleForEditor(editor: SupportedEditor): Promise<boolean>

/**
 * What one application of changes did to the files. `seq` is the context's
 * change sequence afterwards; it is unchanged, and the lists empty, when
 * nothing the batch reported was really different. A path can reach a
 * consumer in more than one batch (see `settle`): the one with the higher
 * `seq` holds its later state.
 */
export interface ChangeBatch {
  seq: number
  createdFiles: Array<FileData>
  updatedFiles: Array<FileData>
  deletedFiles: Array<string>
}

export interface ChangedFile {
  path: string
  type: 'create' | 'update' | 'delete'
}

/** How git saw a changed file between the two ends of the diff. */
export declare const enum ChangedFileStatus {
  Added = 'added',
  Modified = 'modified',
  Deleted = 'deleted',
}

export declare function closeDbConnection(connection: ExternalObject<NxDbConnection>): void

/**
 * Closes every connection `getDbConnection` opened; SQLite checkpoints the WAL
 * when the last connection to a file closes
 */
export declare function closeDbConnections(): void

/** What the life cycles' `endCommand` wrote and found */
export interface CommandEnd {
  writes: Array<LifeCycleWrite>
  /** Set once the telemetry life cycle's turn comes */
  telemetry?: TaskCounts
  /** The flaky tasks' targets, once the history's turn comes */
  flakyTasks?: Array<string>
}

export interface ConfigureAiAgentsStatusResponse {
  fullyConfiguredAgents: Array<AgentStatusInfo>
  outdatedAgents: Array<AgentStatusInfo>
  partiallyConfiguredAgents: Array<AgentStatusInfo>
  nonConfiguredAgents: Array<AgentStatusInfo>
}

export declare function connectToNxDb(cacheDir: string, dbName?: string | undefined | null): ExternalObject<NxDbConnection>

/** What a JS handle to a continuous task hears: a chunk of output, or its exit */
export interface ContinuousEvent {
  output?: string
  isCommandHeader?: boolean
  exit?: ContinuousExit
}

export interface ContinuousExit {
  code: number
  terminalOutput: string
}

export declare function copy(src: string, dest: string): number

export interface CreateDependenciesPayload {
  context: import('../project-graph/plugins/public-api').CreateDependenciesContext
}

export interface CreateMetadataPayload {
  graph: import('../config/project-graph').ProjectGraph
  context: import('../project-graph/plugins/public-api').CreateMetadataContext
}

export interface CreateNodesPayload {
  configFiles: Array<string>
  context: import('../project-graph/plugins/public-api').CreateNodesContext
}

/** The renderer a run's output style needs */
export declare function createOutput(settings: OutputSettings): TerminalOutput | DynamicOutput | TuiSummary
/**
 * A core plugin's createNodes, for JS callers. Unknown plugins answer
 * nothing.
 */
export declare function createNodesWithNativeCorePlugin(plugin: string, configFiles: Array<string>, workspaceRoot: string, nxJson: import('../config/nx-json').NxJsonConfiguration, packageJson: import('../project-graph/plugins/native-core-plugins').PackageJsonEnvironment): NativeCorePluginOutcome

/** `daemon_env` over `process.env`. */
export declare function daemonEnv(env: NodeJS.ProcessEnv): Record<string, string>

/** The fields every message carries beside its `type`. */
export interface DaemonEnvelope {
  /**
   * The sender's workspace root. The daemon refuses a message from another
   * workspace; an unstamped message is accepted.
   */
  workspaceRoot?: string
  /** The client environment, sent on a client's first message. */
  env?: Record<string, string>
}

/**
 * Why a native daemon client call failed. The TS client rebuilds the error
 * it would have thrown from this code.
 */
export declare const enum DaemonErrorCode {
  DaemonNotRunning = 'DAEMON_NOT_RUNNING',
  DaemonVersionMismatch = 'DAEMON_VERSION_MISMATCH',
  DaemonModeMismatch = 'DAEMON_MODE_MISMATCH',
  DaemonConnectPermissionDenied = 'DAEMON_CONNECT_PERMISSION_DENIED',
  DaemonConnectNotFound = 'DAEMON_CONNECT_NOT_FOUND',
  DaemonConnectRefused = 'DAEMON_CONNECT_REFUSED',
  DaemonConnectReset = 'DAEMON_CONNECT_RESET',
  DaemonConnectFailed = 'DAEMON_CONNECT_FAILED',
  DaemonConnectionClosed = 'DAEMON_CONNECTION_CLOSED',
  DaemonFraming = 'DAEMON_FRAMING',
  DaemonDeserialize = 'DAEMON_DESERIALIZE',
  DaemonError = 'DAEMON_ERROR',
  DaemonTimeout = 'DAEMON_TIMEOUT',
  DaemonStartRefusedBind = 'DAEMON_START_REFUSED_BIND',
  DaemonStartFailed = 'DAEMON_START_FAILED',
  DaemonPluginWorkerCannotStart = 'DAEMON_PLUGIN_WORKER_CANNOT_START',
  DaemonPluginConnectionLost = 'DAEMON_PLUGIN_CONNECTION_LOST',
  DaemonRegistrationFailed = 'DAEMON_REGISTRATION_FAILED',
  DaemonIo = 'DAEMON_IO',
  DaemonJson = 'DAEMON_JSON',
  DaemonCallback = 'DAEMON_CALLBACK',
}

/** The fields of the error a failed native daemon client call rejects with. */
export interface DaemonErrorDetails {
  code: DaemonErrorCode
  message: string
  /** The socket a connect failure was about. */
  socketPath?: string
  /** The OS error behind a connect failure. */
  detail?: string
  /** The end of a response that could not be read. */
  tail?: string
  /** The error the daemon answered with. */
  daemonError?: unknown
}

/** What every daemon hashing request sends, as `DaemonBasedTaskHasher` would */
export interface DaemonHashing {
  runnerOptions: any
  /** `pruneTaskGraph(fullTaskGraph)` */
  taskGraph: TaskGraph
  ultracacheConfigurationsVersion?: UltracacheConfigurationVersion
}

/**
 * Messages the daemon pushes that do not answer a request, discriminated by
 * `type`.
 */
export type DaemonPush =
  | { type: 'UPDATE_PROGRESS_MESSAGE'; message: string }
  | { type: 'EMIT_LOG'; level: 'log' | 'warn' | 'error'; message: string }
  | { type: 'FILE_WATCHER_REGISTERED'; registrationId: string }
  | { type: 'FILE_WATCHER_REGISTRATION_FAILED'; registrationId: string; message: string }

/** Every message a client sends the daemon, discriminated by `type`. */
export type DaemonRequest =
  | { type: 'PING' }
  | { type: 'REQUEST_PROJECT_GRAPH' }
  | { type: 'REQUEST_SHUTDOWN' }
  | { type: 'FORCE_SHUTDOWN' }
  | { type: 'HASH_TASKS'; runnerOptions: any; taskEnvs: SharedTaskEnvs; tasks: import('../config/task-graph').Task[]; taskGraph: import('../config/task-graph').TaskGraph; cwd: string; collectInputs?: boolean; ultracacheConfigurationsVersion?: UltracacheConfigurationVersion }
  | { type: 'HASH_TASKS_UPFRONT'; runnerOptions: any; taskEnvs: SharedTaskEnvs; tasks: import('../config/task-graph').Task[]; taskGraph: import('../config/task-graph').TaskGraph; cwd: string; collectInputs?: boolean; ultracacheConfigurationsVersion?: UltracacheConfigurationVersion }
  | { type: 'HASH_TASKS_SETTLED'; runnerOptions: any; taskEnvs: SharedTaskEnvs; tasks: import('../config/task-graph').Task[]; taskGraph: import('../config/task-graph').TaskGraph; cwd: string; collectInputs?: boolean; ultracacheConfigurationsVersion?: UltracacheConfigurationVersion }
  | { type: 'PROCESS_IN_BACKGROUND'; requirePath: string; data?: any }
  | { type: 'RECORD_OUTPUTS_HASH_BATCH'; data: Array<TaskOutputs> }
  | { type: 'OUTPUTS_HASHES_MATCH_BATCH'; data: Array<TaskOutputs> }
  | { type: 'GLOB'; globs: Array<string>; exclude?: Array<string> }
  | { type: 'MULTI_GLOB'; globs: Array<string>; exclude?: Array<string> }
  | { type: 'GLOB_PLUGIN_FILES'; plugins: PluginGlobs[] }
  | { type: 'GET_CONTEXT_FILE_DATA' }
  | { type: 'GET_NX_WORKSPACE_FILES'; projectRootMap: Record<string, string> }
  | { type: 'GET_FILES_IN_DIRECTORY'; dir: string }
  | { type: 'EXPAND_FILES_INPUT'; globs: Array<string>; projectRoots: Array<string> }
  | { type: 'HASH_GLOB'; globs: Array<string>; exclude?: Array<string> }
  | { type: 'HASH_MULTI_GLOB'; globGroups: Array<Array<string>> }
  | { type: 'GET_FLAKY_TASKS'; hashes: Array<string> }
  | { type: 'GET_ESTIMATED_TASK_TIMINGS'; targets: Array<TaskTarget> }
  | { type: 'RECORD_TASK_RUNS'; taskRuns: TaskRun[] }
  | { type: 'GET_SYNC_GENERATOR_CHANGES'; generators: Array<string> }
  | { type: 'CLEAR_CACHED_SYNC_GENERATOR_CHANGES'; generators: Array<string> }
  | { type: 'GET_REGISTERED_SYNC_GENERATORS' }
  | { type: 'GET_PLUGIN_CAPABILITIES' }
  | { type: 'SELECT_AFFECTED_TASKS'; request: import('../project-graph/affected/affected-tasks').AffectedTasksRequest }
  | { type: 'UPDATE_WORKSPACE_CONTEXT'; createdFiles: Array<string>; updatedFiles: Array<string>; deletedFiles: Array<string> }
  | { type: 'PRE_TASKS_EXECUTION'; context: import('../project-graph/plugins').PreTasksExecutionContext }
  | { type: 'POST_TASKS_EXECUTION'; context: import('../project-graph/plugins/task-results-stub').MaybeStubbedPostTasksExecutionContext }
  | { type: 'SHOULD_RUN_POST_TASKS_EXECUTION' }
  | { type: 'GET_NX_CONSOLE_STATUS' }
  | { type: 'SET_NX_CONSOLE_PREFERENCE_AND_INSTALL'; preference: boolean }
  | { type: 'GET_CONFIGURE_AI_AGENTS_STATUS' }
  | { type: 'RESET_CONFIGURE_AI_AGENTS_STATUS' }
  | { type: 'REGISTER_FILE_WATCHER'; config: FileWatcherConfig; registrationId?: string }
  | { type: 'REGISTER_PROJECT_GRAPH_LISTENER' }

/**
 * The response to each request, keyed by request type. A test keeps the
 * keys in step with `DaemonRequest`.
 */
export interface DaemonResponses {
  PING: boolean
  REQUEST_PROJECT_GRAPH: { projectGraph: import('../config/project-graph').ProjectGraph, sourceMaps: import('../project-graph/utils/project-configuration/source-maps').ConfigurationSourceMaps }
  REQUEST_SHUTDOWN: void
  FORCE_SHUTDOWN: void
  HASH_TASKS: import('../hasher/task-hasher').Hash[]
  HASH_TASKS_UPFRONT: Record<string, import('../hasher/task-hasher').Hash>
  HASH_TASKS_SETTLED: Array<import('../hasher/task-hasher').Hash | { error: string }>
  PROCESS_IN_BACKGROUND: unknown
  RECORD_OUTPUTS_HASH_BATCH: void
  OUTPUTS_HASHES_MATCH_BATCH: Array<boolean>
  GLOB: Array<string>
  MULTI_GLOB: Array<Array<string>>
  GLOB_PLUGIN_FILES: Array<Array<string>>
  GET_CONTEXT_FILE_DATA: import('../config/project-graph').FileData[]
  GET_NX_WORKSPACE_FILES: NxWorkspaceFiles
  GET_FILES_IN_DIRECTORY: Array<string>
  EXPAND_FILES_INPUT: Array<string>
  HASH_GLOB: string
  HASH_MULTI_GLOB: Array<string>
  GET_FLAKY_TASKS: Array<string>
  GET_ESTIMATED_TASK_TIMINGS: Record<string, number>
  RECORD_TASK_RUNS: void
  GET_SYNC_GENERATOR_CHANGES: import('../utils/sync-generators').SyncGeneratorRunResult[]
  CLEAR_CACHED_SYNC_GENERATOR_CHANGES: import('../utils/sync-generators').FlushSyncGeneratorChangesResult
  GET_REGISTERED_SYNC_GENERATORS: RegisteredSyncGenerators
  GET_PLUGIN_CAPABILITIES: import('../project-graph/plugins/nx-plugin-capabilities').NxPluginCapabilities[]
  SELECT_AFFECTED_TASKS: SelectAffectedTasksResponse
  UPDATE_WORKSPACE_CONTEXT: void
  PRE_TASKS_EXECUTION: NodeJS.ProcessEnv[]
  POST_TASKS_EXECUTION: void
  SHOULD_RUN_POST_TASKS_EXECUTION: boolean
  GET_NX_CONSOLE_STATUS: NxConsoleStatusResponse
  SET_NX_CONSOLE_PREFERENCE_AND_INSTALL: SetNxConsolePreferenceAndInstallResponse
  GET_CONFIGURE_AI_AGENTS_STATUS: ConfigureAiAgentsStatusResponse
  RESET_CONFIGURE_AI_AGENTS_STATUS: ResetConfigureAiAgentsStatusResponse
  /**
   * The acknowledgement, when the registration asks for one. Changes then
   * arrive as pushes.
   */
  REGISTER_FILE_WATCHER: Extract<DaemonPush, { type: 'FILE_WATCHER_REGISTERED' | 'FILE_WATCHER_REGISTRATION_FAILED' }>
  /** Never answered; graph updates arrive as pushes. */
  REGISTER_PROJECT_GRAPH_LISTENER: never
}

/** `daemon_spawn_env` over `process.env`. */
export declare function daemonSpawnEnv(env: NodeJS.ProcessEnv): Record<string, string>

/**
 * Detects which AI agent is running and returns its name.
 * Returns None if no agent is detected or when running inside the Nx daemon.
 * Filtering against supported agents should be done on the TypeScript side.
 */
export declare function detectAiAgent(): string | null

/**
 * `jsonDiff(JSON.parse(lhs), JSON.parse(rhs))`, or `null` when either side is
 * not strict JSON, where `JSON.parse` would throw.
 */
export declare function diffJson(lhs: string, rhs: string): Array<JsonChange> | null

/**
 * Only the projects that own a changed file, one entry per file, in input
 * order. `nx release` version plans ignore implicit and config-derived touches.
 */
export declare function directlyTouchedProjects(projectGraph: ExternalObject<HashingProjectGraph>, touchedFiles: Array<string>): Array<string>

/** A log line that the daemon or a plugin worker sent this process to print. */
export interface EmitLog {
  level: 'log' | 'warn' | 'error'
  message: string
}

/** `output`'s `ensureLineStart`, decided where the queue is written */
export declare function ensureTerminalLineStart(): void

/**
 * Canonical event dimension and metric names for GA4.
 * TypeScript imports these from the native module instead of redefining the strings.
 */
export interface EventDimensions {
  command: string
  generatorName: string
  packageName: string
  packageVersion: string
  duration: string
  sampleRate: string
  taskCount: string
  projectCount: string
  cachedTaskCount: string
  cliSource: string
  interactive: string
  excludeAppliedMigrations: string
  include: string
  includeSource: string
  multiMajorChoice: string
  fetchMethod: string
  fetchFallbackReason: string
  createCommits: string
  agenticOutcome: string
  agentUsed: string
  errorName: string
  errorLocation: string
  migrationName: string
  promptChoice: string
  majorsCrossed: string
  migrationCount: string
  appliedCount: string
}

export declare const enum EventType {
  delete = 'delete',
  update = 'update',
  create = 'create',
  /**
   * The kernel dropped events (e.g. an inotify queue overflow); per-path
   * events cannot be trusted complete and consumers must re-walk.
   */
  rescan = 'rescan',
}

export interface ExecutionTimes {
  sinceStart: number
  sinceEnd: number
}

export declare function expandOutputs(directory: string, entries: Array<string>): Array<string>

export interface ExternalNode {
  /**
   * The ecosystem the node belongs to, `npm` for a package the JS lock-file
   * parsers found. Optional because a plugin may leave it unset.
   */
  type?: string
  packageName?: string
  version: string
  hash?: string
}

export interface FileData {
  file: string
  hash: string
}

export interface FileMap {
  projectFileMap: Record<string, Array<FileData>>
  nonProjectFiles: Array<FileData>
}

/**
 * Where a changed file's two versions are read: `base` from git, `head` from
 * git or, unset, the working tree.
 */
export interface FileRevisions {
  base: string
  head?: string
}

/** What a file watcher registration receives when files change. */
export interface FileWatcherChanges {
  changedProjects: Array<string>
  changedFiles: Array<ChangedFile>
}

export interface FileWatcherConfig {
  watchProjects: 'all' | string[]
  includeGlobalWorkspaceFiles?: boolean
  includeDependencies?: boolean
  allowPartialGraph?: boolean
  includeFiles?: Array<string>
  excludeFiles?: Array<string>
}

export declare function findImports(projectFileMap: Record<string, Array<string>>): Array<ImportResult>

/**
 * Flush all pending telemetry data
 * This should be called before process exit
 */
export declare function flushTelemetry(): void

/** Resolves once everything queued for the terminal is written */
export declare function flushTerminal(): Promise<void>

/**
 * Returns once everything queued for the terminal is written, or once its
 * reader stalls
 */
export declare function flushTerminalAtExit(): void

/**
 * The single duration formatter — used by the task list, terminal report, and TUI
 * popup. Exposed to JS as `formatDuration` so all three share one implementation.
 * 0 (or sub-millisecond) → "<1ms", then "470ms", "13.4s", "1m 30s".
 */
export declare function formatDuration(ms: number): string

export declare function getBinaryTarget(): string

export declare function getDbConnection(directory: string, dbName?: string | undefined | null): ExternalObject<NxDbConnection>

/**
 * A tenth of the filesystem that holds `cache_path`, asked of that one
 * filesystem through its nearest existing ancestor (the cache directory may
 * not exist yet). Listing every mounted disk instead costs, on macOS, IOKit
 * and CacheDelete round trips per mount on the thread that is about to run
 * tasks, and those stall while disk images attach or detach.
 */
export declare function getDefaultMaxCacheSize(cachePath: string): number

/** Returns the canonical event dimension names. */
export declare function getEventDimensions(): EventDimensions

/**
 * Batch version of get_files_for_outputs that processes multiple output
 * entries in parallel using Rayon. Each entry is a list of output paths
 * for a single task.
 */
export declare function getFilesForOutputsBatch(directory: string, entriesBatch: Array<Array<string>>): Array<Array<string>>

/**
 * The same list, for JavaScript callers that walk a tree rather than the
 * filesystem - `visitNotIgnoredFiles` - so both sides apply one baseline
 * instead of maintaining a second copy that drifts.
 *
 * The patterns are gitignore-shaped, so they read the same to the `ignore`
 * crate here and the `ignore` npm package there.
 */
export declare function getHardcodedIgnorePatterns(): Array<string>

/**
 * If `workspace_root` is inside a git worktree, returns the main repo root.
 * Returns `None` when already in the main repo (or not in a git repo at all).
 */
export declare function getMainWorktreeRoot(workspaceRoot: string): string | null

/**
 * Returns a JSON array of `{ name, durationMs }` objects, or `null` if
 * profiling was not enabled. Called from the JS layer as it logs, and on exit.
 *
 * Draining: the returned spans are removed from the store, so a second call
 * reports only what was recorded since the first. This keeps a long-lived
 * process (e.g. the daemon) from growing the list without bound and stops
 * repeat calls from double-reporting the same span.
 *
 * ```js
 * // TypeScript
 * import { getNativeTimings } from './native';
 * const raw = getNativeTimings();
 * const entries = raw ? JSON.parse(raw) : [];
 * ```
 */
export declare function getNativeTimings(): string | null

/** CPU cores and total memory, as the collector sees them */
export declare function getProcessMetricsSystemInfo(): SystemInfo

export declare function getTaskIOService(): TaskIOService

export declare function getTransformableOutputs(outputs: Array<string>): Array<string>

/**
 * Tasks hashing unstable files whose Ultracache configuration read another
 * task's outputs: they hash after their producers ran, because those files
 * only exist then. Any other task hashes its tracked reads alone. Needs
 * no project graph, so the client can call it before the first hashing wave
 * on the daemon path.
 * Opted-out and custom-hasher tasks are not excluded: deferring a task that
 * ends up hashed natively only delays its hash, it never changes it.
 */
export declare function getUltracacheDeferredTaskIds(configurations: UltracacheConfigurations, taskGraph: TaskGraph): Array<string>

/** The eligibility report, for the run summary and the skipped task report. */
export declare function getUltracacheReport(configurations: UltracacheConfigurations, tasks: Record<string, TaskUltracacheSettings | null>, options?: UltracacheEligibilityOptions | undefined | null): UltracacheReport

export interface GraphHookSettled {
  /** `createNodes`, `createDependencies` or `createMetadata`. */
  hook: string
  plugin: string
  durationMs: number
}

/**
 * A plugin a build is about to run: its name and the capabilities its
 * worker reported.
 */
export interface GraphPluginInfo {
  name: string
  createNodesPattern?: string
  hasCreateDependencies: boolean
  hasCreateMetadata: boolean
  hasPreTasksExecution: boolean
  hasPostTasksExecution: boolean
}

/**
 * Group information - union of different process group types
 * Use group_type to discriminate which optional fields are present
 */
export interface GroupInfo {
  /** Type discriminator: MainCLI, Daemon, Task, or Batch */
  groupType: GroupType
  /** Display name for the group */
  displayName: string
  /** Unique ID for this group */
  id: string
  /** Task IDs in this batch (present for Batch groups) */
  taskIds?: Array<string>
}

/** Group type discriminator */
export declare const enum GroupType {
  MainCLI = 'MainCLI',
  MainCliSubprocesses = 'MainCliSubprocesses',
  Daemon = 'Daemon',
  DaemonSubprocesses = 'DaemonSubprocesses',
  Task = 'Task',
  Batch = 'Batch',
}

export declare function hashArray(input: Array<string | undefined | null>): string

export interface HashDetails {
  value: string
  details: Record<string, string>
  /** Structured inputs used for hashing (file patterns, env vars, etc.) */
  inputs: HashInputs
}

export interface HashedTask {
  hash: string
  project: string
  target: string
  configuration?: string
}

export interface HasherOptions {
  selectivelyHashTsConfig: boolean
}

export declare function hashFile(file: string): string | null

export interface HashingProjectGraph {
  nodes: Record<string, Project>
  dependencies: Record<string, Array<string>>
  externalNodes: Record<string, ExternalNode>
}

/** NAPI-compatible struct for returning hash inputs to JavaScript */
export interface HashInputs {
  /** Expanded file paths that were used as inputs */
  files: Array<string>
  /** Runtime commands */
  runtime: Array<string>
  /** Environment variable names */
  environment: Array<string>
  /** Dependent task outputs */
  depOutputs: Array<string>
  /** External dependencies */
  external: Array<string>
}

/** Lets the hasher skip collecting inputs nobody reads */
export declare function hasTaskInputSubscribers(): boolean

export declare function hasTaskPidSubscribers(): boolean

export interface HostCall {
  kind: string
  payload: any
}

/**
 * Initialize telemetry using a DB connection.
 * Gets/creates the session ID from the DB, stores the connection
 * for persisting session refreshes, and returns the session ID
 * so the caller can set it as an env var for child processes.
 * Used by CLI and daemon.
 */
export declare function initializeTelemetry(connection: ExternalObject<NxDbConnection>, workspaceId: string, userId: string | undefined | null, nxVersion: string, packageManagerName: string, packageManagerVersion: string | undefined | null, nodeVersion: string, osArch: string, osPlatform: string, osRelease: string, isCi: boolean, isNxCloud: boolean): string

/**
 * Initialize telemetry with a pre-fetched session ID.
 * No DB connection — used by plugin workers that inherit the
 * session ID from their parent process via env var.
 * `sampled_event_rate` is the rate the caller stamps on its sampled events.
 */
export declare function initializeTelemetryWithSessionId(sessionId: string, workspaceId: string, userId: string | undefined | null, nxVersion: string, packageManagerName: string, packageManagerVersion: string | undefined | null, nodeVersion: string, osArch: string, osPlatform: string, osRelease: string, isCi: boolean, isNxCloud: boolean, sampledEventRate: number): void

/** A changed file that reached a task, and the input pattern it reached it by. */
export interface InputMatch {
  file: string
  /**
   * The fileset that matched. Absent for an instruction with no pattern to
   * name, such as the root tsconfig.
   */
  pattern?: string
}

export declare function installNxConsole(): Promise<boolean>

export declare function installNxConsoleForEditor(editor: SupportedEditor): Promise<boolean>

export interface InvocationRecord {
  pid: number
  taskId: string
}

export declare const IS_WASM: boolean

/**
 * Detects if the current process is being run by an AI agent.
 * Always returns false when running inside the Nx daemon, since the daemon
 * is a long-lived process that should not inherit AI agent behavior from
 * the client that connected to it.
 */
export declare function isAiAgent(): boolean

export declare function isEditorInstalled(editor: SupportedEditor): Promise<boolean>

/**
 * Lets `isolation/native-isolated-plugin.ts` tell failures apart, and mark
 * the ones that kept a worker from starting.
 */
export declare const enum IsolatedPluginClientErrorCode {
  PluginWorkerExitedBeforeConnect = 'PLUGIN_WORKER_EXITED_BEFORE_CONNECT',
  PluginWorkerConnectRefused = 'PLUGIN_WORKER_CONNECT_REFUSED',
  PluginWorkerStartFailed = 'PLUGIN_WORKER_START_FAILED',
  PluginWorkerExited = 'PLUGIN_WORKER_EXITED',
  PluginWorkerFraming = 'PLUGIN_WORKER_FRAMING',
  PluginWorkerTimeout = 'PLUGIN_WORKER_TIMEOUT',
  PluginWorkerUnexpectedResult = 'PLUGIN_WORKER_UNEXPECTED_RESULT',
  PluginWorkerNotConnected = 'PLUGIN_WORKER_NOT_CONNECTED',
  PluginWorkerLifecycle = 'PLUGIN_WORKER_LIFECYCLE',
  PluginWorkerIo = 'PLUGIN_WORKER_IO',
}

/**
 * Whether a client's value for `key` is reflected into the daemon. Required
 * settings are not: the daemon pins them itself.
 */
export declare function isReflectedDaemonEnvVar(key: string): boolean

/** One entry of `jsonDiff`'s result: `type` is a `JsonDiffType` value. */
export interface JsonChange {
  type: string
  path: Array<string>
  value: JsonChangeValue
}

export interface JsonChangeValue {
  lhs?: any
  rhs?: any
}

export declare function killProcessesLeftRunning(): void

/**
 * Kill a process and all its descendants (fire-and-forget).
 *
 * Sends the requested signal but does NOT wait for processes to exit.
 * Use `killProcessTreeGraceful` when cleanup handlers must run.
 */
export declare function killProcessTree(rootPid: number, signal?: string | number | undefined | null): void

/**
 * Kill a process tree gracefully: signal → wait → SIGKILL.
 *
 * Signals leaf processes first, waits for them to exit, then signals
 * their parents (now leaves). Repeats until the tree is empty or the
 * grace period expires, then force-kills survivors.
 */
export declare function killProcessTreeGraceful(rootPid: number, signal?: string | number | undefined | null, gracePeriodMs?: number | undefined | null): Promise<void>

export interface LifeCyclesOptions {
  /** The command `run.json` records */
  command: string
}

/** Text for JS to write, in order */
export interface LifeCycleWrite {
  text: string
  stderr: boolean
}

/**
 * A docs link rendered as an OSC 8 hyperlink. Both fields come from TS so the
 * popup never hardcodes a URL.
 */
export interface Link {
  text: string
  href: string
}

/**
 * Runs every locator and returns the touched project names, in locator order,
 * unsorted overall and with duplicates. Callers dedupe by walking the graph.
 *
 * Every branch is deterministic, and must stay so: this order reaches
 * `result.nodes` insertion order and so `nx show projects --affected`.
 */
export declare function locateTouchedProjects(projectGraph: ExternalObject<HashingProjectGraph>, nxJson: NxJson, touchedFiles: Array<string>, options: AffectedOptions, jsLocators: Array<(files: string[]) => Promise<string[]>>): Promise<Array<string>>

export declare function logDebug(message: string): void

/**
 * Checks which `paths` match the given `globs`, using the same glob engine
 * as the task hasher (`build_glob_set`). Used to statically match
 * `dependentTasksOutputFiles` globs against candidate paths.
 */
export declare function matchGlobPaths(globs: Array<string>, paths: Array<string>): Array<boolean>

/**
 * Statically checks which `paths` would be captured by the given output
 * `entries`, without touching the file system. Mirrors `expand_outputs`
 * semantics: entries match themselves and anything nested under them (so a
 * directory entry captures its contents), negated (`!`-prefixed) entries
 * exclude matches from the whole entry set, and a non-empty list with only
 * negated entries matches everything not excluded. An empty list matches
 * nothing.
 */
export declare function matchOutputPaths(entries: Array<string>, paths: Array<string>): Array<boolean>

/**
 * The `files` that pass a plugin's `createNodes` pattern, `include` and
 * `exclude`, in input order. Matches the way the project graph finds each
 * plugin's config files.
 */
export declare function matchPluginFiles(files: Array<string>, globs: PluginGlobs): Array<string>

/** Combined metadata for groups and processes */
export interface Metadata {
  /** Group-level metadata */
  groups: Record<string, GroupInfo>
  /** Process-level metadata (keyed by PID as string for NAPI compatibility) */
  processes: Record<string, ProcessMetadata>
}

/** Metrics update sent every collection cycle */
export interface MetricsUpdate {
  timestamp: number
  processes: Array<ProcessMetrics>
  metadata: Metadata
}

export interface NativeCorePluginOutcome {
  results: Array<[string, import('../project-graph/plugins/public-api').CreateNodesResult]>
  /** `[file, message]` for each file that failed. */
  errors: Array<Array<string>>
}

export interface NativeDaemonClientOptions {
  workspaceRoot: string
  nxVersion: string
  /**
   * A plugin worker never starts a daemon or reflects its environment, and
   * a lost connection is final for it.
   */
  isPluginWorker: boolean
  /** The script this process's Node runs to start a daemon. */
  daemonScript: string
  /** Node arguments that precede the script. */
  nodeArgs: Array<string>
}

export interface NativeDaemonSubscriptionEvent {
  /** `data`, `error`, `watcherFailed`, `reconnecting`, `reconnected` or `closed`. */
  kind: string
  data?: any
  code?: DaemonErrorCode
  message?: string
}

/**
 * `NX_NATIVE_EXPERIMENT=true` opts into native rewrites that are not the
 * default yet. The only reader of the variable. It ignores WASM: a feature
 * with no WASM build checks `IS_WASM` itself.
 */
export declare function nativeExperimentEnabled(): boolean

/** Files changed since the build whose state is passed along. */
export interface NativeFileChanges {
  updatedFiles: Record<string, string>
  deletedFiles: Array<string>
}

export interface NativeGraphCachePaths {
  projectGraph: string
  sourceMaps: string
  fileMap: string
}

/** A plugin as the graph build calls it, besides its host. */
export interface NativeGraphPlugin {
  name: string
  /** Its position in nx.json `plugins`; unset for default plugins. */
  index?: number
  /** Default plugins merge after nx.json's plugins and target defaults. */
  isDefault: boolean
  /**
   * The config files its createNodes pattern matched; unset when it has
   * no createNodes.
   */
  createNodesFiles?: Array<string>
  /**
   * Results computed earlier for those files, which stand in for running
   * createNodes again.
   */
  heldCreateNodes?: Array<readonly [plugin: string, file: string, result: import('../project-graph/plugins/public-api').CreateNodesResult]>
  hasCreateDependencies: boolean
  hasCreateMetadata: boolean
}

/** What `hashTasks` and `hashTasksUpfront` send. */
export interface NativeHashTasksRequest {
  runnerOptions: any
  tasks: Array<Task>
  taskGraph: TaskGraph
  taskEnvs: SharedTaskEnvs
  cwd: string
  collectInputs?: boolean
  ultracacheConfigurationsVersion?: UltracacheConfigurationVersion
}

export interface NativeIsolatedPluginClientOptions {
  plugin: import('../config/nx-json').PluginConfiguration
  /** The resolved plugin name, until the worker reports its own. */
  name: string
  root: string
  pluginPath: string
  shouldRegisterTSTranspiler: boolean
  workspaceRoot: string
  worker: PluginWorkerTemplate
}

export interface NewPluginCacheEntry {
  id: string
  slot: string
  key: string
  /** The only checkout the result holds in, when it names that checkout. */
  onlyRoot?: string
  header: string
  record: string
  result: string
  workspaceRoot: string
  stats: string
  pluginCaches: string
}

/** Starts the queue's cursor where JS's `output` left it, as the queue takes over */
export declare function noteTerminalLineStart(atLineStart: boolean): void

export declare function notifyTaskInputs(taskId: string, inputs: HashInputs): void

export declare function notifyTaskOutputs(taskId: string, outputs: Array<string>): void
export interface NativeProjectGraphBuild {
  projectGraph: import('../config/project-graph').ProjectGraph
  /**
   * The source maps and serialized graph, for `readNativeSourceMaps`,
   * `serializeNativeGraph` and `writeNativeGraphCache`.
   */
  output: ExternalObject<NativeGraphOutput>
  fileReferences: NxWorkspaceFilesExternals
  /**
   * What the next build of a daemon starts from; only a build without
   * errors has one.
   */
  state?: ExternalObject<NativeGraphState>
  /** The file map cache to persist; only a build without errors has one. */
  fileMapCache?: ExternalObject<NativeFileMapCache>
  configurationErrors: Array<import('../project-graph/build-project-graph-native').NativeConfigurationError>
  errors: Array<import('../project-graph/build-project-graph-native').NativeProjectGraphError>
}

export interface NativeSerializedGraph {
  projectGraph: string
  sourceMaps: string
}

export interface NxConsoleStatusResponse {
  shouldPrompt: boolean
}

/** Stripped version of the NxJson interface for use in rust */
export interface NxJson {
  namedInputs?: Record<string, Array<import('../config/workspace-json-project-json').InputDefinition | string>>
  /** As written, which `resolve_max_cache_size` reads */
  maxCacheSize?: string
}

export interface NxWorkspaceFiles {
  projectFileMap: Record<string, Array<FileData>>
  globalFiles: Array<FileData>
  externalReferences?: NxWorkspaceFilesExternals
}

/**
 * Return-only struct (Rust → JS). `object_from_js = false` skips generating
 * `FromNapiValue` since `External<T>` only supports `FromNapiRef` in napi v3.
 */
export interface NxWorkspaceFilesExternals {
  projectFiles: ExternalObject<Record<string, Array<FileData>>>
  globalFiles: ExternalObject<Array<FileData>>
  allWorkspaceFiles: ExternalObject<Array<FileData>>
  ignoredIndex: ExternalObject<IgnoredIndexReader>
}

/**
 * Open `url` in the user's default browser. Returns `true` if an opener
 * process was spawned, `false` if none could be (e.g. no `xdg-open`) or `url`
 * isn't `http(s)`, so the caller can tell the user instead of failing
 * silently. Never throws.
 */
export declare function openUrl(url: string): boolean

export interface OrchestratorOptions {
  options: RunOptions
  /** The resolved output style */
  outputStyle: string
  /** The output style as given */
  specifiedOutputStyle?: string
  workspaceRoot: string
  /** `workspaceDataDirectory`, the checkout's own */
  workspaceDataDirectory: string
  /** `LOCAL_DB_NAME`, the checkout's own database in it */
  localDbName: string
  /** `sharedWorkspaceDataDirectory(workspaceRoot)`, where task history and the cache index live */
  sharedWorkspaceDataDirectory: string
  /** `cacheDir` */
  cacheDirectory: string
  nxJson: NxJson
  lifeCycles: LifeCyclesOptions
  /** `process.execPath` */
  execPath: string
  /** `forkedNodeArgv(cli)`, which forked executors run */
  forkArgv: Array<string>
  /** `forkedNodeArgv(workerPath)`, which batch workers run */
  batchWorkerArgv: Array<string>
  /** `fork.js`, which forks them on Windows */
  forkRelay: string
  bail: boolean
  /** `picocolors`' `isColorSupported` */
  colorSupported: boolean
  /** `output.cliName`, where a wrapper such as Lerna changed it */
  cliName?: string
  /**
   * What `output.formatCommand` puts before and after its argument, where a
   * wrapper changed it
   */
  commandFormat?: Array<string>
  /** Before `expandInitiatingTasksThroughNoop` */
  initiatingTaskIds: Array<string>
  /** `initiatingProject` */
  initiatingProject?: string
  hashingDeferredTaskIds: Array<string>
  /** `ultracacheEligibilityOptions`' `customHasherTaskIds`, with `ultracache_configurations` */
  customHasherTaskIds?: Array<string>
  /** The run's own tasks, where `graph` is the full task graph of an agent */
  runTasks?: Array<Task>
  /** Each run task's hash, if hashed before the run */
  hashes: Array<string | undefined | null>
  /** What JS reads of each producer outside the run that a task here waits on */
  producerStatics: Record<string, TaskStatic>
  /** The executor schemas tasks name by index */
  executorSchemas: Array<string>
  /** Where the run shows a TUI, which the orchestrator makes and drives */
  tui?: TuiOptions
}

export interface OrchestratorTaskResult {
  taskId: string
  status: string
  code: number
  terminalOutput?: string
}

/** A workspace-relative file with the stamp it was left with. */
export interface OutputFile {
  path: string
  /**
   * `<mtime nanos>:<size>`, a string because the nanoseconds do not fit a
   * JavaScript number.
   */
  stamp: string
}

/** The fields of a JS `TaskResult` the renderers read */
export interface OutputResult {
  task: OutputTask
  status: string
  terminalOutput?: string
}

/** What JS knows of a run that its renderer needs */
export interface OutputSettings {
  /**
   * `runOne`, `runMany`, `summary` or `invokeRunner` for static output,
   * `dynamic`, or `tui` for the summary the TUI prints at exit
   */
  kind: string
  tasks: Array<TerminalTask>
  projectNames: Array<string>
  initiatingProject?: string
  /** `formatFlags` of each override */
  overrideLines: Array<string>
  /** `printsFullTaskOutput(args)` */
  printsFullOutput: boolean
  runOne: boolean
  /** Run-one's target */
  target?: string
  /**
   * `formatTargetsAndProjects`' text, for dynamic output, and for run-one
   * and run-many static output with tasks
   */
  targets?: string
  /** `cacheDir`, where static output finds task logs */
  cacheDir: string
  /** `overrides.verbose === true` */
  verbose: boolean
  /** `args.parallel`, when an integer */
  parallel?: number
  /** `!isNxCloudUsed(readNxJson())`: the `nx view-logs` hint may show */
  viewLogs: boolean
  /** A leaf of the task graph is continuous, so the run ends cancelled */
  continuousLeaf: boolean
  colors: boolean
  columns?: number
}

/** The fields of a JS `Task` the renderers read */
export interface OutputTask {
  id: string
  hash?: string
}

/**
 * `parseMaxCacheSize`: a number with an optional unit (KB, MB, GB). A number
 * counts as JS's string for it, as `toString()` makes one
 */
export declare function parseMaxCacheSize(maxCacheSize: number | string): number

export declare function parseTaskStatus(stringStatus: string): TaskStatus

/** What JS knows of the run's environment, which the summary reads */
export interface PerformanceEnv {
  /** The `hash*` measures JS made, as absolute `[start, end]` epoch ms */
  hashWindows: Array<Array<number>>
  skipNxCache: boolean
  remoteCacheEnabled: boolean
  cloudOptedOut: boolean
  isCi: boolean
  distributing: boolean
  cores: number
}

/** JS's `PerformanceSummary`, from `performance-analysis.ts` */
export interface PerformanceSummary {
  runDuration: number
  criticalPathDuration: number
  criticalPathTaskCount: number
  criticalPathTop: Array<TaskDurationRow>
  failedTasks: Array<string>
  overhead: number
  recoverableByParallel: number
  recoverableByMachines: number
  coordinatorOverhead: number
  parallel: number
  cores: number
  isCI: boolean
  canDistribute: boolean
  distributing: boolean
  coordinatorDominated: boolean
  cacheHits: number
  cacheableCount: number
  cacheSkipped: boolean
  remoteCacheEnabled: boolean
  cloudOptedOut: boolean
}

/**
 * Structured run report shown in the exit-countdown popup. The TUI builds the
 * visual from these numbers rather than receiving a pre-formatted string.
 */
export interface PerformanceSummaryPayload {
  runDurationMs: number
  criticalPathMs: number
  criticalPathTaskCount: number
  recoverableMs: number
  cache?: CacheStat
  cacheSkipped: boolean
  /** Already in display order; a multi-line entry embeds a task list. */
  recommendations: Array<string>
  /**
   * Phrases already in `recommendations` to hyperlink in place (e.g. the
   * remote-cache CTA); empty when none apply.
   */
  links: Array<Link>
}

/** The entry a checkout's plugin cache files were last left by. */
export interface PluginCacheBaseline {
  id: string
  key: string
  header: string
  record: string
  stats?: string
  pluginCaches: string
}

/** What decides whether an entry is worth checking against the disk. */
export interface PluginCacheCandidate {
  id: string
  key: string
  header: string
}

export interface PluginCacheRecord {
  record: string
  /** The stats `workspace_root` saw, or `null` when it never used the entry. */
  stats?: string
}

/** The globs that decide which files a plugin's `createNodes` receives. */
export interface PluginGlobs {
  /** The plugin's `createNodes` pattern. Omitted, every file passes it. */
  pattern?: string
  include?: Array<string>
  exclude?: Array<string>
  /** Names the plugin in pattern errors. */
  name?: string
  /** The plugin's position in `nx.json` `plugins`, for pattern errors. */
  index?: number
}

export declare const enum PluginHook {
  CreateNodes = 'createNodes',
  CreateDependencies = 'createDependencies',
  CreateMetadata = 'createMetadata',
  PreTasksExecution = 'preTasksExecution',
  PostTasksExecution = 'postTasksExecution',
}

export interface PluginHookCallOptions {
  /**
   * Run the hook as a phase session of its own, for when the phase's other
   * hooks will not follow.
   */
  standalone?: boolean
}

export interface PluginWorkerLoadPayload {
  plugin: import('../config/nx-json').PluginConfiguration
  root: string
  name: string
  pluginPath: string
  shouldRegisterTSTranspiler: boolean
}

/**
 * What a plugin offers, from a successful `loadResult`. What the plugin and
 * `nx.json` wrote is relayed.
 */
export interface PluginWorkerLoadResult {
  name: string
  include?: Array<string>
  exclude?: Array<string>
  createNodesPattern?: string
  hasCreateDependencies: boolean
  hasProcessProjectGraph: boolean
  hasCreateMetadata: boolean
  hasPreTasksExecution: boolean
  hasPostTasksExecution: boolean
}

export interface PluginWorkerOutput {
  /** `stdout` or `stderr`. */
  stream: string
  chunk: Buffer
}

export type PluginWorkerRequest =
  | { type: 'load'; payload: PluginWorkerLoadPayload }
  | { type: 'createNodes'; payload: CreateNodesPayload }
  | { type: 'createDependencies'; payload: CreateDependenciesPayload }
  | { type: 'createMetadata'; payload: CreateMetadataPayload }
  | { type: 'preTasksExecution'; payload: PreTasksExecutionPayload }
  | { type: 'postTasksExecution'; payload: PostTasksExecutionPayload }
  | { type: 'setWorkerEnv'; payload: Record<string, string> }

/**
 * How to start a worker. The client puts each worker's socket path into
 * `args` at `socketArg`.
 */
export interface PluginWorkerTemplate {
  program: string
  args: Array<string>
  socketArg: number
  cwd: string
  /** What the first worker inherits, until `setSpawnEnv` replaces it. */
  env: Record<string, string>
}

export interface PostTasksExecutionPayload {
  context: import('../project-graph/plugins/task-results-stub').MaybeStubbedPostTasksExecutionContext
}

/**
 * Starts building the hasher's graph off the JS thread, for
 * `project_graph_for_hashing` to take or wait on.
 */
export declare function prepareProjectGraphForHashing(graph: ExternalObject<DaemonProjectGraph>, executorProjects: Record<string, string>): void

export interface PreTasksExecutionPayload {
  context: import('../project-graph/plugins/public-api').PreTasksExecutionContext
}

/** Process metadata (static, doesn't change during process lifetime) */
export interface ProcessMetadata {
  ppid: number
  name: string
  command: string
  exePath: string
  cwd: string
  alias?: string
  groupId: string
  isRoot: boolean
}

/** Process metrics (dynamic, changes every collection) */
export interface ProcessMetrics {
  pid: number
  cpu: number
  memory: number
}

export interface Project {
  root: string
  namedInputs?: Record<string, Array<import('../config/workspace-json-project-json').InputDefinition | string>>
  tags?: Array<string>
  targets: Record<string, Target>
  /** `metadata.targetGroups`' values, for the task orchestrator */
  targetGroups?: Array<Array<string>>
}

/**
 * The hasher's graph, built from a graph the native client received instead
 * of copied from JS. `executorProjects` maps each local `@nx/*` executor
 * package to the project it loads from.
 */
export declare function projectGraphForHashing(graph: ExternalObject<DaemonProjectGraph>, executorProjects: Record<string, string>): ExternalObject<HashingProjectGraph>

/**
 * A watched graph's build. `revision` changes only when the graph is
 * rebuilt; a change that leaves the files as they were keeps it. `build` is
 * unset for the revision the caller already has.
 */
export interface ProjectGraphRevision {
  revision: number
  build?: NativeProjectGraphBuild
}

/**
 * Where a watched graph stands: changed and rebuilding, or rebuilt for the
 * files as of `generation`.
 */
export interface ProjectGraphStatus {
  status: 'pending' | 'updated' | 'failed'
  generation: number
  /** Why the build failed, for `failed`. */
  error?: string
}

/** Exactly one of `url`, `port` or `command` is set. */
export interface ReadinessProbeConfig {
  url?: string
  port?: number
  host?: string
  command?: string
  /** The whole environment of `command`. Without it the command inherits this process's. */
  env?: Record<string, string>
  timeout: number
  interval?: number
}

/** `null` when the file is missing or unreadable. */
export declare function readNativeFileMapCache(path: string): ExternalObject<NativeFileMapCache> | null

export declare function readNativeSourceMaps(output: ExternalObject<NativeGraphOutput>): import('../project-graph/utils/project-configuration/source-maps').ConfigurationSourceMaps

/**
 * The `files` (workspace-relative) that start with `#!`, each with its header
 * (see `read_shebang_header`), read in parallel and sorted by path. Files that
 * cannot be read are left out, as are entries that `join` would follow out of
 * the root (rooted, drive-prefixed, or climbing with `..`).
 */
export declare function readShebangHeaders(workspaceRoot: string, files: Array<string>): Array<ShebangFile>

/** A batch whose tasks share one worker */
export declare function registerBatch(batchId: string, taskIds: Array<string>, pid: number): void

export declare function registerDaemonProcess(pid: number): void
/**
 * The JS file map of a workspace context's files, for callers that still
 * read `getFileMap().fileMap`. Its files carry no `deps`.
 */
export declare function readWorkspaceFileMap(projectFiles: ExternalObject<Record<string, Array<FileData>>>, globalFiles: ExternalObject<Array<FileData>>): import('../config/project-graph').FileMap

export interface RegisteredSyncGenerators {
  globalGenerators: Array<string>
  taskGenerators: Array<string>
}

/** A subprocess of the CLI, such as a plugin worker */
export declare function registerMainCliSubprocess(pid: number, alias?: string | undefined | null): void

/**
 * Tells the pid subscribers, unless the task's `ultracache.mode` is `off`, and
 * registers the process for metrics either way: the opt-out covers reporting,
 * not the cleanup and orphan reaping metrics drive
 */
export declare function registerTaskProcessStart(task: StartedTask, pid: number): void

export declare function remove(src: string): void

export interface ResetConfigureAiAgentsStatusResponse {
  success: boolean
}

/**
 * The daemon's own socket. Per run — the directory name hashes the pid, and
 * clients read the daemon's path back out of the process cache rather than
 * deriving it.
 */
export declare function resolveDaemonSocketPath(workspaceRoot: string, env?: Record<string, string> | undefined | null): SocketDirDetails

/**
 * A plugin JS resolved: its host's options, its position in nx.json
 * `plugins`, and whether it is one of Nx's default plugins.
 */
export interface ResolvedPlugin {
  options: NativePluginWorkerHostOptions
  index?: number
  isDefault: boolean
}

/** A forked task process's socket, in the daemon's per-run directory. */
export declare function resolveForkedProcessSocketPath(workspaceRoot: string, id: string, env?: Record<string, string> | undefined | null): SocketDirDetails

/**
 * Where the Nx Console socket lives, for whoever binds or connects to it.
 *
 * `env` is for callers that load a workspace `.env` into a copy rather than
 * into their own environment, and `workspaceRoot` for callers that do not run
 * inside the workspace — Nx Console is both, since it runs in the editor's
 * extension host.
 */
export declare function resolveNxConsoleSocketPath(workspaceRoot: string, env?: Record<string, string> | undefined | null): SocketDirDetails

/**
 * Plugin worker sockets get their own workspace-scoped directory rather than
 * sitting in the shared system temp dir, which cannot be locked down.
 */
export declare function resolvePluginSocketPath(workspaceRoot: string, id: string, env?: Record<string, string> | undefined | null): SocketDirDetails

export declare function restoreTerminal(): void

export declare const enum RunMode {
  RunOne = 0,
  RunMany = 1,
}

/** The run's options, of which only these are read */
export interface RunOptions {
  /** `--parallel` and `--maxParallel` as given, which `getThreadPoolSize` reads */
  parallel?: number | boolean | string
  maxParallel?: number | string
  skipNxCache?: boolean
  captureStderr?: boolean
  batch?: boolean
  verbose?: boolean
}

/** What `run()` resolves to */
export interface RunOutcome {
  statuses: Array<TaskStatusEntry>
  /**
   * Milliseconds since the loops started and since they finished, on a
   * monotonic clock, for JS's `task-execution` measure
   */
  execution?: ExecutionTimes
  /** What the Rust life cycles' `endCommand` left for JS */
  commandEnd?: CommandEnd
}

/** A batch `nextBatch` hands JS, its edges keyed by task in batch order */
export interface ScheduledBatch {
  id: string
  executorName: string
  dependencies: Record<string, Array<TaskGraphEdge>>
  continuousDependencies: Record<string, Array<TaskGraphEdge>>
  roots: Array<string>
}

export interface SelectAffectedTasksResponse {
  projectGraph: import('../config/project-graph').ProjectGraph
  affectedTaskIds: Array<string>
  taskGraph: import('../config/task-graph').TaskGraph
  taskSelection: import('../tasks-runner/run-command').TaskSelection
  explanation?: import('../project-graph/affected/affected-reasons').InternedExplanation
}

/** The graph and source maps as `JSON.stringify` would write them. */
export declare function serializeNativeGraph(output: ExternalObject<NativeGraphOutput>): NativeSerializedGraph

export interface SetNxConsolePreferenceAndInstallResponse {
  installed: boolean
}

/** The env of every task, with each distinct env held once. */
export interface SharedTaskEnvs {
  envs: Array<Record<string, string>>
  envIndexByTask: Record<string, number>
}

/**
 * A workspace file that starts with `#!`, with its header (see
 * `read_shebang_header`).
 */
export interface ShebangFile {
  file: string
  header: string
}

/** Drops what is queued for the terminal from now on */
export declare function silenceTerminal(): void

/**
 * One resolved socket location, and everything `daemon/tmp-dir.ts` needs to
 * explain it. Every user-facing sentence is rendered on the TypeScript side,
 * so this carries facts rather than prose.
 */
export interface SocketDirDetails {
  /** The socket itself, which on Windows is a named pipe rather than a path. */
  path: string
  /** The directory holding it, for the caller that deletes it on shutdown. */
  dir: string
  /**
   * Whether `path` exceeds what the platform will bind. Reported rather than
   * thrown because which advice is correct depends on the other fields.
   */
  tooLong: boolean
  /**
   * Set when `path` is a directory Nx refuses to *be* the socket directory:
   * `shared-with-other-users`, `nx-managed`, or `os-temp-root`. The caller
   * throws on it rather than using `path`.
   */
  invalidReason?: string
  /** The preferred root that was skipped, when a later tier was used. */
  demotedFrom?: string
  /**
   * The default-root directory Nx tried before falling back, when there was
   * one.
   */
  attemptedDir?: string
  /**
   * The `NX_SOCKET_DIR` that was refused, when that is why this is a
   * fallback. Tracked apart from the other reasons so a later length error
   * stops telling someone to shorten a directory refused for another one.
   */
  refusedConfiguredDir?: string
  /** Why that configured directory was refused. */
  refusalError?: string
  /**
   * Whether this landed in the workspace data dir, which the caller warns
   * about once per process.
   */
  usedWorkspaceFallback: boolean
  /** Deduplicated advice for the refusals collected along the way. */
  remedies: Array<string>
  /** Every refusal as one sentence, for `--verbose`. */
  refusalDetails?: string
}

/** The parts of a `Task` `registerTaskProcessStart` reads */
export interface StartedTask {
  id: string
  ultracache?: StartedTaskUltracache
}

/** A string, not `UltracacheMode`, so an unknown mode records as JS did */
export interface StartedTaskUltracache {
  mode?: string
}

/** Idempotent */
export declare function startProcessMetricsCollection(): void

/** Returns false if collection was not running */
export declare function stopProcessMetricsCollection(): boolean
/** A plugin worker a host started. */
export interface SpawnedPluginWorker {
  pid: number
  name: string
  index?: number
}

/** A stored key, which is `null` for a workspace with no identity. */
export interface StoredRepoKey {
  repoKey?: string
}

export declare function subscribeToProcessMetrics(callback: (err: Error | null, event: MetricsUpdate) => void): void

export declare const enum SupportedEditor {
  VSCode = 0,
  VSCodeInsiders = 1,
  Cursor = 2,
  Windsurf = 3,
  JetBrains = 4,
  Unknown = 5,
}

/**
 * Deletes batch logs by age, then oldest-first while the directory is over
 * budget.
 *
 * No database rows: nothing looks a batch log up by key, so a row would be
 * write-only bookkeeping that a hard-killed process could skip, orphaning
 * the file forever. The filesystem cannot drift from itself, and the file
 * is appended to for the life of its batch, so a size recorded anywhere
 * else is wrong until that batch ends.
 *
 * The budget is separate from `maxCacheSize` on purpose: these are debug
 * artifacts, and sharing a budget would let one evict a replayable cache
 * entry — trading a rebuild for a text file.
 *
 * The age sweep deletes at `BATCH_OUTPUT_MAX_AGE`; the eviction skips
 * anything written within `BATCH_OUTPUT_MIN_EVICTION_AGE`. That is
 * last-write, not creation, so a batch silent through a long quiet phase is
 * not protected.
 */
export declare function sweepBatchOutputs(cachePath: string): void

/** System information (static system-level data) */
export interface SystemInfo {
  cpuCores: number
  totalMemory: number
}

export interface Target {
  executor?: string
  inputs?: Array<import('../config/workspace-json-project-json').InputDefinition | string>
  outputs?: Array<string>
  options?: string
  configurations?: string
  defaultConfiguration?: string
  parallelism?: boolean
  /** The workspace project a local `@nx/*` executor loads from. */
  executorProject?: string
  /** As written, for the task orchestrator's readiness checks */
  readyWhen?: { url: string; timeout?: number; interval?: number } | { port: number | string; host?: string; timeout?: number; interval?: number } | { command: string; timeout?: number; interval?: number } | { logMatches: string | Array<string>; timeout?: number; interval?: number } | { signal: true; timeout?: number } | null
  /** `metadata.nonAtomizedTarget`, for the task orchestrator */
  nonAtomizedTarget?: string
}

/** A representation of the invocation of an Executor */
export interface Task {
  /** Unique ID */
  id: string
  /** Details about which project, target, and configuration to run. */
  target: TaskTarget
  /** Overrides for the configured options of the target */
  overrides: Record<string, unknown>
  /** The outputs the task may produce */
  outputs: Array<string>
  /** Root of the project the task belongs to */
  projectRoot?: string
  /** Hash of the task which is used for caching. */
  hash?: string
  /** Details about the composition of the hash */
  hashDetails?: TaskHashDetails
  /** Unix timestamp of when a Batch Task starts */
  startTime?: number
  /** Unix timestamp of when a Batch Task ends */
  endTime?: number
  /** Determines if a given task should be cacheable. */
  cache: boolean
  /** Determines if a given task should be parallelizable. */
  parallelism?: boolean
  /** This denotes if the task runs continuously */
  continuous?: boolean
  /** The target's Ultracache settings, if declared */
  ultracache?: TaskUltracacheSettings
}

/** What `TaskTelemetryLifeCycle` counts, for JS's `task-execution` measure */
export interface TaskCounts {
  taskCount: number
  cachedTaskCount: number
  projectCount: number
  /**
   * Milliseconds from telemetry's turn to `endCommand`'s return, on a
   * monotonic clock: `task-execution` ends at the turn
   */
  sinceTurn: number
}

export interface TaskDurationRow {
  id: string
  duration: number
}

/** Graph of Tasks to be executed */
export interface TaskGraph {
  /** IDs of Tasks which do not have any dependencies and are thus ready to execute immediately */
  roots: Array<string>
  /** Map of Task IDs to Tasks */
  tasks: Record<string, Task>
  /** Map of Task IDs to the edges to tasks which the task depends on */
  dependencies: Record<string, Array<TaskGraphEdge>>
  continuousDependencies: Record<string, Array<TaskGraphEdge>>
}

/** An edge from a task to one of the tasks it depends on */
export interface TaskGraphEdge {
  /** ID of the task depended on */
  id: string
  /** What the dependent waits for on a continuous dependency. Defaults to `started`. */
  waitFor?: 'started' | 'ready'
  /** `false` on a continuous dependency whose inputs the dependent does not hash */
  inputs?: false
}

/**
 * A graph converted once, for `getPlansReference`. Its structure must not
 * change afterwards, as `pruneTaskGraph` already assumes.
 */
export declare function taskGraphReference(taskGraph: TaskGraph): ExternalObject<TaskGraph>

/** Details about the composition of a task's hash */
export interface TaskHashDetails {
  /** Command of the task */
  command: string
  /** Hashes of inputs used in the hash */
  nodes: Record<string, string>
  /** Hashes of implicit dependencies which are included in the hash */
  implicitDeps?: Record<string, string>
  /** Hash of the runtime environment which the task was executed */
  runtime?: Record<string, string>
}

export interface TaskInputInfo {
  taskId: string
  inputs: HashInputs
}

/**
 * What reached one task: the files its filesets matched and the packages it
 * hashes that moved.
 */
export interface TaskInputMatches {
  files: Array<InputMatch>
  /** External node names the plan hashes one by one that moved. */
  packages: Array<string>
  /** The plan hashes every external dependency, and one moved. */
  allExternals: boolean
  /** Changed config files of the projects whose configuration the plan hashes. */
  projectConfigs: Array<string>
  /**
   * Ecosystems a change moved whole, without naming packages, that the plan
   * hashes packages of. Reported once rather than per package.
   */
  movedEcosystems: Array<string>
}

export interface TaskOutputs {
  outputs: Array<string>
  hash: string
  /**
   * Every output file the cache just wrote or restored, which it passes
   * only when that is all of them. Recorded as given, without reading the
   * disk.
   */
  files?: Array<OutputFile>
}

export interface TaskOutputsUpdate {
  taskId: string
  outputs: Array<string>
}

/** The pid of a task's main process, not of the processes it spawns */
export interface TaskPidUpdate {
  taskId: string
  pid: number
}

export declare const enum TaskReadiness {
  Pending = 0,
  Ready = 1,
  Failed = 2,
}

/**
 * The result of a completed Task.
 *
 * Task timing information (start and end timestamps) is available
 * on the Task object itself via `Task.startTime` and `Task.endTime`.
 */
export interface TaskResult {
  task: Task
  status: 'success' | 'failure' | 'skipped' | 'stopped' | 'local-cache-kept-existing' | 'local-cache' | 'remote-cache'
  code: number
  terminalOutput?: string
}

export interface TaskRun {
  hash: string
  status: string
  code: number
  start: number
  end: number
}

export interface TaskStatic {
  hasBatchImplementation: boolean
  preferBatch: boolean
  batchInfoError?: string
  overridesHash: string
  /** `hashTaskCommand`, for a task without a custom hasher */
  commandHash?: string
  /** `JSON.stringify(task.overrides)`, unless it threw */
  overrides?: string
  /** The executor's schema in `executorSchemas`, unless its lookup threw */
  schema?: number
}

export declare const enum TaskStatus {
  Success = 0,
  Failure = 1,
  Skipped = 2,
  LocalCacheKeptExisting = 3,
  LocalCache = 4,
  RemoteCache = 5,
  NotStarted = 6,
  InProgress = 7,
  Shared = 8,
  Stopped = 9,
}

export interface TaskStatusEntry {
  taskId: string
  status: string
}

export interface TaskTarget {
  /** The project for which the task belongs to */
  project: string
  /** The target name which the task should invoke */
  target: string
  /** The configuration of the target which the task invokes */
  configuration?: string
}

/** Ultracache settings of a task's target */
export interface TaskUltracacheSettings {
  /** How this target's tasks participate. Defaults to `on`. */
  mode?: 'on' | 'warn' | 'error' | 'off'
  /**
   * Collect successful stat metadata accesses as inputs. Defaults to `false`.
   * Missing-path probes are tracked independently of this setting.
   */
  collectStats?: boolean
  /**
   * Workspace-relative glob patterns for reads that should be excluded
   * from ultracache reports. The first path segment cannot contain `*`,
   * and `?`, `!`, `[`, `]` and extglobs are not supported; anchor the
   * pattern to a directory instead of leading with `**`.
   */
  ignoreReads?: Array<string>
  /**
   * Workspace-relative glob patterns for writes that should be excluded
   * from ultracache reports. The first path segment cannot contain `*`,
   * and `?`, `!`, `[`, `]` and extglobs are not supported; anchor the
   * pattern to a directory instead of leading with `**`.
   */
  ignoreWrites?: Array<string>
  /**
   * Hash recorded reads of unstable files too: those `.gitignore` or
   * `.nxignore` exclude, such as dependency outputs. Defaults to the
   * recording's setting, or `true` when the recording omits it.
   */
  includeUnstableFiles?: boolean
  /**
   * Never hash the folder state of the task's project beside its
   * Ultracache configuration, even when Nx Cloud asks for it. For projects
   * where files come and go without changing what the task does. Defaults
   * to `false`.
   */
  excludeFolderStateHash?: boolean
}

/** Whether the cursor is at a line's start once everything queued is written */
export declare function terminalAtLineStart(): Promise<boolean>

export interface TerminalOutputRecord {
  hash: string
  /**
   * Byte length of the terminal output written for this hash, so these
   * files are counted against `maxCacheSize` like any other cache content.
   */
  size: number
}

export interface TerminalTask {
  id: string
  project: string
  continuous: boolean
  /** `getPrintableCommandArgsForTask(task).join(' ')` */
  command: string
}

export declare function testOnlyTransferFileMap(projectFiles: Record<string, Array<FileData>>, nonProjectFiles: Array<FileData>): NxWorkspaceFilesExternals

/** Track an event using the global telemetry instance */
export declare function trackEvent(eventName: string, parameters?: Record<string, string> | undefined | null): void

/** Track a page view using the global telemetry instance */
export declare function trackPageView(pageTitle: string, pageLocation?: string | undefined | null, parameters?: Record<string, string> | undefined | null): void

/**
 * Transfer the project graph from the JS world to the Rust world, so that we can pass the project graph via memory quicker
 * This wont be needed once the project graph is created in Rust
 */
export declare function transferProjectGraph(projectGraph: HashingProjectGraph): ExternalObject<HashingProjectGraph>

export interface TuiCliArgs {
  targets?: string[] | undefined
  tuiAutoExit?: boolean | number | undefined
}

export interface TuiConfig {
  autoExit?: boolean | number | undefined
  suppressHints?: boolean
}

/** What the native orchestrator needs to make the run's TUI */
export interface TuiOptions {
  projectNames: Array<string>
  /** `nxArgs` */
  cliArgs: TuiCliArgs
  /** nx.json's `tui` */
  config: TuiConfig
  /** `isNxCloudUsed(nxJson)` */
  cloud: boolean
}

/** The Ultracache configurations the Nx Cloud client read for HEAD, as JS hands them over. */
export interface UltracacheConfigurationImportOptions {
  requestedCommit: string
  /** `Record<taskId, { commit, inputs, outputs, includeUnstableFiles? }>` as JSON. */
  configurationsJson: string
  /**
   * Hash the folder state of each task's project beside its configuration, as a
   * manifest's `hashFolderState` does. Defaults to `false`.
   */
  hashFolderState?: boolean
}

/** What was resolved for a commit; stored beside its entries. */
export interface UltracacheConfigurationResolution {
  requestedCommit: string
  fetchedAt: number
  tasks: number
}

/**
 * One stored version of a commit's Ultracache configurations, sent in place
 * of the handle that cannot cross the socket.
 */
export interface UltracacheConfigurationVersion {
  commit: string
  fetchedAt: number
}

/**
 * Why a task (or the whole run) hashes natively; `reason` is rendered by the
 * run summary.
 */
export interface UltracacheDiagnostic {
  reason: string
  taskId?: string
  glob?: string
  message?: string
}

/** What JS knows about a run's tasks that the eligibility walk needs. */
export interface UltracacheEligibilityOptions {
  /** Tasks whose executor ships a custom hasher. */
  customHasherTaskIds?: Array<string>
  continuousTaskIds?: Array<string>
}

/**
 * How a target's tasks participate in Ultracache. Nx Cloud only: nothing in
 * the OSS runner records or applies IO, so every mode behaves as `Off` without
 * it.
 */
export declare const enum UltracacheMode {
  /**
   * Record IO and let the recording stand in for the target's declared
   * inputs and outputs. The default.
   */
  On = 'on',
  /**
   * Record IO and report undeclared reads and writes, but hash and cache
   * from what the target declared.
   */
  Warn = 'warn',
  /**
   * Reserved for failing the task on an undeclared read or write. Nothing
   * enforces that per target yet, so it behaves as `Warn` today.
   */
  Error = 'error',
  /** Record nothing, so no report is produced and nothing is applied. */
  Off = 'off',
}

export interface UltracacheReport {
  /** Task ids hashed from their Ultracache configuration. */
  used: Array<string>
  diagnostics: Array<UltracacheDiagnostic>
  resolution: UltracacheConfigurationResolution
}

export declare function unmatchedProjectPatterns(projectGraph: ExternalObject<HashingProjectGraph>, patterns: Array<string>): Array<string>

export interface UpdatedWorkspaceFiles {
  fileMap: FileMap
  externalReferences: NxWorkspaceFilesExternals
}

export declare function validateOutputs(outputs: Array<string>): void

export interface WatchEvent {
  path: string
  type: EventType
}

export interface WorkspaceContextOptions {
  /**
   * Keep the files current from a watcher the context owns. Watching
   * starts before the scan, so nothing written after construction is
   * missed. Off by default; ignored on wasm, which has no watcher.
   */
  watch?: boolean
  /**
   * Paths the watch reports even though a hardcoded ignore covers them,
   * as the daemon does for its own process file. They reach the event
   * stream only, never the files: the workspace ignore rules still decide
   * what enters those.
   */
  alwaysWatch?: Array<string>
}

/** Public NAPI error codes that are for Node */
export declare const enum WorkspaceErrors {
  ParseError = 'ParseError',
  Generic = 'Generic',
}

/** Queues JS's write to stdout or stderr, while the native orchestrator owns them */
export declare function writeTerminal(chunk: string | Buffer, stderr: boolean): void
export declare function writeNativeFileMapCache(cache: ExternalObject<NativeFileMapCache>, path: string): void

/**
 * Writes the graph cache files from the serialized graph, off the JS
 * thread. The file map is written only when a cache is given.
 */
export declare function writeNativeGraphCache(output: ExternalObject<NativeGraphOutput>, fileMapCache: ExternalObject<NativeFileMapCache> | null, paths: NativeGraphCachePaths, computedAt: number): Promise<void>
