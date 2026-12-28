import { NxJsonConfiguration, readNxJson } from '../config/nx-json';
import { ProjectGraph } from '../config/project-graph';
import { Task, TaskGraph } from '../config/task-graph';
import { toClientError } from '../daemon/client/native-client';
import {
  getUltracacheDeferredTaskIds,
  type UltracacheConfigurations,
  HashPlanner,
  TaskDetails,
  hashTasksUpfrontInProcess,
  hashTasksUpfrontThroughDaemon,
  hasTaskInputSubscribers,
  nativeExperimentEnabled,
  notifyTaskInputs,
  upfrontTaskEnvs,
} from '../native';
import { transformProjectGraphForRust } from '../native/transform-objects';
import { readProjectsConfigurationFromProjectGraph } from '../project-graph/project-graph';
import { pruneTaskGraph } from '../tasks-runner/prune-task-graph';
import {
  getTaskSpecificEnv,
  setTaskSpecificEnvs,
} from '../tasks-runner/task-env';
// TODO(v25): remove custom hasher support (NXC-5052).
import { getCustomHasher } from '../tasks-runner/utils';
import type { CustomHasher } from '../config/misc-interfaces';
import { ultracacheEligibilityOptions } from '../ultracache/overrides';
import { getDbConnection } from '../utils/db-connection';
import { workspaceRoot } from '../utils/workspace-root';
import {
  nativeTaskGraph,
  nativeTaskGraphWithoutOverrides,
} from './native-task-hasher-impl';
import {
  daemonHashingOf,
  getInputs,
  type Hash,
  nativeHashingOf,
  sortedOverridesJson,
  TaskHasher,
} from './task-hasher';

let taskDetails: TaskDetails;

export function getTaskDetails(): TaskDetails | null {
  if (!taskDetails) {
    taskDetails = new TaskDetails(getDbConnection());
  }
  return taskDetails;
}

export async function hashTasksThatDoNotDependOnOutputsOfOtherTasks(
  hasher: TaskHasher,
  projectGraph: ProjectGraph,
  taskGraph: TaskGraph,
  nxJson: NxJsonConfiguration,
  tasksDetails: TaskDetails | null,
  ultracacheConfigurations?: UltracacheConfigurations,
  /** The tasks to hash; an agent runs a few tasks of a larger task graph. */
  tasks?: Task[],
  /** For a run where nothing reads `task.hashDetails`, which the Rust drivers then leave unset. */
  skipHashDetails = false
): Promise<Set<string>> {
  performance.mark('hashMultipleTasks:start');

  const inRust = nativeExperimentEnabled();
  const nativeHashing = inRust ? nativeHashingOf(hasher) : null;
  const daemonHashing = inRust ? daemonHashingOf(hasher) : null;
  const deferred = nativeHashing
    ? hashTasksUpfrontInRust(
        nativeHashing,
        projectGraph,
        taskGraph,
        tasksDetails,
        ultracacheConfigurations,
        tasks,
        skipHashDetails
      )
    : daemonHashing
      ? await hashTasksUpfrontInRustThroughDaemon(
          daemonHashing,
          projectGraph,
          taskGraph,
          nxJson,
          tasksDetails,
          ultracacheConfigurations,
          tasks,
          skipHashDetails
        )
      : await hashTasksUpfrontInJs(
          hasher,
          projectGraph,
          taskGraph,
          nxJson,
          tasksDetails,
          ultracacheConfigurations,
          tasks
        );

  performance.mark('hashMultipleTasks:end');
  performance.measure(
    'hashMultipleTasks',
    'hashMultipleTasks:start',
    'hashMultipleTasks:end'
  );

  return deferred;
}

/** The driver in Rust: JS hands over only what Rust cannot read itself */
function hashTasksUpfrontInRust(
  {
    hasher,
    planner,
    ultracacheConfigurations: hasherConfigurations,
  }: NonNullable<ReturnType<typeof nativeHashingOf>>,
  projectGraph: ProjectGraph,
  taskGraph: TaskGraph,
  tasksDetails: TaskDetails | null,
  ultracacheConfigurations: UltracacheConfigurations | undefined,
  subset: Task[] | undefined,
  skipHashDetails: boolean
): Set<string> {
  const tasks = subset ?? Object.values(taskGraph.tasks);
  const projects =
    readProjectsConfigurationFromProjectGraph(projectGraph).projects;
  const customHasherTaskIds: string[] = [];
  const overrides: Record<string, string> = {};
  for (const task of tasks) {
    // TODO(v25): remove custom hasher support (NXC-5052).
    if (getCustomHasher(task, projects)) {
      customHasherTaskIds.push(task.id);
      continue;
    }
    const json = sortedOverridesJson(task);
    if (json !== '{}') {
      overrides[task.id] = json;
    }
  }
  const upfront = hashTasksUpfrontInProcess(
    hasher,
    planner,
    nativeTaskGraph(taskGraph),
    {
      taskIds: subset?.map((task) => task.id),
      customHasherTaskIds,
      planCustomHasherTaskIds: hasherConfigurations
        ? ultracacheEligibilityOptions(projectGraph, taskGraph)
            .customHasherTaskIds
        : undefined,
      overrides,
      env: process.env as Record<string, string>,
      cwd: process.cwd(),
      skipHashDetails,
    },
    ultracacheConfigurations,
    hasherConfigurations,
    tasksDetails ?? undefined
  );
  return applyUpfrontHashes(tasks, upfront);
}

/** The driver in Rust when the daemon hashes: Rust sends it the request */
async function hashTasksUpfrontInRustThroughDaemon(
  {
    client,
    runnerOptions,
    ultracacheConfigurationsVersion,
  }: NonNullable<ReturnType<typeof daemonHashingOf>>,
  projectGraph: ProjectGraph,
  taskGraph: TaskGraph,
  nxJson: NxJsonConfiguration,
  tasksDetails: TaskDetails | null,
  ultracacheConfigurations: UltracacheConfigurations | undefined,
  subset: Task[] | undefined,
  skipHashDetails: boolean
): Promise<Set<string>> {
  const tasks = subset ?? Object.values(taskGraph.tasks);
  const projects =
    readProjectsConfigurationFromProjectGraph(projectGraph).projects;
  // TODO(v25): remove custom hasher support (NXC-5052).
  const customHasherTaskIds = tasks
    .filter((task) => getCustomHasher(task, projects))
    .map((task) => task.id);
  const nativeGraph = nativeTaskGraphWithoutOverrides(taskGraph);
  // Last, for `prepareProjectGraphForRust` to finish while the rest is made
  const planner = new HashPlanner(
    nxJson,
    transformProjectGraphForRust(projectGraph)
  );
  let upfront: UpfrontHashes;
  try {
    upfront = await hashTasksUpfrontThroughDaemon(
      client,
      planner,
      nativeGraph,
      {
        taskIds: subset?.map((task) => task.id),
        customHasherTaskIds,
        env: process.env as Record<string, string>,
        cwd: process.cwd(),
        workspaceRoot,
        runnerOptions: runnerOptions ?? null,
        taskGraph: pruneTaskGraph(taskGraph),
        ultracacheConfigurationsVersion,
        skipHashDetails,
      },
      ultracacheConfigurations,
      tasksDetails ?? undefined
    );
  } catch (e) {
    throw toClientError(e);
  }
  return applyUpfrontHashes(tasks, upfront);
}

/** What a Rust driver returns: each hashed task's hash, and its handle in Rust */
export type UpfrontHashes = ReturnType<typeof hashTasksUpfrontInProcess>;

const upfrontHashesOfDeferred = new WeakMap<
  ReadonlySet<string>,
  UpfrontHashes
>();

/**
 * What the Rust driver that returned `hashingDeferredTaskIds` hashed, for the
 * native orchestrator to take over.
 */
export function upfrontHashesOf(
  hashingDeferredTaskIds: ReadonlySet<string> | undefined
): UpfrontHashes | undefined {
  return (
    hashingDeferredTaskIds &&
    upfrontHashesOfDeferred.get(hashingDeferredTaskIds)
  );
}

/**
 * Has the JS orchestrator run each task with the env its Rust driver hashed it
 * with, which the native orchestrator takes from the handle itself.
 */
export function keepUpfrontTaskEnvs(
  hashingDeferredTaskIds: ReadonlySet<string> | undefined
): void {
  const upfront = upfrontHashesOf(hashingDeferredTaskIds);
  if (upfront) {
    const { envs, envIndexByTask } = upfrontTaskEnvs(upfront.handle);
    setTaskSpecificEnvs(envs, envIndexByTask);
  }
}

/** Puts each hash on its task, and returns the tasks left to hash at run time */
function applyUpfrontHashes(
  tasks: Task[],
  upfront: UpfrontHashes
): Set<string> {
  const { hashes } = upfront;
  const hasInputSubscribers = hasTaskInputSubscribers();
  const deferred = new Set<string>();
  for (const task of tasks) {
    const hash = hashes[task.id];
    if (!hash) {
      deferred.add(task.id);
      continue;
    }
    task.hash = hash.value;
    task.hashDetails = hash.details;
    if (hasInputSubscribers && hash.inputs) {
      notifyTaskInputs(task.id, hash.inputs);
    }
  }
  upfrontHashesOfDeferred.set(deferred, upfront);
  return deferred;
}

async function hashTasksUpfrontInJs(
  hasher: TaskHasher,
  projectGraph: ProjectGraph,
  taskGraph: TaskGraph,
  nxJson: NxJsonConfiguration,
  tasksDetails: TaskDetails | null,
  ultracacheConfigurations: UltracacheConfigurations | undefined,
  tasks: Task[] = Object.values(taskGraph.tasks)
): Promise<Set<string>> {
  const projects =
    readProjectsConfigurationFromProjectGraph(projectGraph).projects;
  // An Ultracache configuration can make a task depend on producer outputs its declared
  // inputs never mentioned; those hash after their producers too.
  const deferredByConfiguration = ultracacheConfigurations
    ? new Set(getUltracacheDeferredTaskIds(ultracacheConfigurations, taskGraph))
    : null;
  // TODO(v25): remove custom hasher support (NXC-5052).
  const tasksWithHashers = await Promise.all(
    tasks.map(async (task) => {
      const customHasher = getCustomHasher(task, projects);
      return { task, customHasher };
    })
  );

  // Custom hashers can read other tasks' outputs, so they hash at run time,
  // and so does a task whose own inputs read them. The hasher still decides
  // for the rest: outputs also arrive through a dependency's named input or
  // a continuous server, which only planning reveals.
  const candidates = tasksWithHashers
    .filter(
      ({ task, customHasher }) =>
        !customHasher &&
        !deferredByConfiguration?.has(task.id) &&
        !readsDependencyOutputs(task, taskGraph, projectGraph, nxJson)
    )
    .map((t) => t.task);

  const perTaskEnvs: Record<string, NodeJS.ProcessEnv> = {};
  for (const task of candidates) {
    perTaskEnvs[task.id] = getTaskSpecificEnv(task, projectGraph);
  }
  const hashes = await hasher.hashTasksUpfront(
    candidates,
    taskGraph,
    perTaskEnvs
  );
  const tasksToHash = candidates.filter((task) => task.id in hashes);
  const hasInputSubscribers = hasTaskInputSubscribers();
  for (const task of tasksToHash) {
    const hash = hashes[task.id];
    task.hash = hash.value;
    task.hashDetails = hash.details;

    // Notify task IO subscribers of hash inputs
    if (hasInputSubscribers && hash.inputs) {
      notifyTaskInputs(task.id, hash.inputs);
    }
  }
  if (tasksDetails?.recordTaskDetails) {
    tasksDetails.recordTaskDetails(
      tasksToHash.map((task) => ({
        hash: hashes[task.id].value,
        project: task.target.project,
        target: task.target.target,
        configuration: task.target.configuration,
      }))
    );
  }

  return new Set(tasks.filter((t) => !(t.id in hashes)).map((t) => t.id));
}

function readsDependencyOutputs(
  task: Task,
  taskGraph: TaskGraph,
  projectGraph: ProjectGraph,
  nxJson: NxJsonConfiguration
): boolean {
  return (
    taskGraph.dependencies[task.id]?.length > 0 &&
    getInputs(task, projectGraph, nxJson).depsOutputs.length > 0
  );
}

export async function hashTask(
  hasher: TaskHasher,
  projectGraph: ProjectGraph,
  taskGraph: TaskGraph,
  task: Task,
  env: NodeJS.ProcessEnv,
  taskDetails: TaskDetails | null
) {
  performance.mark('hashSingleTask:start');

  const projectsConfigurations =
    readProjectsConfigurationFromProjectGraph(projectGraph);
  // TODO(v25): remove custom hasher support (NXC-5052).
  const customHasher = getCustomHasher(task, projectsConfigurations.projects);

  const { value, details, inputs } = await (customHasher
    ? customHasher(task, {
        hasher,
        projectGraph,
        taskGraph,
        workspaceConfig: projectsConfigurations, // to make the change non-breaking. Remove after v19
        projectsConfigurations,
        nxJsonConfiguration: readNxJson(),
        env,
      } as any)
    : hasher.hashTask(task, taskGraph, env));
  task.hash = value;
  task.hashDetails = details;

  // Notify task IO subscribers of hash inputs
  if (hasTaskInputSubscribers() && inputs) {
    notifyTaskInputs(task.id, inputs);
  }

  if (taskDetails?.recordTaskDetails) {
    taskDetails.recordTaskDetails([
      {
        hash: task.hash,
        project: task.target.project,
        target: task.target.target,
        configuration: task.target.configuration,
      },
    ]);
  }

  performance.mark('hashSingleTask:end');
  performance.measure(
    'hashSingleTask',
    'hashSingleTask:start',
    'hashSingleTask:end'
  );
}

/**
 * Batch-hash `tasks`. `perTaskEnvs` must contain an entry keyed by
 * `task.id` for every task — the per-task env is what each task's
 * custom hasher sees and what the built-in hasher reads
 * `HashInstruction::Environment` inputs against. Callers that
 * genuinely want to hash against a single shared env should build
 * `{ [task.id]: env }` for every task.
 */
export async function hashTasks(
  hasher: TaskHasher,
  projectGraph: ProjectGraph,
  taskGraph: TaskGraph,
  perTaskEnvs: Record<string, NodeJS.ProcessEnv>,
  taskDetails: TaskDetails | null,
  tasksToHashOverride?: Task[]
) {
  performance.mark('hashMultipleTasks:start');

  const projectsConfigurations =
    readProjectsConfigurationFromProjectGraph(projectGraph);
  const nxJson = readNxJson();

  const tasks = (tasksToHashOverride ?? Object.values(taskGraph.tasks)).filter(
    (task) => !task.hash
  );

  // TODO(v25): remove custom hasher support (NXC-5052).
  // Separate tasks with custom hashers from those without
  const tasksWithCustomHashers: { task: Task; customHasher: CustomHasher }[] =
    [];
  const tasksWithoutCustomHashers: Task[] = [];

  for (const task of tasks) {
    const customHasher = getCustomHasher(task, projectsConfigurations.projects);
    if (customHasher) {
      tasksWithCustomHashers.push({ task, customHasher });
    } else {
      tasksWithoutCustomHashers.push(task);
    }
  }

  // Hash tasks with custom hashers individually
  const hasInputSubscribers = hasTaskInputSubscribers();
  const customHasherPromises = tasksWithCustomHashers.map(
    async ({ task, customHasher }) => {
      const { value, details, inputs } = await customHasher(task, {
        hasher,
        projectGraph,
        taskGraph,
        workspaceConfig: projectsConfigurations,
        projectsConfigurations,
        nxJsonConfiguration: nxJson,
        env: perTaskEnvs[task.id],
      } as any);
      task.hash = value;
      task.hashDetails = details;

      // Notify task IO subscribers of hash inputs
      if (hasInputSubscribers && inputs) {
        notifyTaskInputs(task.id, inputs);
      }
    }
  );

  // Hash tasks without custom hashers in batch
  let batchHashPromise: Promise<void> = Promise.resolve();
  if (tasksWithoutCustomHashers.length > 0) {
    batchHashPromise = hasher
      .hashTasks(tasksWithoutCustomHashers, taskGraph, perTaskEnvs)
      .then((hashes) => {
        for (let i = 0; i < tasksWithoutCustomHashers.length; i++) {
          tasksWithoutCustomHashers[i].hash = hashes[i].value;
          tasksWithoutCustomHashers[i].hashDetails = hashes[i].details;

          // Notify task IO subscribers of hash inputs
          const inputs = hashes[i].inputs;
          if (hasInputSubscribers && inputs) {
            notifyTaskInputs(tasksWithoutCustomHashers[i].id, inputs);
          }
        }
      });
  }

  await Promise.all([...customHasherPromises, batchHashPromise]);

  if (taskDetails?.recordTaskDetails) {
    // Guard against a custom hasher resolving with a falsy value —
    // the built-in batch hasher always produces a hash, but user-written
    // custom hashers are untrusted and an empty/undefined hash would
    // violate the task_details schema downstream.
    const hashedTasks = [];
    for (const t of tasks) {
      if (!t.hash) {
        continue;
      }

      hashedTasks.push({
        hash: t.hash,
        project: t.target.project,
        target: t.target.target,
        configuration: t.target.configuration,
      });
    }
    if (hashedTasks.length > 0) {
      taskDetails.recordTaskDetails(hashedTasks);
    }
  }

  performance.mark('hashMultipleTasks:end');
  performance.measure(
    'hashMultipleTasks',
    'hashMultipleTasks:start',
    'hashMultipleTasks:end'
  );
}
