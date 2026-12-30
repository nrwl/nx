import {
  FileData,
  ProjectGraph,
  ProjectGraphProjectNode,
} from '../config/project-graph';
import { NxJsonConfiguration } from '../config/nx-json';
import { Task, TaskGraph } from '../config/task-graph';
import type { DaemonClient } from '../daemon/client/daemon-client';
import { hashArray } from './file-hasher';
import type {
  InputDefinition,
  JsonInput,
} from '../config/workspace-json-project-json';
import { minimatch } from 'minimatch';
import { escapeGlob } from '../utils/globs';
import {
  BuiltNativeTaskHasherImpl,
  NativeTaskHasherImpl,
  readRootTsConfig,
} from './native-task-hasher-impl';
import { buildGlobalTaskHasherOverGraph } from '../native/transform-objects';
import type { TaskPlanningContext } from './task-planning-context';
import { workspaceRoot } from '../utils/workspace-root';
import {
  HashInputs,
  UltracacheConfigurations,
  NxWorkspaceFilesExternals,
  hasTaskInputSubscribers,
} from '../native';
import type { TaskHasher as NativeTaskHasher } from '../native';
import type { UltracacheConfigurationVersion } from '../daemon/message-types/messages';

// Re-export HashInputs from native module for public API
export { HashInputs };

/**
 * A data structure returned by the default hasher.
 */
export interface PartialHash {
  value: string;
  details: {
    [name: string]: string;
  };
  inputs: HashInputs;
}

/**
 * A data structure returned by the default hasher.
 */
export interface Hash {
  value: string;
  details: {
    command: string;
    nodes: { [name: string]: string };
    implicitDeps?: { [fileName: string]: string };
    runtime?: { [input: string]: string };
  };
  inputs?: HashInputs;
}

export interface TaskHasher {
  /**
   * @deprecated use hashTask(task:Task, taskGraph: TaskGraph, env: NodeJS.ProcessEnv) instead. This will be removed in v20
   * @param task
   */
  hashTask(task: Task): Promise<Hash>;

  /**
   * @deprecated use hashTask(task:Task, taskGraph: TaskGraph, env: NodeJS.ProcessEnv) instead. This will be removed in v20
   */
  hashTask(task: Task, taskGraph: TaskGraph): Promise<Hash>;

  hashTask(
    task: Task,
    taskGraph: TaskGraph,
    env: NodeJS.ProcessEnv,
    cwd?: string
  ): Promise<Hash>;

  /**
   * @deprecated pass `perTaskEnvs` keyed by `task.id` instead — hashing
   * every task against one shared env produces the wrong cache key when
   * tasks have per-project/target `.env` files or custom hashers that
   * read env. Will be removed in v22.
   */
  hashTasks(
    tasks: Task[],
    taskGraph: TaskGraph,
    env: NodeJS.ProcessEnv,
    cwd?: string
  ): Promise<Hash[]>;

  /**
   * Hash `tasks`. `perTaskEnvs` must contain an entry keyed by `task.id`
   * for every task in `tasks` — task-specific env (per-project/target
   * `.env` files, custom-hasher env reads) participates in the hash, so
   * a shared env across tasks would compute the wrong cache key when
   * tasks actually differ.
   */
  hashTasks(
    tasks: Task[],
    taskGraph: TaskGraph,
    perTaskEnvs: Record<string, NodeJS.ProcessEnv>,
    cwd?: string
  ): Promise<Hash[]>;

  /**
   * Hash the tasks whose hash needs no output of another task, keyed by
   * task id. A task absent from the result hashes once the tasks it reads
   * from have run.
   */
  hashTasksUpfront(
    tasks: Task[],
    taskGraph: TaskGraph,
    perTaskEnvs: Record<string, NodeJS.ProcessEnv>,
    cwd?: string
  ): Promise<Record<string, Hash>>;
}

/** Each hashed task's partial hash, and each failed task's error */
export interface SettledHashes {
  hashes: Record<string, PartialHash>;
  errors: Record<string, string>;
}

export interface TaskHasherImpl {
  /**
   * Hash `tasks` where each task is keyed in `perTaskEnvs` by `task.id`.
   * Every task must have an entry — callers who want to hash against a
   * single shared env should construct `{ [task.id]: env }` for every
   * task.
   */
  hashTasks(
    tasks: Task[],
    taskGraph: TaskGraph,
    perTaskEnvs: Record<string, NodeJS.ProcessEnv>,
    cwd?: string,
    collectInputs?: boolean,
    ultracacheConfigurations?: UltracacheConfigurations
  ): Promise<PartialHash[]>;

  hashTask(
    task: Task,
    taskGraph: TaskGraph,
    env: NodeJS.ProcessEnv,
    cwd?: string,
    collectInputs?: boolean,
    ultracacheConfigurations?: UltracacheConfigurations
  ): Promise<PartialHash>;

  /**
   * `hashTasks`, with each task that fails in `errors` instead of failing
   * the rest
   */
  hashTasksSettled(
    tasks: Task[],
    taskGraph: TaskGraph,
    perTaskEnvs: Record<string, NodeJS.ProcessEnv>,
    cwd?: string,
    collectInputs?: boolean,
    ultracacheConfigurations?: UltracacheConfigurations
  ): Promise<SettledHashes>;

  hashTasksUpfront(
    tasks: Task[],
    taskGraph: TaskGraph,
    perTaskEnvs: Record<string, NodeJS.ProcessEnv>,
    cwd?: string,
    collectInputs?: boolean,
    ultracacheConfigurations?: UltracacheConfigurations
  ): Promise<Record<string, PartialHash>>;
}

export type Hasher = TaskHasher;

/**
 * Normalize the legacy single-env `hashTasks(tasks, taskGraph, env)`
 * signature to the per-task-env shape. External plugins still call the
 * legacy shape, so `InProcessTaskHasher` and `DaemonBasedTaskHasher`
 * detect at runtime and broadcast the shared env across every task.
 *
 * Detection is by value shape: `NodeJS.ProcessEnv` values are strings
 * (or undefined), `perTaskEnvs` values are objects.
 */
function normalizePerTaskEnvs(
  tasks: Task[],
  arg: NodeJS.ProcessEnv | Record<string, NodeJS.ProcessEnv>
): Record<string, NodeJS.ProcessEnv> {
  for (const value of Object.values(arg)) {
    if (value === undefined) continue;
    if (typeof value === 'object') {
      return arg as Record<string, NodeJS.ProcessEnv>;
    }
    // First defined value is a string — legacy env; broadcast it.
    const env = arg as NodeJS.ProcessEnv;
    const perTaskEnvs: Record<string, NodeJS.ProcessEnv> = {};
    for (const task of tasks) perTaskEnvs[task.id] = env;
    return perTaskEnvs;
  }
  // Empty or all-undefined: treat as perTaskEnvs — safe because the
  // Rust-side check will surface a clear error if entries are missing.
  return arg as Record<string, NodeJS.ProcessEnv>;
}

export class DaemonBasedTaskHasher implements TaskHasher {
  constructor(
    private readonly daemonClient: DaemonClient,
    private readonly runnerOptions: any,
    private readonly ultracacheConfigurationsVersion?: UltracacheConfigurationVersion
  ) {}

  async hashTasks(
    tasks: Task[],
    taskGraph: TaskGraph,
    envOrPerTaskEnvs: NodeJS.ProcessEnv | Record<string, NodeJS.ProcessEnv>
  ): Promise<Hash[]> {
    const collectInputs = hasTaskInputSubscribers();
    return this.daemonClient.hashTasks(
      this.runnerOptions,
      tasks,
      taskGraph,
      normalizePerTaskEnvs(tasks, envOrPerTaskEnvs),
      process.cwd(),
      collectInputs,
      this.ultracacheConfigurationsVersion
    );
  }

  /** Makes the Rust client, which Rust then reaches itself */
  reachesDaemonFromRust() {
    return !!this.daemonClient.nativeBinding?.();
  }

  async hashTasksUpfront(
    tasks: Task[],
    taskGraph: TaskGraph,
    perTaskEnvs: Record<string, NodeJS.ProcessEnv>
  ): Promise<Record<string, Hash>> {
    const collectInputs = hasTaskInputSubscribers();
    return this.daemonClient.hashTasksUpfront(
      this.runnerOptions,
      tasks,
      taskGraph,
      perTaskEnvs,
      process.cwd(),
      collectInputs,
      this.ultracacheConfigurationsVersion
    );
  }

  async hashTask(
    task: Task,
    taskGraph?: TaskGraph,
    env?: NodeJS.ProcessEnv
  ): Promise<Hash> {
    return (
      await this.hashTasks([task], taskGraph!, {
        [task.id]: env ?? process.env,
      })
    )[0];
  }
}

/** Hashers that only forward to another, as `run-command`'s does */
const forwarders = new WeakMap<TaskHasher, TaskHasher>();

export function forwardsTo<T extends TaskHasher>(
  forwarder: T,
  hasher: TaskHasher
): T {
  forwarders.set(forwarder, hasher);
  return forwarder;
}

let globalTaskHasher: TaskHasher | undefined;

/** What tells the daemon which of the commit's Ultracache configurations a run hashes from */
export function ultracacheConfigurationsVersionOf(
  ultracacheConfigurations?: UltracacheConfigurations
): UltracacheConfigurationVersion | undefined {
  return ultracacheConfigurations
    ? {
        commit: ultracacheConfigurations.commit,
        fetchedAt: ultracacheConfigurations.resolution.fetchedAt,
      }
    : undefined;
}

/**
 * Has Rust build its global task hasher, where its driver and orchestrator run, and returns
 * the JS hasher over the one it picked: the daemon's, or one in this process.
 * For `createTaskHasher` alone: a hasher made with `new`, as the daemon and
 * Nx Cloud's hasher adapter make theirs, must not replace the run's.
 */
export function createGlobalTaskHasher(
  daemonClient: DaemonClient,
  projectGraph: ProjectGraph,
  nxJson: NxJsonConfiguration,
  runnerOptions?: any,
  ultracacheConfigurations?: UltracacheConfigurations,
  planningContext?: TaskPlanningContext
): InProcessTaskHasher | DaemonBasedTaskHasher {
  const inProcess = buildGlobalTaskHasherOverGraph(
    {
      workspaceRoot,
      nxJson,
      runnerOptions: runnerOptions ?? null,
      selectivelyHashTsConfig: runnerOptions?.selectivelyHashTsConfig ?? false,
    },
    projectGraph,
    readRootTsConfig,
    ultracacheConfigurations,
    planningContext?.planner
  );
  const hasher = inProcess
    ? new InProcessTaskHasher(
        projectGraph,
        nxJson,
        null,
        runnerOptions,
        planningContext,
        ultracacheConfigurations,
        inProcess
      )
    : new DaemonBasedTaskHasher(
        daemonClient,
        runnerOptions,
        ultracacheConfigurationsVersionOf(ultracacheConfigurations)
      );
  globalTaskHasher = hasher;
  return hasher;
}

export type GlobalTaskHasherKind =
  | { through: 'process'; plansFromUltracache: boolean }
  | { through: 'daemon' };

/**
 * Which kind of global task hasher `hasher` is, or null where Rust has another.
 * Ask right before the Rust call that reads it.
 */
export function globalTaskHasherKind(
  hasher: TaskHasher
): GlobalTaskHasherKind | null {
  const inner = forwarders.get(hasher) ?? hasher;
  if (inner !== globalTaskHasher) {
    return null;
  }
  if (inner instanceof InProcessTaskHasher) {
    return {
      through: 'process',
      plansFromUltracache: inner.plansFromUltracache(),
    };
  }
  return (inner as DaemonBasedTaskHasher).reachesDaemonFromRust()
    ? { through: 'daemon' }
    : null;
}

export class InProcessTaskHasher implements TaskHasher {
  private taskHasher: BuiltNativeTaskHasherImpl;

  constructor(
    private readonly projectGraph: ProjectGraph,
    private readonly nxJson: NxJsonConfiguration,
    private readonly externalRustReferences: NxWorkspaceFilesExternals | null,
    private readonly options: any,
    private readonly planningContext?: TaskPlanningContext,
    /** This run's Ultracache configurations; the daemon passes them per request instead. */
    private readonly ultracacheConfigurations?: UltracacheConfigurations,
    /** Rust's global task hasher, which this then hashes through instead of building one */
    builtInRust?: NativeTaskHasher
  ) {
    if (builtInRust) {
      this.taskHasher = new BuiltNativeTaskHasherImpl(
        builtInRust,
        projectGraph
      );
      return;
    }
    if (!externalRustReferences) {
      throw new Error('Task hashing requires workspace file references.');
    }
    this.taskHasher = new NativeTaskHasherImpl(
      workspaceRoot,
      this.nxJson,
      this.projectGraph,
      externalRustReferences,
      {
        selectivelyHashTsConfig: this.options?.selectivelyHashTsConfig ?? false,
      },
      this.planningContext
    );
  }

  /** Whether this hasher's planner plans from this run's Ultracache configurations */
  plansFromUltracache() {
    return !!this.ultracacheConfigurations;
  }

  async hashTasks(
    tasks: Task[],
    taskGraph: TaskGraph,
    envOrPerTaskEnvs: NodeJS.ProcessEnv | Record<string, NodeJS.ProcessEnv>,
    cwd?: string,
    collectInputs?: boolean,
    ultracacheConfigurations?: UltracacheConfigurations
  ): Promise<Hash[]> {
    const hashes = await this.taskHasher.hashTasks(
      tasks,
      taskGraph,
      normalizePerTaskEnvs(tasks, envOrPerTaskEnvs),
      cwd ?? process.cwd(),
      collectInputs,
      ultracacheConfigurations ?? this.ultracacheConfigurations
    );
    return tasks.map((task, index) =>
      this.createHashDetails(task, hashes[index])
    );
  }

  /** `hashTasks`, answering each task with its hash or its error */
  async hashTasksSettled(
    tasks: Task[],
    taskGraph: TaskGraph,
    perTaskEnvs: Record<string, NodeJS.ProcessEnv>,
    cwd?: string,
    collectInputs?: boolean,
    ultracacheConfigurations?: UltracacheConfigurations
  ): Promise<Array<Hash | { error: string }>> {
    const { hashes, errors } = await this.taskHasher.hashTasksSettled(
      tasks,
      taskGraph,
      perTaskEnvs,
      cwd ?? process.cwd(),
      collectInputs,
      ultracacheConfigurations ?? this.ultracacheConfigurations
    );
    return tasks.map((task) => {
      if (task.id in errors) {
        return { error: errors[task.id] };
      }
      try {
        return this.createHashDetails(task, hashes[task.id]);
      } catch (e) {
        return { error: e instanceof Error ? e.message : String(e) };
      }
    });
  }

  async hashTasksUpfront(
    tasks: Task[],
    taskGraph: TaskGraph,
    perTaskEnvs: Record<string, NodeJS.ProcessEnv>,
    cwd?: string,
    collectInputs?: boolean,
    ultracacheConfigurations?: UltracacheConfigurations
  ): Promise<Record<string, Hash>> {
    const hashes = await this.taskHasher.hashTasksUpfront(
      tasks,
      taskGraph,
      perTaskEnvs,
      cwd ?? process.cwd(),
      collectInputs,
      ultracacheConfigurations ?? this.ultracacheConfigurations
    );
    const result: Record<string, Hash> = {};
    for (const task of tasks) {
      if (hashes[task.id]) {
        result[task.id] = this.createHashDetails(task, hashes[task.id]);
      }
    }
    return result;
  }

  async hashTask(
    task: Task,
    taskGraph?: TaskGraph,
    env?: NodeJS.ProcessEnv,
    cwd?: string,
    collectInputs?: boolean,
    ultracacheConfigurations?: UltracacheConfigurations
  ): Promise<Hash> {
    const res = await this.taskHasher.hashTask(
      task,
      taskGraph!,
      env ?? process.env,
      cwd ?? process.cwd(),
      collectInputs,
      ultracacheConfigurations ?? this.ultracacheConfigurations
    );
    return this.createHashDetails(task, res);
  }

  private createHashDetails(task: Task, res: PartialHash): Hash {
    const command = hashTaskCommand(task);
    return {
      value: hashArray([res.value, command]),
      details: {
        command,
        nodes: res.details,
        implicitDeps: {},
        runtime: {},
      },
      inputs: res.inputs,
    };
  }
}

/** The part of a task's hash that `createHashDetails` adds to the planned hash */
export function hashTaskCommand(task: Task): string {
  return hashArray([
    task.target.project ?? '',
    task.target.target ?? '',
    task.target.configuration ?? '',
    sortedOverridesJson(task),
  ]);
}

/** A task's overrides as `hashTaskCommand` hashes them */
export function sortedOverridesJson(task: Task): string {
  const overrides = { ...task.overrides };
  delete overrides['__overrides_unparsed__'];
  const sortedOverrides: Record<string, unknown> = {};
  for (let k of Object.keys(overrides).sort()) {
    sortedOverrides[k] = overrides[k];
  }
  return JSON.stringify(sortedOverrides);
}

export type ExpandedSelfInput =
  | { fileset: string }
  | { runtime: string }
  | { env: string }
  | { externalDependencies: string[] }
  | { workingDirectory: 'relative' | 'absolute' }
  | JsonInput;
export type ExpandedDepsOutput = {
  dependentTasksOutputFiles: string;
  transitive?: boolean;
};
export type ExpandedInput = ExpandedSelfInput | ExpandedDepsOutput;
const DEFAULT_INPUTS: ReadonlyArray<InputDefinition> = [
  {
    input: 'default',
  },
  {
    dependencies: true,
    input: 'default',
  },
];

export function getNamedInputs(
  nxJson: NxJsonConfiguration,
  project: ProjectGraphProjectNode
) {
  return {
    default: [{ fileset: '{projectRoot}/**/*' }],
    ...nxJson.namedInputs,
    ...project.data.namedInputs,
  };
}

export function getTargetInputs(
  nxJson: NxJsonConfiguration,
  projectNode: ProjectGraphProjectNode,
  target: string
) {
  const namedInputs = getNamedInputs(nxJson, projectNode);

  const targetData = projectNode.data.targets?.[target];
  if (!targetData) {
    throw new Error(`Project "${projectNode.name}" has no target "${target}".`);
  }
  const inputs = splitInputsIntoSelfAndDependencies(
    targetData.inputs || DEFAULT_INPUTS,
    namedInputs
  );

  const selfInputs = extractPatternsFromFileSets(inputs.selfInputs);

  const dependencyInputs = [
    ...extractPatternsFromFileSets(
      inputs.depsInputs
        .map((s) => expandNamedInput(s.input, namedInputs))
        .flat()
    ),
    ...inputs.depsFilesets.map((d) => d.fileset),
  ];

  return { selfInputs, dependencyInputs };
}

export function extractPatternsFromFileSets(
  inputs: readonly ExpandedInput[]
): string[] {
  return inputs
    .filter((c): c is { fileset: string } => 'fileset' in c && !!c.fileset)
    .map((c) => c.fileset);
}

export function getInputs(
  task: Task,
  projectGraph: ProjectGraph,
  nxJson: NxJsonConfiguration
) {
  const projectNode = projectGraph.nodes[task.target.project];
  const namedInputs = getNamedInputs(nxJson, projectNode);
  const targetData = projectNode.data.targets?.[task.target.target];
  if (!targetData) {
    throw new Error(
      `Project "${projectNode.name}" has no target "${task.target.target}".`
    );
  }
  // See `getTargetInputs` — graph construction already merged any
  // matching target-default's `inputs` onto `targetData.inputs`, so a
  // separate `targetDefaults` lookup here would either repeat that
  // work or drift from it.
  const { selfInputs, depsInputs, depsOutputs, projectInputs, depsFilesets } =
    splitInputsIntoSelfAndDependencies(
      targetData.inputs || (DEFAULT_INPUTS as any),
      namedInputs
    );
  return { selfInputs, depsInputs, depsOutputs, projectInputs, depsFilesets };
}

export function splitInputsIntoSelfAndDependencies(
  inputs: ReadonlyArray<InputDefinition | string>,
  namedInputs: { [inputName: string]: ReadonlyArray<InputDefinition | string> }
): {
  depsInputs: { input: string; dependencies: true }[];
  projectInputs: { input: string; projects: string[]; dependencies?: true }[];
  selfInputs: ExpandedSelfInput[];
  depsOutputs: ExpandedDepsOutput[];
  depsFilesets: { fileset: string; dependencies: true }[];
} {
  const depsInputs: { input: string; dependencies: true }[] = [];
  const projectInputs: {
    input: string;
    projects: string[];
    dependencies?: true;
  }[] = [];
  const depsFilesets: { fileset: string; dependencies: true }[] = [];
  const selfInputs = [];
  for (const d of inputs) {
    if (typeof d === 'string') {
      if (d.startsWith('^')) {
        const rest = d.substring(1);
        if (
          rest.startsWith('{projectRoot}') ||
          rest.startsWith('{workspaceRoot}')
        ) {
          depsFilesets.push({ fileset: rest, dependencies: true });
        } else {
          depsInputs.push({ input: rest, dependencies: true });
        }
      } else {
        selfInputs.push(d);
      }
    } else {
      if ('fileset' in d && 'dependencies' in d && d.dependencies) {
        depsFilesets.push({
          fileset: (d as { fileset: string; dependencies: true }).fileset,
          dependencies: true,
        });
      } else if (
        'input' in d &&
        !('fileset' in d) &&
        (('dependencies' in d && d.dependencies && !('projects' in d)) ||
          // TODO(v25): remove the 'dependencies' magic string (NXC-5157)
          ('projects' in d &&
            typeof d.projects === 'string' &&
            d.projects === 'dependencies'))
      ) {
        depsInputs.push({
          input: d.input,
          dependencies: true,
        });
      } else if (
        'input' in d &&
        !('fileset' in d) &&
        'projects' in d &&
        d.projects &&
        // TODO(v25): remove the 'self' magic string (NXC-5157)
        !(d.projects === 'self')
      ) {
        projectInputs.push({
          input: d.input,
          projects: Array.isArray(d.projects) ? d.projects : [d.projects],
          ...('dependencies' in d && d.dependencies
            ? { dependencies: true }
            : {}),
        });
      } else {
        selfInputs.push(d);
      }
    }
  }
  const expandedInputs = expandSingleProjectInputs(selfInputs, namedInputs);
  return {
    depsInputs,
    projectInputs,
    selfInputs: expandedInputs.filter(isSelfInput),
    depsOutputs: expandedInputs.filter(isDepsOutput),
    depsFilesets,
  };
}

export function isSelfInput(input: ExpandedInput): input is ExpandedSelfInput {
  return !('dependentTasksOutputFiles' in input);
}

export function isDepsOutput(
  input: ExpandedInput
): input is ExpandedDepsOutput {
  return 'dependentTasksOutputFiles' in input;
}

export function expandSingleProjectInputs(
  inputs: ReadonlyArray<InputDefinition | string>,
  namedInputs: { [inputName: string]: ReadonlyArray<InputDefinition | string> }
): ExpandedInput[] {
  const expanded: ExpandedInput[] = [];
  for (const d of inputs) {
    if (typeof d === 'string') {
      if (d.startsWith('^'))
        throw new Error(`namedInputs definitions cannot start with ^`);

      if (namedInputs[d]) {
        expanded.push(...expandNamedInput(d, namedInputs));
      } else {
        expanded.push({ fileset: d });
      }
    } else {
      if ((d as any).projects || (d as any).dependencies) {
        throw new Error(
          `namedInputs definitions can only refer to other namedInputs definitions within the same project.`
        );
      }
      if (isExpandedInput(d)) {
        expanded.push(d);
      } else {
        expanded.push(...expandNamedInput((d as any).input, namedInputs));
      }
    }
  }
  return expanded;
}

function isExpandedInput(d: InputDefinition): d is ExpandedInput {
  return !!(
    ('fileset' in d && d.fileset) ||
    ('env' in d && d.env) ||
    ('runtime' in d && d.runtime) ||
    ('externalDependencies' in d && d.externalDependencies) ||
    ('dependentTasksOutputFiles' in d && d.dependentTasksOutputFiles) ||
    ('workingDirectory' in d && d.workingDirectory) ||
    ('json' in d && d.json)
  );
}

export function expandNamedInput(
  input: string,
  namedInputs: { [inputName: string]: ReadonlyArray<InputDefinition | string> }
): ExpandedInput[] {
  namedInputs ||= {};
  if (!namedInputs[input]) throw new Error(`Input '${input}' is not defined`);
  return expandSingleProjectInputs(namedInputs[input], namedInputs);
}

export function filterUsingGlobPatterns(
  root: string,
  files: FileData[],
  patterns: string[]
): FileData[] {
  const escapedRoot = escapeGlob(root);
  const filesetWithExpandedProjectRoot = patterns
    .map((f) => f.replace('{projectRoot}', escapedRoot))
    .map((r) => {
      // handling root level projects that create './' pattern that doesn't work with minimatch
      if (r.startsWith('./')) return r.substring(2);
      if (r.startsWith('!./')) return '!' + r.substring(3);
      return r;
    });

  const positive: string[] = [];
  const negative: string[] = [];
  for (const p of filesetWithExpandedProjectRoot) {
    if (p.startsWith('!')) {
      negative.push(p);
    } else {
      positive.push(p);
    }
  }

  if (positive.length === 0 && negative.length === 0) {
    return files;
  }

  return files.filter((f) => {
    let matchedPositive = false;
    if (
      positive.length === 0 ||
      (positive.length === 1 && positive[0] === `${escapedRoot}/**/*`)
    ) {
      matchedPositive = true;
    } else {
      matchedPositive = positive.some((pattern) => minimatch(f.file, pattern));
    }

    if (!matchedPositive) return false;

    return negative.every((pattern) => minimatch(f.file, pattern));
  });
}
