import {
  appendFileSync,
  closeSync,
  constants,
  openSync,
  writeSync,
} from 'node:fs';
import { type EnvReads, recordEnvReads } from './env-reads';

const CALLS_LABEL = '!calls: ';
const callCount = (calls: number) => String(calls).padStart(8, '0');

/**
 * The first line of a trace log. The tracers log a path once per process while
 * its count stands, so `traced` moves it for each call to have every read of
 * that call logged again.
 */
export const TRACE_LOG_HEADER = `${CALLS_LABEL}${callCount(0)}\n`;

let calls = 0;

function countCall(logPath: string): void {
  const fd = openSync(logPath, constants.O_WRONLY);
  try {
    writeSync(fd, callCount(++calls), CALLS_LABEL.length);
  } finally {
    closeSync(fd);
  }
}

/**
 * Appends a call marker to the trace log, or reports that it could not. The
 * host attributes the reads between a call's markers to that call. Opened
 * write-only, so the tracer never records the marker writes as reads.
 */
function markTrace(
  kind: 'begin' | 'end',
  traceId: string | undefined
): boolean {
  if (!traceId || !process.env.FSTRACE_OUT) return true;
  try {
    appendFileSync(process.env.FSTRACE_OUT, `!${kind} ${traceId}\n`);
    // After the marker, so nothing counted under this call precedes it.
    if (kind === 'begin') countCall(process.env.FSTRACE_OUT);
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs a graph hook between its trace markers, recording the environment it
 * reads on top of what loading read. With `bypassPluginCaches` the plugin's own
 * result caches are off for the call, so it reads every input. A marker the
 * log could not take leaves the call without `envReads`, so the host does not
 * store it.
 */
export async function traced<T>(
  traceId: string | undefined,
  bypassPluginCaches: boolean | undefined,
  loadEnvReads: EnvReads | undefined,
  call: () => T | Promise<T>
): Promise<{ result: T; envReads: EnvReads | undefined }> {
  const pluginCaches = process.env.NX_CACHE_PROJECT_GRAPH;
  if (bypassPluginCaches) {
    process.env.NX_CACHE_PROJECT_GRAPH = 'false';
  }
  const begun = markTrace('begin', traceId);
  const envRecorder = traceId ? recordEnvReads() : null;
  let ended = false;
  let result: T;
  let callEnvReads: EnvReads | undefined;
  try {
    result = await call();
    callEnvReads = envRecorder?.stop();
  } finally {
    envRecorder?.stop();
    if (bypassPluginCaches) {
      if (pluginCaches === undefined) {
        delete process.env.NX_CACHE_PROJECT_GRAPH;
      } else {
        process.env.NX_CACHE_PROJECT_GRAPH = pluginCaches;
      }
    }
    ended = markTrace('end', traceId);
  }
  return {
    result,
    envReads:
      begun && ended && callEnvReads
        ? {
            names: [...(loadEnvReads?.names ?? []), ...callEnvReads.names],
            all: !!loadEnvReads?.all || callEnvReads.all,
          }
        : undefined,
  };
}
