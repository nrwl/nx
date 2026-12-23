import { IS_WASM, LogMatcher, ReadinessProbe } from '../../native-bindings';
import type { RunningTask } from '../running-tasks/running-task';
import type { ReadySignalServer } from './ready-signal-server';
import { resolveStartupHost } from './startup-host';
import {
  notReadyError,
  readinessTimeoutError,
  type NormalizedReadyWhen,
} from './ready-when';

export interface ReadinessProbeContext {
  taskId: string;
  runningTask: RunningTask;
  cwd: string;
  signal: AbortSignal;
  readySignal?: ReadySignalServer;
}

// What the producer reported about itself, from a signal
export interface Readiness {
  url?: string;
}

type CheckReadyWhen = Exclude<NormalizedReadyWhen, { kind: 'signal' }>;

// Never rejects for a transient probe error: every failure is retried until
// the deadline.
export async function waitForReadiness(
  readyWhen: NormalizedReadyWhen,
  context: ReadinessProbeContext
): Promise<Readiness> {
  if (readyWhen.kind === 'signal') {
    return waitForSignal(readyWhen, context);
  }
  await waitForCheck(readyWhen, context);
  return {};
}

async function waitForCheck(
  readyWhen: CheckReadyWhen,
  context: ReadinessProbeContext
): Promise<void> {
  if (IS_WASM) {
    throw new Error(
      `The WASM build of Nx does not support "readyWhen", so "${context.taskId}" cannot be probed for readiness.`
    );
  }
  if (readyWhen.kind === 'logMatches') {
    return waitForLogMatch(readyWhen, context);
  }

  const probe = new ReadinessProbe(
    {
      timeout: readyWhen.timeout,
      interval: readyWhen.interval,
      ...(readyWhen.kind === 'url'
        ? { url: readyWhen.url }
        : readyWhen.kind === 'port'
          ? { port: readyWhen.port, host: resolveStartupHost(readyWhen.host) }
          : { command: readyWhen.command, env: readyWhen.env }),
    },
    context.cwd
  );
  const cancel = () => probe.cancel();
  context.signal.addEventListener('abort', cancel);
  if (context.signal.aborted) {
    probe.cancel();
  }
  let ready: boolean;
  try {
    ready = await probe.wait();
  } finally {
    context.signal.removeEventListener('abort', cancel);
  }
  if (!ready) {
    throw context.signal.aborted
      ? notReadyError(context.taskId, 'exited')
      : readinessTimeoutError(context.taskId, readyWhen);
  }
}

// Ready on the producer's `ready` message, which a message sent before the
// check started counts as
function waitForSignal(
  readyWhen: Extract<NormalizedReadyWhen, { kind: 'signal' }>,
  context: ReadinessProbeContext
): Promise<Readiness> {
  return new Promise<Readiness>((resolve, reject) => {
    let unsubscribe = () => {};
    let settled = false;
    const settle = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      context.signal.removeEventListener('abort', onAbort);
      outcome();
    };
    const onAbort = () =>
      settle(() => reject(notReadyError(context.taskId, 'exited')));
    const timer = setTimeout(
      () =>
        settle(() => reject(readinessTimeoutError(context.taskId, readyWhen))),
      readyWhen.timeout
    );
    timer.unref();
    context.signal.addEventListener('abort', onAbort);
    if (context.signal.aborted) {
      onAbort();
      return;
    }
    const stop = context.readySignal?.subscribe(context.taskId, (message) =>
      settle(() => resolve(message.url ? { url: message.url } : {}))
    );
    if (settled) {
      stop?.();
      return;
    }
    unsubscribe = stop ?? unsubscribe;
  });
}

function waitForLogMatch(
  readyWhen: Extract<CheckReadyWhen, { kind: 'logMatches' }>,
  context: ReadinessProbeContext
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const matcher = new LogMatcher(readyWhen.logMatches);
    let settled = false;
    const settle = (error?: Error) => {
      settled = true;
      clearTimeout(timer);
      context.signal.removeEventListener('abort', onAbort);
      error ? reject(error) : resolve();
    };
    const onAbort = () => settle(notReadyError(context.taskId, 'exited'));
    const timer = setTimeout(
      () => settle(readinessTimeoutError(context.taskId, readyWhen)),
      readyWhen.timeout
    );
    timer.unref();
    context.signal.addEventListener('abort', onAbort);
    if (!context.runningTask.onOutput) {
      throw new TypeError(`Task ${context.taskId} does not report its output`);
    }
    context.runningTask.onOutput((chunk, isCommandHeader) => {
      if (!settled && !isCommandHeader && matcher.feed(chunk)) {
        settle();
      }
    });
  });
}
