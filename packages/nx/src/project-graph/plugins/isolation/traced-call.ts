import {
  appendFileSync,
  closeSync,
  constants,
  openSync,
  writeSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { workspaceRoot } from '../../../utils/workspace-root';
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
 * Has the tracer write the lines it still holds, which it does when this process
 * opens the log, or reports that it could not.
 */
export function flushTrace(): boolean {
  const logPath = process.env.FSTRACE_OUT;
  if (!logPath) return true;
  try {
    closeSync(openSync(logPath, constants.O_WRONLY));
    return true;
  } catch {
    return false;
  }
}

/** What a tool's answer depended on, absolute or relative to the workspace root. */
export interface ReportedInputs {
  /** Files it read, and paths it only checked, whether or not they exist. */
  paths: string[];
  /** Directories whose entries it depended on. */
  directories?: string[];
  /** Files it wrote for the plugin to read back, which hold nothing else. */
  outputs?: string[];
}

let reportLost = false;

/**
 * Runs a tool that can say what its answer depended on, and records that for
 * the current graph hook instead of what the tool opens. `run` must start the
 * tool with the environment it is given, which keeps the tool out of the trace.
 * `wanted` is false when nothing is traced, and then no report is used. A tool
 * that fails or reports nothing leaves the hook's result uncached.
 */
export async function runWithReportedInputs<T>(
  run: (env: NodeJS.ProcessEnv, wanted: boolean) => Promise<T>,
  inputsOf: (result: T) => ReportedInputs | null
): Promise<T> {
  const logPath = process.env.FSTRACE_OUT;
  if (!logPath) return run(process.env, false);
  let report: string | null = null;
  try {
    const result = await run({ ...process.env, FSTRACE_OUT: '' }, true);
    report = toTraceLines(inputsOf(result));
    return result;
  } finally {
    try {
      appendFileSync(
        logPath,
        report ?? '!untraced a tool did not report its inputs\n'
      );
    } catch {
      reportLost = true;
    }
  }
}

function toTraceLines(inputs: ReportedInputs | null): string | null {
  if (!inputs) return null;
  const { paths, directories = [], outputs = [] } = inputs;
  if (
    [...paths, ...directories, ...outputs].some((path) => /[\r\n]/.test(path))
  )
    return null;
  return [
    // A checked file counts as read, but a checked directory is not listed.
    ...paths.map((path) => `!probe ${resolve(workspaceRoot, path)}\n`),
    ...directories.map((dir) => `!list ${resolve(workspaceRoot, dir)}\n`),
    ...outputs.map((path) => `!output ${resolve(workspaceRoot, path)}\n`),
  ].join('');
}

/**
 * Runs a graph hook between its trace markers, recording the environment it
 * reads on top of what loading read. With `bypassPluginCaches` the plugin's own
 * result caches are off for the call, so it reads every input. A marker or a
 * tool's report the log could not take leaves the call without `envReads`, so
 * the host does not store it.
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
  reportLost = false;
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
      begun && ended && !reportLost && callEnvReads
        ? {
            names: [...(loadEnvReads?.names ?? []), ...callEnvReads.names],
            all: !!loadEnvReads?.all || callEnvReads.all,
          }
        : undefined,
  };
}
