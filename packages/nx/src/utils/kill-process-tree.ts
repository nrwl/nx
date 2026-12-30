import {
  IS_WASM,
  killProcessTree as nativeKillProcessTree,
  killProcessTreeGraceful as nativeKillProcessTreeGraceful,
} from '../native-bindings';

// WASI can neither list nor signal processes, so the WASM binding has no
// process killer. Node can signal the root, but cannot find its descendants.

/** The native `killProcessTree`. On WASM it signals only the root process. */
export function killProcessTree(
  ...args: Parameters<typeof nativeKillProcessTree>
): void {
  if (!IS_WASM) {
    return nativeKillProcessTree(...args);
  }
  const [pid, signal] = args;
  signalProcess(pid, signal ?? 'SIGTERM');
}

/** The native `killProcessTreeGraceful`. On WASM it signals only the root process. */
export async function killProcessTreeGraceful(
  ...args: Parameters<typeof nativeKillProcessTreeGraceful>
): Promise<void> {
  if (!IS_WASM) {
    return nativeKillProcessTreeGraceful(...args);
  }
  const [pid, signal, gracePeriodMs] = args;
  const deadline = Date.now() + (gracePeriodMs ?? defaultGracePeriodMs());
  if (!signalProcess(pid, signal ?? 'SIGTERM')) {
    return;
  }
  while (signalProcess(pid, 0)) {
    if (Date.now() >= deadline) {
      signalProcess(pid, 'SIGKILL');
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function defaultGracePeriodMs(): number {
  const fromEnv = process.env.NX_PROCESS_KILL_GRACE_PERIOD;
  return fromEnv && /^\d+$/.test(fromEnv) ? Number(fromEnv) : 5000;
}

function signalProcess(pid: number, signal: string | number): boolean {
  try {
    return process.kill(pid, signal);
  } catch {
    return false;
  }
}
