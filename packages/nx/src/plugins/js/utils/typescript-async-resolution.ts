import { createRequire } from 'node:module';
import { logger } from '../../../utils/logger';
import { workspaceRoot } from '../../../utils/workspace-root';
import type {
  ApiCompilerOptions,
  ApiTypescriptBackend,
} from './typescript-backend';

/** @ts-ignore resolves only when `typescript` is >= 7.1 */
type TypescriptAsyncModule = typeof import('typescript/async');
/** @ts-ignore resolves only when `typescript` is >= 7.1 */
type TypescriptAsyncApi = import('typescript/async').API;
/** @ts-ignore resolves only when `typescript` is >= 7.1 */
type ResolveResult = import('typescript/async').ResolveModuleNameResult;

export interface ModuleNameRequest {
  moduleName: string;
  containingDirectory: string;
}

// Below this many requests, starting a server costs more than it saves.
const MIN_REQUESTS = 200;
// The client sends the requests made in one tick as one batch and settles
// none of them until the whole batch returns. Smaller batches report progress
// to the watchdog sooner, and the server resolves them faster.
const REQUESTS_PER_BATCH = 250;
const STALL_TIMEOUT_MS = 10_000;
const WATCHDOG_INTERVAL_MS = 1_000;
const CLOSE_TIMEOUT_MS = 2_000;

let serverStalled = false;
let previousRun: Promise<void> = Promise.resolve();

/**
 * Resolves `requests` on a TypeScript 7.1 API server started for this call,
 * and passes each result to `onResolved` as it arrives. A request gets no
 * result when there are too few requests to pay for starting the server, when
 * the server fails, or when it stops answering. After a server stops
 * answering, later calls in this process resolve nothing.
 */
export function resolveModuleNames(
  backend: ApiTypescriptBackend,
  options: ApiCompilerOptions,
  requests: readonly ModuleNameRequest[],
  onResolved: (index: number, resolvedFileName: string | undefined) => void
): Promise<void> {
  if (requests.length < MIN_REQUESTS) {
    return Promise.resolve();
  }
  // One server at a time per process
  previousRun = previousRun.then(() =>
    serverStalled
      ? undefined
      : resolveOnServer(backend, options, requests, onResolved)
  );
  return previousRun;
}

async function resolveOnServer(
  backend: ApiTypescriptBackend,
  options: ApiCompilerOptions,
  requests: readonly ModuleNameRequest[],
  onResolved: (index: number, resolvedFileName: string | undefined) => void
): Promise<void> {
  const watchdog = watchForStall();
  let api: TypescriptAsyncApi | undefined;
  let settled = false;
  let stalled = false;
  try {
    // The install the sync API comes from, so both run the same tsc binary
    const { API }: TypescriptAsyncModule = createRequire(
      backend.packageJsonPath
    )('typescript/async');
    const server: TypescriptAsyncApi = new API({ cwd: workspaceRoot });
    api = server;
    const resolveAll = async () => {
      const snapshot = await server.createSnapshot();
      watchdog.recordProgress();
      const resolver = await server.createModuleResolver(options);
      watchdog.recordProgress();
      const answers: Promise<void>[] = [];
      for (let i = 0; i < requests.length; i++) {
        const { moduleName, containingDirectory } = requests[i];
        answers.push(
          resolver
            .resolveModuleName(moduleName, containingDirectory, undefined, {
              snapshot,
            })
            .then((result: ResolveResult) => {
              watchdog.recordProgress();
              if (!settled) {
                onResolved(i, result.resolvedModule?.resolvedFileName);
              }
            })
            // The import then resolves with the sync API, which throws if it
            // fails there too
            .catch(() => watchdog.recordProgress())
        );
        if ((i + 1) % REQUESTS_PER_BATCH === 0) {
          await new Promise((resolve) => setImmediate(resolve));
        }
      }
      await Promise.all(answers);
    };
    stalled = await Promise.race([
      resolveAll().then(() => false),
      watchdog.stalled.then(() => true),
    ]);
  } catch (e) {
    logger.verbose(
      `The TypeScript ${backend.version} async API failed, so Nx resolved the remaining imports one at a time: ${e instanceof Error ? e.message : String(e)}`
    );
  } finally {
    settled = true;
    watchdog.stop();
    if (api && !(await closeWithin(api, CLOSE_TIMEOUT_MS))) {
      stalled = true;
    }
  }
  if (stalled) {
    serverStalled = true;
    logger.warn(
      `TypeScript ${backend.version} stopped answering Nx's module resolution requests, so Nx resolved those imports one at a time. Nx resolves imports this way until this process exits, and the TypeScript server process may still be running.`
    );
  }
}

interface StallWatchdog {
  /** Resolves once no progress was recorded for {@link STALL_TIMEOUT_MS}. */
  stalled: Promise<void>;
  recordProgress(): void;
  stop(): void;
}

function watchForStall(): StallWatchdog {
  let progress = 0;
  let seenProgress = 0;
  let staleMs = 0;
  let lastTick = performance.now();
  let timer: NodeJS.Timeout | undefined;
  const stalled = new Promise<void>((resolve) => {
    timer = setInterval(() => {
      const now = performance.now();
      if (progress !== seenProgress) {
        seenProgress = progress;
        staleMs = 0;
      } else {
        // A late tick means this thread was busy, and answers wait in the
        // pipe until it is free, so that time isn't charged to the server
        staleMs += Math.min(now - lastTick, 2 * WATCHDOG_INTERVAL_MS);
      }
      lastTick = now;
      if (staleMs > STALL_TIMEOUT_MS) {
        clearInterval(timer);
        resolve();
      }
    }, WATCHDOG_INTERVAL_MS);
  });
  return {
    stalled,
    recordProgress: () => {
      progress++;
    },
    stop: () => clearInterval(timer),
  };
}

// Closing releases the snapshot with a request, which a server that stopped
// answering never completes. The public API has no way to stop that server.
async function closeWithin(
  api: TypescriptAsyncApi,
  timeoutMs: number
): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      // A failed close still closes the connection
      api.close().then(
        () => true,
        () => true
      ),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
