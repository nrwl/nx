import { getCachedSerializedProjectGraphPromise } from './project-graph-incremental-recomputation';
import { InProcessTaskHasher } from '../../hasher/task-hasher';
import { readNxJson } from '../../config/configuration';
import type {
  DaemonResponseOf,
  HashTasksPayload,
} from '../message-types/messages';
import { getUltracacheConfigurationsForVersion } from './ultracache-configuration-state';
import { planningContextFor } from './planning-context';
import { expandTaskEnvs } from '../message-types/task-envs';
import type { HandlerResult } from './handler-result';

/**
 * We use this not to recreated hasher for every hash operation
 * TaskHasher has a cache inside, so keeping it around results in faster performance
 */
let storedProjectGraph: any = null;
let storedHasher: InProcessTaskHasher | null = null;

async function getHasher(runnerOptions: any): Promise<InProcessTaskHasher> {
  const { error, projectGraph, rustReferences } =
    await getCachedSerializedProjectGraphPromise();

  if (error) {
    throw error;
  }

  const nxJson = readNxJson();

  if (projectGraph !== storedProjectGraph || !storedHasher) {
    storedProjectGraph = projectGraph;
    storedHasher = new InProcessTaskHasher(
      projectGraph,
      nxJson,
      rustReferences,
      runnerOptions,
      planningContextFor(projectGraph, nxJson)
    );
  }
  return storedHasher;
}

export async function handleHashTasks(
  payload: HashTasksPayload
): Promise<HandlerResult<DaemonResponseOf<'HASH_TASKS'>>> {
  const hasher = await getHasher(payload.runnerOptions);
  const response = await hasher.hashTasks(
    payload.tasks,
    payload.taskGraph,
    expandTaskEnvs(payload.taskEnvs),
    payload.cwd,
    payload.collectInputs,
    getUltracacheConfigurationsForVersion(
      payload.ultracacheConfigurationsVersion
    )
  );
  return {
    response,
    description: 'handleHashTasks',
  };
}

export async function handleHashTasksSettled(
  payload: HashTasksPayload
): Promise<HandlerResult<DaemonResponseOf<'HASH_TASKS_SETTLED'>>> {
  const hasher = await getHasher(payload.runnerOptions);
  const response = await hasher.hashTasksSettled(
    payload.tasks,
    payload.taskGraph,
    expandTaskEnvs(payload.taskEnvs),
    payload.cwd,
    payload.collectInputs,
    getUltracacheConfigurationsForVersion(
      payload.ultracacheConfigurationsVersion
    )
  );
  return {
    response,
    description: 'handleHashTasksSettled',
  };
}

export async function handleHashTasksUpfront(
  payload: HashTasksPayload
): Promise<HandlerResult<DaemonResponseOf<'HASH_TASKS_UPFRONT'>>> {
  const hasher = await getHasher(payload.runnerOptions);
  const response = await hasher.hashTasksUpfront(
    payload.tasks,
    payload.taskGraph,
    expandTaskEnvs(payload.taskEnvs),
    payload.cwd,
    payload.collectInputs,
    getUltracacheConfigurationsForVersion(
      payload.ultracacheConfigurationsVersion
    )
  );
  return {
    response,
    description: 'handleHashTasksUpfront',
  };
}
