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

export declare class ExternalObject<T> {
  readonly '': {
    readonly '': unique symbol
    [K: symbol]: T
  }
}

/** The WASI flavor this loader instantiates. */
export declare const __napiBindingTarget: 'wasm32-wasi'

export declare class FileLock {
  locked: boolean
  constructor(lockFilePath: string)
}

export declare class HashPlanInspector {
  constructor(allWorkspaceFiles: ExternalObject<Array<FileData>>, projectFileMap: ExternalObject<Record<string, Array<FileData>>>, workspaceRoot: string)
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

export declare class HashPlanner {
  constructor(nxJson: NxJson, projectGraph: ExternalObject<ProjectGraph>)
  /**
   * `configurations` is this run's Ultracache configurations; a task with an
   * eligible entry hashes its observed reads instead of its declared
   * filesets, except `always` ones.
   * `options` carries the task ids decided in JS, where executors and
   * target configuration are resolved.
   */
  getPlans(taskIds: Array<string>, taskGraph: TaskGraph, configurations?: UltracacheConfigurations | undefined | null, options?: UltracacheEligibilityOptions | undefined | null): Record<string, string[]>
  getPlansReference(taskIds: Array<string>, taskGraph: TaskGraph, configurations?: UltracacheConfigurations | undefined | null, options?: UltracacheEligibilityOptions | undefined | null): ExternalObject<Record<string, Array<HashInstruction>>>
}

export declare class IgnoredIndexReader {}

export declare class ImportResult {
  file: string
  sourceProject: string
  dynamicImportExpressions: Array<string>
  staticImportExpressions: Array<string>
}

export declare class NxConsolePreferences {
  constructor(homeDir: string)
  getAutoInstallPreference(): boolean | null
  setAutoInstallPreference(autoInstall: boolean): void
}

export declare class TaskHasher {
  constructor(workspaceRoot: string, projectGraph: ExternalObject<ProjectGraph>, projectFileMap: ExternalObject<Record<string, Array<FileData>>>, allWorkspaceFiles: ExternalObject<Array<FileData>>, tsConfig: Buffer, tsConfigPaths: Record<string, Array<string>>, rootTsconfigPath: string | undefined | null, options: HasherOptions | undefined | null, ignoredIndex: ExternalObject<IgnoredIndexReader>)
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
}

/**
 * One pinned version of a commit's configurations. Reads and caches only the
 * requested tasks, their distinct input lists, and the globs those lists use.
 */
export declare class UltracacheConfigurations {
  get commit(): string
  get resolution(): UltracacheConfigurationResolution
}

export declare class WorkspaceContext {
  constructor(workspaceRoot: string, cacheDir: string, options?: WorkspaceContextOptions | undefined | null)
  /**
   * Loads the files the last walk recorded instead of walking. For a
   * process whose host already walked, such as a plugin worker.
   */
  static fromArchive(workspaceRoot: string, cacheDir: string, options?: WorkspaceContextOptions | undefined | null): WorkspaceContext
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
   * batch is not published to subscribers.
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
  getFilesInDirectory(directory: string): Array<string>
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

export declare function affectedTasks(projectGraph: ExternalObject<ProjectGraph>, hashPlans: ExternalObject<Record<string, Array<HashInstruction>>>, taskGraph: TaskGraph, changedFiles: Array<string>, options: AffectedTasksOptions): AffectedTaskSelection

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

export declare function copy(src: string, dest: string): number

export interface DepsOutputsInput {
  dependentTasksOutputFiles: string
  transitive?: boolean
}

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
export declare function directlyTouchedProjects(projectGraph: ExternalObject<ProjectGraph>, touchedFiles: Array<string>): Array<string>

export interface EnvironmentInput {
  env: string
}

/**
 * The files an `includeIgnored` fileset group matches on disk, sorted.
 * Given the workspace's project roots, an entry skips projects nested below
 * the one it reads from, as hashing does.
 */
export declare function expandFilesInput(workspaceRoot: string, globs: Array<string>, projectRoots?: Array<string> | undefined | null): Array<string>

export declare function expandOutputs(directory: string, entries: Array<string>): Array<string>

export interface ExternalDependenciesInput {
  externalDependencies: Array<string>
}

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

export interface FileSetInput {
  fileset: string
  dependencies?: boolean
  /**
   * Hash the glob straight from disk (so gitignored/generated files count)
   * instead of the workspace file map.
   */
  includeIgnored?: boolean
  /**
   * Keep the matched files in the hash even when the task is hashed from
   * its ultracache recording.
   */
  always?: boolean
}

export declare function findImports(projectFileMap: Record<string, Array<string>>): Array<ImportResult>

export declare function getBinaryTarget(): string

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

export declare function hashArray(input: Array<string | undefined | null>): string

export interface HashDetails {
  value: string
  details: Record<string, string>
  /** Structured inputs used for hashing (file patterns, env vars, etc.) */
  inputs: HashInputs
}

export interface HasherOptions {
  selectivelyHashTsConfig: boolean
}

export declare function hashFile(file: string): string | null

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

/** A changed file that reached a task, and the input pattern it reached it by. */
export interface InputMatch {
  file: string
  /**
   * The fileset that matched. Absent for an instruction with no pattern to
   * name, such as the root tsconfig.
   */
  pattern?: string
}

export interface InputsInput {
  input: string
  /**
   * With `projects`: the selected projects' dependencies' `input`, as `^input`
   * resolves for each, instead of the projects' own files.
   */
  dependencies?: boolean
  projects?: string | Array<string>
  /**
   * Keep the files this input resolves to in the hash even when the task
   * is hashed from its ultracache recording.
   */
  always?: boolean
}

export declare function installNxConsole(): Promise<boolean>

export declare function installNxConsoleForEditor(editor: SupportedEditor): Promise<boolean>

export declare const IS_WASM: boolean

/**
 * Detects if the current process is being run by an AI agent.
 * Always returns false when running inside the Nx daemon, since the daemon
 * is a long-lived process that should not inherit AI agent behavior from
 * the client that connected to it.
 */
export declare function isAiAgent(): boolean

export declare function isEditorInstalled(editor: SupportedEditor): Promise<boolean>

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

export interface JsonInput {
  json: string
  fields?: Array<string>
  excludeFields?: Array<string>
  /**
   * Keep the file in the hash even when the task is hashed from its
   * ultracache recording.
   */
  always?: boolean
}

/**
 * Runs every locator and returns the touched project names, in locator order,
 * unsorted overall and with duplicates. Callers dedupe by walking the graph.
 *
 * Every branch is deterministic, and must stay so: this order reaches
 * `result.nodes` insertion order and so `nx show projects --affected`.
 */
export declare function locateTouchedProjects(projectGraph: ExternalObject<ProjectGraph>, nxJson: NxJson, touchedFiles: Array<string>, options: AffectedOptions, jsLocators: Array<(files: string[]) => Promise<string[]>>): Promise<Array<string>>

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

/**
 * `NX_NATIVE_EXPERIMENT=true` opts into native rewrites that are not the
 * default yet. The only reader of the variable. It ignores WASM: a feature
 * with no WASM build checks `IS_WASM` itself.
 */
export declare function nativeExperimentEnabled(): boolean

/** Stripped version of the NxJson interface for use in rust */
export interface NxJson {
  namedInputs?: Record<string, Array<InputsInput | string | FileSetInput | RuntimeInput | EnvironmentInput | ExternalDependenciesInput | DepsOutputsInput | WorkingDirectoryInput | JsonInput>>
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
 * wasm can't spawn a child process, so opening a browser is a no-op there. This
 * stub keeps `openUrl` exported on the wasm binding, so JS callers get the
 * documented `false` ("couldn't open") instead of a `TypeError` from calling a
 * missing export.
 */
export declare function openUrl(url: string): boolean

/** A workspace-relative file with the stamp it was left with. */
export interface OutputFile {
  path: string
  /**
   * `<mtime nanos>:<size>`, a string because the nanoseconds do not fit a
   * JavaScript number.
   */
  stamp: string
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

export interface Project {
  root: string
  namedInputs?: Record<string, Array<InputsInput | string | FileSetInput | RuntimeInput | EnvironmentInput | ExternalDependenciesInput | DepsOutputsInput | WorkingDirectoryInput | JsonInput>>
  tags?: Array<string>
  targets: Record<string, Target>
}

export interface ProjectGraph {
  nodes: Record<string, Project>
  dependencies: Record<string, Array<string>>
  externalNodes: Record<string, ExternalNode>
}

/**
 * The `files` (workspace-relative) that start with `#!`, each with its header
 * (see `read_shebang_header`), read in parallel and sorted by path. Files that
 * cannot be read are left out, as are entries that `join` would follow out of
 * the root (rooted, drive-prefixed, or climbing with `..`).
 */
export declare function readShebangHeaders(workspaceRoot: string, files: Array<string>): Array<ShebangFile>

export declare function remove(src: string): void

/**
 * The daemon's own socket. Per run — the directory name hashes the pid, and
 * clients read the daemon's path back out of the process cache rather than
 * deriving it.
 */
export declare function resolveDaemonSocketPath(workspaceRoot: string, env?: Record<string, string> | undefined | null): SocketDirDetails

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

export interface RuntimeInput {
  runtime: string
}

/**
 * A workspace file that starts with `#!`, with its header (see
 * `read_shebang_header`).
 */
export interface ShebangFile {
  file: string
  header: string
}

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

export declare const enum SupportedEditor {
  VSCode = 0,
  VSCodeInsiders = 1,
  Cursor = 2,
  Windsurf = 3,
  JetBrains = 4,
  Unknown = 5,
}

export interface Target {
  executor?: string
  inputs?: Array<InputsInput | string | FileSetInput | RuntimeInput | EnvironmentInput | ExternalDependenciesInput | DepsOutputsInput | WorkingDirectoryInput | JsonInput>
  outputs?: Array<string>
  options?: string
  configurations?: string
  parallelism?: boolean
  /** The workspace project a local `@nx/*` executor loads from. */
  executorProject?: string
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
   * `.nxignore` exclude, such as dependency outputs. Defaults to `true`.
   */
  includeUnstableFiles?: boolean
}

export declare function testOnlyTransferFileMap(projectFiles: Record<string, Array<FileData>>, nonProjectFiles: Array<FileData>): NxWorkspaceFilesExternals

/**
 * Transfer the project graph from the JS world to the Rust world, so that we can pass the project graph via memory quicker
 * This wont be needed once the project graph is created in Rust
 */
export declare function transferProjectGraph(projectGraph: ProjectGraph): ExternalObject<ProjectGraph>

/** The Ultracache configurations the Nx Cloud client read for HEAD, as JS hands them over. */
export interface UltracacheConfigurationImportOptions {
  requestedCommit: string
  /** `Record<taskId, { commit, inputs, outputs }>` as JSON. */
  configurationsJson: string
}

/** What was resolved for a commit; stored beside its entries. */
export interface UltracacheConfigurationResolution {
  requestedCommit: string
  fetchedAt: number
  tasks: number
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

export declare function unmatchedProjectPatterns(projectGraph: ExternalObject<ProjectGraph>, patterns: Array<string>): Array<string>

export interface UpdatedWorkspaceFiles {
  fileMap: FileMap
  externalReferences: NxWorkspaceFilesExternals
}

export declare function validateOutputs(outputs: Array<string>): void

export interface WorkingDirectoryInput {
  workingDirectory: string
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
