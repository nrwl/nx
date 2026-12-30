import { NxJsonConfiguration } from '../config/nx-json';
import { ProjectGraph } from '../config/project-graph';
import { Task, TaskGraph } from '../config/task-graph';
import {
  ExternalObject,
  FileData,
  HasherOptions,
  hashArray,
  HashPlanner,
  UltracacheConfigurations,
  HashingProjectGraph,
  NxWorkspaceFilesExternals,
  TaskHasher,
  taskGraphReference,
  hasTaskInputSubscribers,
} from '../native';
import type { IgnoredIndexReader } from '../native';
import { transformProjectGraphForRust } from '../native/transform-objects';
import type { TaskPlanningContext } from './task-planning-context';
import { getRootTsConfigPath } from '../plugins/js/utils/typescript';
import { pruneTaskGraph } from '../tasks-runner/prune-task-graph';
import { readJsonFile } from '../utils/fileutils';
import { ultracacheEligibilityOptions } from '../ultracache/overrides';
import { PartialHash, SettledHashes, TaskHasherImpl } from './task-hasher';

export class NativeTaskHasherImpl implements TaskHasherImpl {
  hasher: TaskHasher;
  planner: HashPlanner;
  projectGraphRef: ExternalObject<HashingProjectGraph>;
  allWorkspaceFilesRef: ExternalObject<FileData[]>;
  projectFileMapRef: ExternalObject<Record<string, FileData[]>>;
  ignoredIndexRef: ExternalObject<IgnoredIndexReader>;
  options: HasherOptions | undefined;
  /**
   * Plans of the last up-front batch and the task graph they were built for.
   * The tasks that batch deferred hash from them later without planning again.
   */
  private upfrontPlans: {
    fingerprint: string;
    taskIds: Set<string>;
    plans: ReturnType<HashPlanner['getPlansReference']>;
  } | null = null;

  constructor(
    workspaceRoot: string,
    nxJson: NxJsonConfiguration,
    private readonly projectGraph: ProjectGraph,
    externals: NxWorkspaceFilesExternals,
    options: { selectivelyHashTsConfig: boolean },
    planningContext?: TaskPlanningContext
  ) {
    // A shared planner was built over its ref, so the two stay paired.
    this.projectGraphRef =
      planningContext?.projectGraphRef ??
      transformProjectGraphForRust(projectGraph);

    this.allWorkspaceFilesRef = externals.allWorkspaceFiles;
    this.projectFileMapRef = externals.projectFiles;
    this.ignoredIndexRef = externals.ignoredIndex;

    let tsconfig: { compilerOptions?: import('typescript').CompilerOptions } =
      {};
    let paths = {};
    let rootTsConfigPath = getRootTsConfigPath();
    if (rootTsConfigPath) {
      tsconfig = readJsonFile(rootTsConfigPath);
      paths = tsconfig.compilerOptions?.paths ?? {};
      if (tsconfig.compilerOptions?.paths) {
        delete tsconfig.compilerOptions.paths;
      }
    }

    this.planner =
      planningContext?.planner ?? new HashPlanner(nxJson, this.projectGraphRef);
    this.hasher = new TaskHasher(
      workspaceRoot,
      this.projectGraphRef,
      this.projectFileMapRef,
      this.allWorkspaceFilesRef,
      Buffer.from(JSON.stringify(tsconfig)),
      paths,
      rootTsConfigPath,
      options,
      this.ignoredIndexRef,
      this.planner
    );
  }

  async hashTask(
    task: Task,
    taskGraph: TaskGraph,
    env: NodeJS.ProcessEnv,
    cwd?: string,
    collectInputs?: boolean,
    ultracacheConfigurations?: UltracacheConfigurations
  ): Promise<PartialHash> {
    const hashes = await this.hashTasks(
      [task],
      taskGraph,
      { [task.id]: env },
      cwd,
      collectInputs,
      ultracacheConfigurations
    );
    return hashes[0];
  }

  async hashTasks(
    tasks: Task[],
    taskGraph: TaskGraph,
    perTaskEnvs: Record<string, NodeJS.ProcessEnv>,
    cwd?: string,
    collectInputs?: boolean,
    ultracacheConfigurations?: UltracacheConfigurations
  ): Promise<PartialHash[]> {
    const envs = perTaskEnvs as Record<string, Record<string, string>>;
    const shouldCollectInputs = collectInputs ?? hasTaskInputSubscribers();
    const resolvedCwd = cwd ?? process.cwd();
    const hashes: Record<string, PartialHash> = {};
    let unplanned = tasks.map((t) => t.id);
    const upfrontPlans = this.upfrontPlans;
    if (
      upfrontPlans &&
      unplanned.some((id) => upfrontPlans.taskIds.has(id)) &&
      upfrontPlans.fingerprint ===
        taskGraphFingerprint(taskGraph, ultracacheConfigurations)
    ) {
      Object.assign(
        hashes,
        this.hasher.hashPlansFor(
          upfrontPlans.plans,
          unplanned,
          envs,
          resolvedCwd,
          shouldCollectInputs
        )
      );
      unplanned = unplanned.filter((id) => !(id in hashes));
    }
    if (unplanned.length > 0) {
      const plans = this.plan(unplanned, taskGraph, ultracacheConfigurations);
      Object.assign(
        hashes,
        this.hasher.hashPlans(plans, envs, resolvedCwd, shouldCollectInputs)
      );
    }
    return tasks.map((t) => hashes[t.id]);
  }

  /**
   * `hashTasks`, with each task that fails to plan or hash in `errors`
   * instead of failing the rest
   */
  async hashTasksSettled(
    tasks: Task[],
    taskGraph: TaskGraph,
    perTaskEnvs: Record<string, NodeJS.ProcessEnv>,
    cwd?: string,
    collectInputs?: boolean,
    ultracacheConfigurations?: UltracacheConfigurations
  ): Promise<SettledHashes> {
    const envs = perTaskEnvs as Record<string, Record<string, string>>;
    const shouldCollectInputs = collectInputs ?? hasTaskInputSubscribers();
    const resolvedCwd = cwd ?? process.cwd();
    const settled: SettledHashes = { hashes: {}, errors: {} };
    const take = ({ hashes, errors }: SettledHashes) => {
      Object.assign(settled.hashes, hashes);
      Object.assign(settled.errors, errors);
    };
    let unplanned = tasks.map((t) => t.id);
    const upfrontPlans = this.upfrontPlans;
    if (
      upfrontPlans &&
      unplanned.some((id) => upfrontPlans.taskIds.has(id)) &&
      upfrontPlans.fingerprint ===
        taskGraphFingerprint(taskGraph, ultracacheConfigurations)
    ) {
      take(
        this.hasher.hashPlansSettled(
          upfrontPlans.plans,
          unplanned,
          envs,
          resolvedCwd,
          shouldCollectInputs
        )
      );
      unplanned = unplanned.filter(
        (id) => !(id in settled.hashes) && !(id in settled.errors)
      );
    }
    if (unplanned.length > 0) {
      const plans = this.plan(
        unplanned,
        taskGraph,
        ultracacheConfigurations,
        true
      );
      take(
        this.hasher.hashPlansSettled(
          plans,
          unplanned,
          envs,
          resolvedCwd,
          shouldCollectInputs
        )
      );
    }
    return settled;
  }

  /**
   * Plans through the native planner. With Ultracache configurations, the
   * tasks JS resolves as custom-hashed or opted out ride along so the
   * planner's eligibility walk withholds their entries.
   */
  private plan(
    taskIds: string[],
    taskGraph: TaskGraph,
    ultracacheConfigurations?: UltracacheConfigurations,
    settled = false
  ) {
    const graph = nativeTaskGraph(taskGraph);
    const getPlans = settled
      ? this.planner.getPlansReferenceSettled.bind(this.planner)
      : this.planner.getPlansReference.bind(this.planner);
    if (!ultracacheConfigurations) {
      return getPlans(taskIds, graph);
    }
    return getPlans(
      taskIds,
      graph,
      ultracacheConfigurations,
      ultracacheEligibilityOptions(this.projectGraph, taskGraph)
    );
  }

  async hashTasksUpfront(
    tasks: Task[],
    taskGraph: TaskGraph,
    perTaskEnvs: Record<string, NodeJS.ProcessEnv>,
    cwd?: string,
    collectInputs?: boolean,
    ultracacheConfigurations?: UltracacheConfigurations
  ): Promise<Record<string, PartialHash>> {
    const plans = this.plan(
      tasks.map((t) => t.id),
      taskGraph,
      ultracacheConfigurations
    );
    this.upfrontPlans = {
      fingerprint: taskGraphFingerprint(taskGraph, ultracacheConfigurations),
      taskIds: new Set(tasks.map((t) => t.id)),
      plans,
    };
    const shouldCollectInputs = collectInputs ?? hasTaskInputSubscribers();
    return this.hasher.hashPlansUpfront(
      plans,
      perTaskEnvs as Record<string, Record<string, string>>,
      cwd ?? process.cwd(),
      shouldCollectInputs
    );
  }
}

const nativeTaskGraphs = new WeakMap<
  TaskGraph,
  ReturnType<typeof taskGraphReference>
>();

/**
 * The graph converted for the planner once, not on every plan: a run plans
 * each wave against the whole graph. Pruned first, since N-API would convert
 * each task's result fields too, which the planner never reads.
 */
export function nativeTaskGraph(taskGraph: TaskGraph) {
  const pruned = pruneTaskGraph(taskGraph);
  let ref = nativeTaskGraphs.get(pruned);
  if (!ref) {
    ref = taskGraphReference(pruned);
    nativeTaskGraphs.set(pruned, ref);
  }
  return ref;
}

const nativeTaskGraphsWithoutOverrides = new WeakMap<
  TaskGraph,
  ReturnType<typeof taskGraphReference>
>();

/**
 * `nativeTaskGraph` for a reader of everything but the overrides, which can
 * hold values N-API cannot convert.
 */
export function nativeTaskGraphWithoutOverrides(taskGraph: TaskGraph) {
  const pruned = pruneTaskGraph(taskGraph);
  let ref = nativeTaskGraphsWithoutOverrides.get(pruned);
  if (!ref) {
    const tasks: TaskGraph['tasks'] = {};
    for (const id in pruned.tasks) {
      tasks[id] = { ...pruned.tasks[id], overrides: {} };
    }
    ref = taskGraphReference({ ...pruned, tasks });
    nativeTaskGraphsWithoutOverrides.set(pruned, ref);
  }
  return ref;
}

/**
 * Everything the planner reads from a task graph: each task's target and
 * outputs, and the graph's edges, plus the Ultracache overrides and configurations
 * the plans were built against. The project graph and nx.json are fixed for the life of a
 * hasher, so equal fingerprints mean equal plans. A run's
 * results (hash, timings) are left out so hashing one task does not
 * invalidate the plans of the rest.
 */
function taskGraphFingerprint(
  taskGraph: TaskGraph,
  ultracacheConfigurations?: UltracacheConfigurations
): string {
  const parts: string[] = [
    ultracacheConfigurations
      ? `${ultracacheConfigurations.commit}@${ultracacheConfigurations.resolution.fetchedAt}`
      : '',
  ];
  for (const id of Object.keys(taskGraph.tasks).sort()) {
    const task = taskGraph.tasks[id];
    if (ultracacheConfigurations) {
      // The snapshot pins the default. An explicit true can override a recorded false.
      parts.push(String(task.ultracache?.includeUnstableFiles));
    }
    parts.push(
      id,
      task.target.project,
      task.target.target,
      task.target.configuration ?? '',
      (task.outputs ?? []).join(','),
      (taskGraph.dependencies[id] ?? []).map((edge) => edge.id).join(','),
      (taskGraph.continuousDependencies[id] ?? [])
        .map((edge) => JSON.stringify([edge.id, edge.inputs === false]))
        .join(',')
    );
  }
  return hashArray(parts);
}
