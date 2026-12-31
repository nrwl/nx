/**
 * The env of every task, with each distinct env held once. Most tasks of a
 * run share one env, and a copy per task is most of a hashing message.
 */
export interface SharedTaskEnvs {
  envs: NodeJS.ProcessEnv[];
  envIndexByTask: Record<string, number>;
}

export function shareTaskEnvs(
  perTaskEnvs: Record<string, NodeJS.ProcessEnv>
): SharedTaskEnvs {
  const envs: NodeJS.ProcessEnv[] = [];
  const envIndexByTask: Record<string, number> = {};
  const indexBySerializedEnv = new Map<string, number>();
  let previous: { env: NodeJS.ProcessEnv; index: number } | undefined;

  for (const taskId in perTaskEnvs) {
    const env = perTaskEnvs[taskId];
    let index: number;
    if (previous && hasSameEntries(env, previous.env)) {
      index = previous.index;
    } else {
      const serialized = JSON.stringify(env);
      index = indexBySerializedEnv.get(serialized) ?? envs.push(env) - 1;
      indexBySerializedEnv.set(serialized, index);
    }
    envIndexByTask[taskId] = index;
    previous = { env, index };
  }
  return { envs, envIndexByTask };
}

export function expandTaskEnvs({
  envs,
  envIndexByTask,
}: SharedTaskEnvs): Record<string, NodeJS.ProcessEnv> {
  const perTaskEnvs: Record<string, NodeJS.ProcessEnv> = {};
  for (const taskId in envIndexByTask) {
    perTaskEnvs[taskId] = envs[envIndexByTask[taskId]];
  }
  return perTaskEnvs;
}

function hasSameEntries(a: NodeJS.ProcessEnv, b: NodeJS.ProcessEnv): boolean {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) {
    return false;
  }
  return keys.every((key) => a[key] === b[key] && key in b);
}
