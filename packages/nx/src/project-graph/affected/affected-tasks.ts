import { NxJsonConfiguration, TargetDependencies } from '../../config/nx-json';
import { ProjectGraph } from '../../config/project-graph';
import type { ProjectConfiguration } from '../../config/workspace-json-project-json';
import { TaskGraph } from '../../config/task-graph';
import {
  affectedTasks as nativeAffectedTasks,
  type AffectedTaskExplanation,
  type ExternalObject,
  type FileData,
  type FileRevisions,
  type UltracacheConfigurations,
} from '../../native';
import {
  applyUltracacheTaskDefaults,
  buildUltracacheOverrides,
  ultracacheEligibilityOptions,
} from '../../ultracache/overrides';
import type { UltracacheTaskDefaults } from '../../ultracache/fetch';
import {
  configurationsOf,
  type UltracacheConfigurationOutcome,
} from '../../ultracache/store';
import {
  createTaskGraph,
  createTaskGraphWithDependencyOverrides,
  filterTaskGraphToSelection,
} from '../../tasks-runner/create-task-graph';
import { runnableForTarget } from '../../utils/project-graph-utils';
import {
  getExecutorForTask,
  pruneToSelectedTasks,
} from '../../tasks-runner/utils';
import {
  createProjectGraphAsync,
  readProjectsConfigurationFromProjectGraph,
} from '../project-graph';
import { getFileMap } from '../build-project-graph';
import { createProjectRootMappings } from '../utils/find-project-for-path';
import { getNxWorkspaceFilesFromContext } from '../../utils/workspace-context';
import {
  calculateFileChanges,
  FileChange,
  readPackageJson,
} from '../file-utils';
import type { ChangedFileStatus, NxArgs } from '../../utils/command-line-utils';
import { findMatchingProjects } from '../../utils/find-matching-projects';
import { logger } from '../../utils/logger';
import { isDaemonProjectGraphError, ProjectGraphError } from '../error-types';
import {
  hydrateExplanation,
  type AffectedExplanation,
  type AffectedReason,
  type InputsReason,
  type InternedExplanation,
} from './affected-reasons';
import { workspaceRoot } from '../../utils/workspace-root';
import { DelayedSpinner } from '../../utils/delayed-spinner';
import { ProgressTopics } from '../../utils/progress-topics';
import {
  createTaskPlanningContext,
  TaskPlanningContext,
} from '../../hasher/task-planning-context';
import { DependencyChanges } from './affected-project-graph-models';
import type { TaskSelection } from '../../tasks-runner/run-command';
import { daemonClient } from '../../daemon/client';
import { isOnDaemon } from '../../daemon/is-on-daemon';
import { getProjectGlobPatterns } from './affected-projects';
import { lockFileDependencyChanges } from '../../plugins/js/project-graph/affected/lock-file-changes';
import { packageJsonDependencyChanges } from '../../plugins/js/project-graph/affected/npm-packages';
import { AUTO_AFFECTED_LOCK_FILES } from '../../plugins/js/lock-file/lock-file';
import type { UltracacheConfigurationVersion } from '../../daemon/message-types/messages';

/**
 * Whether `nx affected` selects the individual tasks whose inputs a change
 * reaches, rather than whole projects. `NX_LEGACY_AFFECTED` overrides
 * nx.json's `affected.legacy`.
 *
 * The run also executes the selected tasks' dependencies.
 */
export function selectsAffectedTasks(nxJson: NxJsonConfiguration): boolean {
  if (process.env.NX_LEGACY_AFFECTED === 'true') return false;
  if (process.env.NX_LEGACY_AFFECTED === 'false') return true;
  return !nxJson.affected?.legacy;
}

/** What to change so {@link selectsAffectedTasks} returns true, for error messages. */
export function taskGranularityRequirement(): string {
  return process.env.NX_LEGACY_AFFECTED === 'true'
    ? 'NX_LEGACY_AFFECTED unset or set to false'
    : 'affected.legacy unset or false in nx.json';
}

export interface AffectedTasksResult {
  /** The graph selection ran against, which the command should run with too. */
  projectGraph: ProjectGraph;
  /** Tasks that are themselves affected — NOT their dependency closure. */
  affectedTaskIds: Set<string>;
  /** The full, unpruned graph the answer was computed over. */
  taskGraph: TaskGraph;
  /** What the run executes: the affected tasks and what they depend on. */
  taskSelection: TaskSelection;
  /**
   * Why each task is affected, plus the tasks outside the selection that
   * carried the change to it, such as a `prebuild` under `-t build`. Only
   * when `explain` was asked for.
   */
  explanation?: AffectedExplanation;
}

export interface ComputeAffectedTasksOptions {
  /** Fetched when absent. Unused when the daemon selects; it returns its own graph. */
  projectGraph?: ProjectGraph;
  nxJson: NxJsonConfiguration;
  targets: string[];
  touchedFiles: FileChange[];
  /** Whether each touched file was added, edited or deleted, when it was diffed. */
  changedFileStatuses?: Record<string, ChangedFileStatus>;
  /** What `touchedFiles` was computed from, so the daemon reads the same diff. */
  fileChangeArgs?: FileChangeArgs;
  configuration?: string;
  overrides?: Record<string, unknown>;
  extraTargetDependencies?: TargetDependencies;
  excludeTaskDependencies?: boolean;
  /** `--exclude` project patterns. Their tasks leave the selection but still carry a change and run as dependencies. */
  exclude?: string[];
  packageJson?: any;
  /** This command's Ultracache configurations. Selection plans with them, as the run hashes with them. */
  ultracacheConfigurationOutcome?: UltracacheConfigurationOutcome | null;
  selectivelyHashTsConfig?: boolean;
  /** Whether to say why each task is affected, for `--explain`. */
  explain?: boolean;
}

export type FileChangeArgs = Pick<NxArgs, 'base' | 'head' | 'files'>;

/**
 * What selection needs from the command, reduced to plain data so the daemon
 * can run it. Anything read against the project graph, like `--exclude` and the
 * lockfile diff, is resolved by whichever process selects.
 */
export interface AffectedTasksRequest {
  targets: string[];
  changedFiles: string[];
  /**
   * Whether each changed file was added, edited or deleted. Unset for
   * `--files` and `--stdin`, which name files without a diff.
   */
  changedFileStatuses?: Record<string, ChangedFileStatus>;
  fileChangeArgs?: FileChangeArgs;
  configuration?: string;
  overrides: Record<string, unknown>;
  extraTargetDependencies: TargetDependencies;
  excludeTaskDependencies: boolean;
  exclude: string[];
  ultracacheConfigurationsVersion?: UltracacheConfigurationVersion;
  /** The runner's `selectivelyHashTsConfig`, which decides what the tsconfig hash reads. */
  selectivelyHashTsConfig?: boolean;
  /** Whether to return why each task is affected. Off, nothing is collected. */
  explain?: boolean;
}

/**
 * Selects the tasks a change reaches, rather than the projects that own a
 * changed file.
 *
 * The daemon normally selects when enabled, so its planner can reuse the
 * plans for hashing. A process-local Cloud resolver keeps selection here.
 */
export async function computeAffectedTasks(
  opts: ComputeAffectedTasksOptions
): Promise<AffectedTasksResult> {
  const request: AffectedTasksRequest = {
    targets: opts.targets,
    changedFiles: opts.touchedFiles.map((f) => f.file),
    changedFileStatuses: opts.changedFileStatuses,
    fileChangeArgs: opts.fileChangeArgs,
    configuration: opts.configuration,
    overrides: opts.overrides ?? {},
    extraTargetDependencies: opts.extraTargetDependencies ?? {},
    excludeTaskDependencies: opts.excludeTaskDependencies ?? false,
    exclude: opts.exclude ?? [],
    selectivelyHashTsConfig: opts.selectivelyHashTsConfig,
    explain: opts.explain,
  };
  const ultracacheConfigurations = configurationsOf(
    opts.ultracacheConfigurationOutcome ?? null
  );
  if (ultracacheConfigurations) {
    request.ultracacheConfigurationsVersion = {
      commit: ultracacheConfigurations.commit,
      fetchedAt: ultracacheConfigurations.resolution.fetchedAt,
    };
  }

  // A Cloud resolver is local to this invocation. If CI has forced the
  // daemon on, select here and send only the resulting tasks for hashing.
  const taskDefaults = opts.ultracacheConfigurationOutcome?.taskDefaults;
  const useDaemon = !isOnDaemon() && daemonClient.enabled();
  if (useDaemon && !taskDefaults) {
    try {
      const selection = await daemonClient.selectAffectedTasks(request);
      return {
        ...selection,
        affectedTaskIds: new Set(selection.affectedTaskIds),
        explanation:
          selection.explanation && hydrateExplanation(selection.explanation),
        taskSelection: {
          ...selection.taskSelection,
          ultracacheConfigurationOutcome: opts.ultracacheConfigurationOutcome,
        },
      };
    } catch (e) {
      if (isDaemonProjectGraphError(e)) {
        throw ProjectGraphError.fromDaemonProjectGraphError(e);
      }
      // Not rethrown: the graph fetch handles an unreachable daemon, and a
      // selection error recurs in-process below.
      logger.verbose(`Selecting affected tasks in the daemon failed: ${e}`);
    }
  }

  const projectGraph =
    opts.projectGraph ?? (await createProjectGraphAsync({ exitOnError: true }));
  const planningContext = createTaskPlanningContext(projectGraph, opts.nxJson);
  let projectFiles = getFileMap().rustReferences?.projectFiles;
  if (useDaemon && taskDefaults && ultracacheConfigurations && !projectFiles) {
    // A graph from the daemon has no local file map for the folder-state check.
    const { externalReferences } = await getNxWorkspaceFilesFromContext(
      workspaceRoot,
      Object.fromEntries(createProjectRootMappings(projectGraph.nodes)),
      false
    );
    projectFiles = externalReferences?.projectFiles;
  }
  const selection = await selectAffectedTasks(
    projectGraph,
    opts.nxJson,
    planningContext,
    request,
    {
      touchedFiles: opts.touchedFiles,
      packageJson: opts.packageJson,
      ultracacheConfigurations,
      taskDefaults,
      projectFiles,
    }
  );
  return {
    projectGraph,
    affectedTaskIds: selection.affectedTaskIds,
    taskGraph: selection.taskGraph,
    explanation:
      selection.explanation && hydrateExplanation(selection.explanation),
    taskSelection: {
      ...selection.taskSelection,
      // The planner remembers what selection planned, so the run's hashing reuses it.
      planningContext,
      ultracacheConfigurationOutcome: opts.ultracacheConfigurationOutcome,
    },
  };
}

/**
 * Plans the targets' full task graph and matches the changed paths against
 * every plan. No project-level prefilter: under Ultracache configurations a
 * task can read files no affected project owns. Shared by the client and the
 * daemon.
 */
export async function selectAffectedTasks(
  ...args: Parameters<typeof matchAffectedTasks>
): ReturnType<typeof matchAffectedTasks> {
  const spinner = new DelayedSpinner('Calculating affected tasks', {
    progressTopic: ProgressTopics.AffectedTasks,
  });
  try {
    return await matchAffectedTasks(...args);
  } finally {
    spinner.cleanup();
  }
}

async function matchAffectedTasks(
  projectGraph: ProjectGraph,
  nxJson: NxJsonConfiguration,
  planningContext: TaskPlanningContext,
  request: AffectedTasksRequest,
  {
    touchedFiles = calculateFileChanges(
      request.changedFiles,
      request.fileChangeArgs as NxArgs
    ),
    packageJson,
    ultracacheConfigurations,
    taskDefaults,
    projectFiles,
  }: {
    touchedFiles?: FileChange[];
    packageJson?: any;
    ultracacheConfigurations?: UltracacheConfigurations;
    taskDefaults?: UltracacheTaskDefaults;
    /** Each project's files in the file map the hash reads, for the folder-state check. */
    projectFiles?: ExternalObject<Record<string, FileData[]>>;
  } = {}
): Promise<{
  affectedTaskIds: Set<string>;
  taskGraph: TaskGraph;
  taskSelection: TaskSelection;
  explanation?: InternedExplanation;
}> {
  const { targets } = request;
  // Only projects that have one of the targets: with a single target,
  // createTaskGraph tries to create a task for projects that lack it and
  // createTask throws.
  const candidates = [...runnableForTarget(projectGraph.nodes, targets)];
  if (!candidates.length) {
    const empty: TaskGraph = {
      roots: [],
      tasks: {},
      dependencies: {},
      continuousDependencies: {},
    };
    return {
      affectedTaskIds: new Set(),
      taskGraph: empty,
      taskSelection: {
        taskGraph: empty,
        initiatingTaskIds: [],
        taskIds: [],
        ultracacheSkippedTaskIds: [],
      },
      explanation: request.explain
        ? {
            inputs: [],
            affected: {},
            upstream: {},
            touched: [],
            requested: { targets, total: 0 },
          }
        : undefined,
    };
  }

  const { taskGraph, dependencyOverrides } =
    createTaskGraphWithDependencyOverrides(
      projectGraph,
      request.extraTargetDependencies,
      candidates,
      targets,
      request.configuration,
      request.overrides,
      // Dependencies carry a change even when they won't run; `keep` drops them.
      false
    );
  applyUltracacheTaskDefaults(taskGraph, taskDefaults);
  const taskIds = Object.keys(taskGraph.tasks);
  const plans = ultracacheConfigurations
    ? planningContext.planner.getPlansReference(
        taskIds,
        taskGraph,
        ultracacheConfigurations,
        ultracacheEligibilityOptions(projectGraph, taskGraph)
      )
    : planningContext.planner.getPlansReference(taskIds, taskGraph);

  const dependencies = dependencyChanges(
    projectGraph,
    touchedFiles,
    nxJson,
    packageJson
  );
  const namedProjects = new Set(dependencies.projects);
  const projects =
    readProjectsConfigurationFromProjectGraph(projectGraph).projects;
  // TODO(v25): remove custom hasher support (NXC-5052).
  const customHashed = new Set(
    taskIds.filter((id) => hasCustomHasher(taskGraph.tasks[id], projects))
  );
  const options = {
    projectGlobPatterns: await getProjectGlobPatterns(nxJson),
    workspaceRoot,
    alwaysTouchedTaskIds: taskIds.filter(
      (id) =>
        namedProjects.has(taskGraph.tasks[id].target.project) ||
        customHashed.has(id)
    ),
    changedExternals: dependencies.externals,
    changedExternalTypes: dependencies.changedExternalTypes,
    excludedProjects: request.exclude.length
      ? findMatchingProjects(request.exclude, projectGraph.nodes)
      : [],
    targets,
    revisions: fileRevisions(request.fileChangeArgs),
    selectivelyHashTsConfig: request.selectivelyHashTsConfig ?? false,
    explain: request.explain ?? false,
    changedFileStatuses: request.changedFileStatuses,
  };
  const selection = nativeAffectedTasks(
    planningContext.projectGraphRef,
    plans,
    taskGraph,
    request.changedFiles,
    options,
    projectFiles
  );
  // The run builds from the owning projects, so only their requested tasks
  // take the CLI overrides there; every other task is a dependency.
  const owning = new Set(
    selection.affected.map((id) => taskGraph.tasks[id].target.project)
  );
  const initial = new Set(
    taskIds.filter((id) => {
      const { project, target } = taskGraph.tasks[id].target;
      return owning.has(project) && targets.includes(target);
    })
  );
  // Without dependencies the run builds its initial tasks and nothing else.
  const keep = request.excludeTaskDependencies
    ? selection.required.filter((id) => initial.has(id))
    : selection.required;

  let ultracacheSkippedTaskIds: string[] = [];
  if (ultracacheConfigurations) {
    // `--exclude` and `--exclude-task-dependencies` drop tasks with or without Ultracache.
    const runnable = new Set(
      taskIds.filter((id) => {
        const { project, target } = taskGraph.tasks[id].target;
        return (
          targets.includes(target) &&
          !options.excludedProjects.includes(project)
        );
      })
    );
    if (!request.excludeTaskDependencies) {
      // A Set visits what is added while iterating it.
      for (const id of runnable) {
        for (const dep of [
          ...(taskGraph.dependencies[id] ?? []),
          ...(taskGraph.continuousDependencies[id] ?? []),
        ]) {
          runnable.add(dep.id);
        }
      }
    }
    const kept = new Set(keep);
    ultracacheSkippedTaskIds = buildUltracacheOverrides(
      projectGraph,
      taskGraph,
      ultracacheConfigurations
    ).used.filter((id) => runnable.has(id) && !kept.has(id));
  }

  let runGraph = filterTaskGraphToSelection(
    projectGraph,
    taskGraph,
    dependencyOverrides,
    initial,
    new Set(keep)
  );
  if (!runGraph) {
    // When edges disagree on overrides, rebuild from the owning projects
    // but retain the same Ultracache settings selection planned with.
    runGraph = pruneToSelectedTasks(
      createTaskGraph(
        projectGraph,
        request.extraTargetDependencies,
        [...owning],
        targets,
        request.configuration,
        request.overrides,
        request.excludeTaskDependencies
      ),
      keep
    );
    if (taskDefaults) {
      for (const task of Object.values(runGraph.tasks)) {
        task.ultracache = taskGraph.tasks[task.id].ultracache;
      }
    }
  }

  return {
    affectedTaskIds: new Set(selection.affected),
    taskGraph,
    explanation: selection.explanation && {
      ...explainTasks(
        selection.affected,
        selection.explanation,
        dependencies,
        request.changedFiles,
        taskGraph,
        customHashed,
        keep
      ),
      requested: requestedTasks(taskIds, taskGraph, targets, options),
    },
    taskSelection: {
      taskGraph: runGraph,
      initiatingTaskIds: keep.filter((id) => initial.has(id)),
      taskIds: keep,
      ultracacheSkippedTaskIds,
    },
  };
}

/** Unset for `--files`, which names files without a diff to compare. */
function fileRevisions(
  args: FileChangeArgs | undefined
): FileRevisions | undefined {
  return args?.base && !args.files?.length
    ? { base: args.base, head: args.head }
    : undefined;
}

/**
 * A custom hasher hashes outside the task's plan, so no instruction says what
 * reaches it and the task is always selected. An executor that cannot be
 * resolved cannot run either, so it is left to the plan.
 */
function hasCustomHasher(
  task: TaskGraph['tasks'][string],
  projects: Record<string, ProjectConfiguration>
): boolean {
  try {
    return !!getExecutorForTask(task, projects).hasherFactory;
  } catch {
    return false;
  }
}

/**
 * A lockfile or package.json change reaches a hash as `External(name)`, a
 * package rather than a path, so it is handed to the plans as package names.
 */
/** Dependency changes, plus why each named project was named, for `--explain`. */
type NamedDependencyChanges = DependencyChanges & {
  named: Map<string, AffectedReason[]>;
  /** The changed file that moved each external, for naming it in a reason. */
  movedBy: Map<string, string>;
  /** The changed files that moved each ecosystem whole, unable to name packages. */
  ecosystemMovedBy: Map<string, string[]>;
};

function dependencyChanges(
  projectGraph: ProjectGraph,
  touchedFiles: FileChange[],
  nxJson: NxJsonConfiguration,
  packageJson: any = readPackageJson()
): NamedDependencyChanges {
  const lockFile = lockFileDependencyChanges(
    touchedFiles,
    projectGraph.nodes,
    nxJson,
    packageJson,
    projectGraph
  );
  const packageJsonChanges = packageJsonDependencyChanges(
    touchedFiles,
    nxJson,
    projectGraph
  );
  const changes = [lockFile, packageJsonChanges];

  const named = new Map<string, AffectedReason[]>();
  const name = (project: string, reason: AffectedReason) =>
    named.set(project, [...(named.get(project) ?? []), reason]);
  const changedLockFile = touchedFiles.find((f) =>
    (AUTO_AFFECTED_LOCK_FILES as readonly string[]).includes(f.file)
  )?.file;
  for (const project of lockFile.projects) {
    name(project, { kind: 'lockfile', file: changedLockFile });
  }
  for (const project of packageJsonChanges.projects) {
    name(project, {
      kind: 'npm-package',
      // The name package.json uses, which need not be the project's.
      package:
        projectGraph.nodes[project]?.data.metadata?.js?.packageName ?? project,
      file: 'package.json',
    });
  }

  const movedBy = new Map<string, string>();
  for (const external of packageJsonChanges.externals) {
    movedBy.set(external, 'package.json');
  }
  if (changedLockFile !== undefined) {
    for (const external of lockFile.externals) {
      movedBy.set(external, changedLockFile);
    }
  }
  const ecosystemMovedBy = new Map<string, string[]>();
  for (const [changes, file] of [
    [packageJsonChanges, 'package.json'],
    [lockFile, changedLockFile],
  ] as const) {
    if (file === undefined) continue;
    for (const ecosystem of changes.changedExternalTypes) {
      ecosystemMovedBy.set(ecosystem, [
        ...(ecosystemMovedBy.get(ecosystem) ?? []),
        file,
      ]);
    }
  }

  return {
    externals: [...new Set(changes.flatMap((c) => c.externals))],
    changedExternalTypes: [
      ...new Set(changes.flatMap((c) => c.changedExternalTypes)),
    ],
    projects: [...new Set(changes.flatMap((c) => c.projects))],
    named,
    movedBy,
    ecosystemMovedBy,
  };
}

/**
 * Why each selected task is in the answer, and why each task outside it that
 * a reason names as a producer is too.
 *
 * Every reason that applies is listed: a task can match a changed file, hash a package that
 * moved, and read an affected producer, all at once.
 */
function explainTasks(
  affected: string[],
  explanation: AffectedTaskExplanation,
  dependencies: NamedDependencyChanges,
  changedPaths: string[],
  taskGraph: TaskGraph,
  customHashed: Set<string>,
  /** What the run keeps: a reached task in it is listed even if nothing reads its outputs. */
  keep: string[]
): InternedExplanation {
  // What a plan hashing every external saw change.
  const dependencyFiles = changedPaths.filter(
    (file) =>
      file === 'package.json' ||
      (AUTO_AFFECTED_LOCK_FILES as readonly string[]).includes(file)
  );
  const named = dependencies.named;

  // Each matching instruction's reasons, built once and shared by every task
  // whose plan holds it.
  const inputs = explanation.inputMatches.map((matches) => {
    const reasons: AffectedReason[] = [];
    for (const match of matches.files) {
      reasons.push({
        kind: 'input-file',
        file: match.file,
        pattern: match.pattern,
      });
    }
    for (const pkg of matches.packages) {
      reasons.push({
        kind: 'npm-package',
        package: pkg,
        file: dependencies.movedBy.get(pkg),
      });
    }
    for (const ecosystem of matches.movedEcosystems) {
      // Only the files that could not be narrowed: a package.json naming its
      // packages beside an unreadable lockfile did not move everything.
      const files = dependencyFiles.filter((file) =>
        dependencies.ecosystemMovedBy.get(ecosystem)?.includes(file)
      );
      for (const file of files.length ? files : [undefined]) {
        reasons.push({ kind: 'moved-ecosystem', ecosystem, file });
      }
    }
    if (matches.allExternals) {
      for (const file of dependencyFiles) {
        reasons.push({ kind: 'external-dependencies', file });
      }
    }
    for (const file of matches.projectConfigs) {
      reasons.push({ kind: 'project-configuration', file });
    }
    return reasons;
  });

  const reasonsFor = (taskId: string): (AffectedReason | InputsReason)[] => {
    const forTask: (AffectedReason | InputsReason)[] = [];
    const matched = (explanation.taskInputMatches[taskId] ?? []).filter(
      (index) => inputs[index].length
    );
    if (matched.length) {
      forTask.push({ kind: 'inputs', inputs: matched });
    }

    // Only the reached producers: the walk records the edges it crossed.
    for (const producer of explanation.producersOf[taskId] ?? []) {
      forTask.push({ kind: 'dependent-output', producer });
    }

    const project = taskGraph.tasks[taskId]?.target.project;
    for (const reason of (project ? named.get(project) : undefined) ?? []) {
      forTask.push(reason);
    }
    if (customHashed.has(taskId)) {
      forTask.push({ kind: 'custom-hasher' });
    }

    // A deleted config seeded every task. Only worth saying when nothing
    // narrower applies, or it would repeat on every line.
    if (!forTask.length) {
      for (const file of explanation.deletedProjectConfigs) {
        forTask.push({ kind: 'deleted-project-configuration', file });
      }
    }

    return forTask;
  };

  const result: InternedExplanation = {
    inputs,
    affected: Object.fromEntries(affected.map((id) => [id, reasonsFor(id)])),
    upstream: {},
    touched: [],
  };
  // Reached: touched, or carried to through outputs, which leaves an edge.
  const reached = new Set([
    ...explanation.touched,
    ...Object.keys(explanation.producersOf),
  ]);
  for (const id of keep) {
    if (reached.has(id) && !(id in result.affected)) {
      result.upstream[id] = reasonsFor(id);
    }
  }
  const producers = [
    ...Object.keys(result.affected),
    ...Object.keys(result.upstream),
  ].flatMap((id) => explanation.producersOf[id] ?? []);
  for (let id = producers.pop(); id !== undefined; id = producers.pop()) {
    if (id in result.affected || id in result.upstream) continue;
    result.upstream[id] = reasonsFor(id);
    producers.push(...(explanation.producersOf[id] ?? []));
  }
  result.touched = explanation.touched.filter(
    (id) => id in result.affected || id in result.upstream
  );
  for (const [pkg, file] of dependencies.movedBy) {
    result.moved ??= {};
    (result.moved[file] ??= []).push(pkg);
  }
  return result;
}

/**
 * How many tasks of the requested targets selection chose among. Tasks of
 * excluded projects are left out, since they were never candidates.
 */
function requestedTasks(
  taskIds: string[],
  taskGraph: TaskGraph,
  targets: string[],
  options: { excludedProjects: string[] }
): AffectedExplanation['requested'] {
  const excluded = new Set(options.excludedProjects);
  return {
    targets,
    total: taskIds.filter((id) => {
      const { project, target } = taskGraph.tasks[id].target;
      return targets.includes(target) && !excluded.has(project);
    }).length,
  };
}
