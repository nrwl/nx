import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';

/** Set by the host for a traced plugin worker: reading the version starts a process. */
export const PACKAGE_MANAGER_ENV = 'NX_PLUGIN_WORKER_PACKAGE_MANAGER';

/**
 * Wraps a value the host resolved in `directory` for a traced plugin worker,
 * which would otherwise start a process to resolve it. A process the worker
 * starts marks its calls as reading the whole environment.
 */
export function hostValue(directory: string, value: unknown): string {
  return JSON.stringify({ directory, value });
}

/**
 * The value the host passed in `envName` for `directory`, or `undefined` when
 * this is not a traced worker or the host resolved it elsewhere.
 */
export function hostValueFor<T>(
  envName: string,
  directory: string
): T | undefined {
  const raw = process.env.FSTRACE_OUT ? process.env[envName] : undefined;
  if (!raw) {
    return undefined;
  }
  try {
    const fromHost = JSON.parse(raw);
    return sameDirectory(fromHost.directory, directory)
      ? fromHost.value
      : undefined;
  } catch {
    return undefined;
  }
}

function sameDirectory(a: string, b: string): boolean {
  return canonical(a) === canonical(b);
}

function canonical(dir: string): string {
  try {
    return realpathSync.native(dir);
  } catch {
    return resolve(dir);
  }
}
