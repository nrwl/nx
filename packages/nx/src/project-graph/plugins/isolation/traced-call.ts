import { appendFileSync } from 'node:fs';
import { type EnvReads, recordEnvReads } from './env-reads';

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
