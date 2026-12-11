import {
  PerformanceMeasure,
  PerformanceObserver,
  monitorEventLoopDelay,
  performance,
  constants as perfConstants,
} from 'perf_hooks';
import type { IntervalHistogram } from 'perf_hooks';

import type { TrackedDetail } from './perf-hooks';
import type { NativeSpan } from './perf-report';
import {
  getPerfReportDir,
  getPerfRunId,
  getProcessRole,
  readPerfLoggingMode,
} from './perf-logging-mode';

// ── Profile collection ────────────────────────────────────────────────────────
// When NX_PERF_LOGGING asks for reports, every performance measure and native
// span is also kept in memory and flushed to <dir>/<pid>_<role>.json on exit.
let PERF_MODE = readPerfLoggingMode();
let REPORTING = false;
let logsNativeSpansOnExit = false;
// Measures copied off the timeline when reporting started late, so the
// observer does not record them a second time.
const backfilledMeasures = new Set<string>();
let flushReport: (() => void) | undefined;
const profileEntries: Array<{
  name: string;
  duration: number;
  startTime: number;
}> = [];
const nativeProfileEntries: NativeSpan[] = [];

// GC stats and event-loop-delay monitor — only populated when REPORTING
let gcStats: { totalMs: number; majorMs: number; count: number } | null = null;
let eldMonitor: IntervalHistogram | null = null;

// Takes the spans out of the native store, which holds them until asked.
function drainNativeSpans(): NativeSpan[] {
  try {
    const native = require('../native') as {
      getNativeTimings?: () => string | null;
    };
    const json = native.getNativeTimings?.();
    return json ? (JSON.parse(json) as NativeSpan[]) : [];
  } catch {
    // native module not built / function not yet exposed — skip
    return [];
  }
}

function logPerf(lines: string[]) {
  if (lines.length === 0) return;
  const { isOnDaemon } =
    require('../daemon/is-on-daemon') as typeof import('../daemon/is-on-daemon');
  if (isOnDaemon()) {
    const { serverLogger } =
      require('../daemon/logger') as typeof import('../daemon/logger');
    for (const line of lines) serverLogger.log(line);
  } else {
    const { logger } = require('./logger') as typeof import('./logger');
    for (const line of lines) logger.warn(line);
  }
}

function logNativeSpans() {
  const spans = drainNativeSpans();
  if (REPORTING) nativeProfileEntries.push(...spans);
  logPerf(spans.map((s) => `Time taken for '${s.name}' ${s.durationMs}ms`));
}

function measureKey(entry: PerformanceMeasure): string {
  return `${entry.name}\0${entry.startTime}\0${entry.duration}`;
}

/**
 * Starts logging and report collection as NX_PERF_LOGGING asks. The CLI calls
 * it once the workspace `.env` files, which can set the variable, load.
 */
export function startPerfReporting(): void {
  beginPerfReporting();
  // Set once `.env` could have supplied it, and before any child process
  // starts, so they inherit it.
  if (REPORTING && !PERF_MODE.reportDir) getPerfRunId();
}

function beginPerfReporting(): void {
  if (REPORTING) return;
  PERF_MODE = readPerfLoggingMode();

  if (PERF_MODE.enabled && !logsNativeSpansOnExit) {
    // Native spans recorded after the last measure would otherwise never print.
    logsNativeSpansOnExit = true;
    process.on('exit', logNativeSpans);
  }
  if (!PERF_MODE.report) return;
  REPORTING = true;

  if (PERF_MODE.reportDir) {
    // Child processes run from other directories, so hand them an absolute path.
    PERF_MODE.reportDir = (require('path') as typeof import('path')).resolve(
      PERF_MODE.reportDir
    );
    process.env.NX_PERF_LOGGING = PERF_MODE.reportDir;
  }

  // Measures taken before reporting started are still on the timeline.
  for (const entry of performance.getEntriesByType(
    'measure'
  ) as PerformanceMeasure[]) {
    backfilledMeasures.add(measureKey(entry));
    profileEntries.push({
      name: entry.name,
      duration: entry.duration,
      startTime: entry.startTime,
    });
  }

  // ── GC tracking ────────────────────────────────────────────────────────────
  gcStats = { totalMs: 0, majorMs: 0, count: 0 };
  const gcObs = new PerformanceObserver((list) => {
    const stats = gcStats!;
    for (const entry of list.getEntries()) {
      stats.totalMs += entry.duration;
      stats.count++;
      const detail = (entry as unknown as { detail?: { kind?: number } })
        .detail;
      if (
        detail?.kind != null &&
        detail.kind & perfConstants.NODE_PERFORMANCE_GC_MAJOR
      ) {
        stats.majorMs += entry.duration;
      }
    }
  });
  gcObs.observe({ entryTypes: ['gc'] });

  // ── Event-loop delay monitoring ─────────────────────────────────────────────
  // Samples the gap between successive timer callbacks to detect blocking.
  // Values are in nanoseconds; divide by 1e6 for milliseconds.
  eldMonitor = monitorEventLoopDelay({ resolution: 10 });
  eldMonitor.enable();

  let flushed = false;
  const flushProfile = () => {
    // A SIGTERM or `flushPerfReport()` flush is followed by 'exit', which must
    // not write a second report, even when the first flush had nothing to write.
    if (flushed) return;
    flushed = true;
    try {
      // Measures the observer has not delivered yet.
      onMeasures(measureObserver.takeRecords() as PerformanceMeasure[]);
      nativeProfileEntries.push(...drainNativeSpans());

      // A process can have native timings and no JS measures (e.g. a
      // cache-restore-heavy task worker), so both have to be empty before we
      // skip the report — otherwise the missing file is indistinguishable from
      // "that process never ran".
      if (profileEntries.length === 0 && nativeProfileEntries.length === 0) {
        return;
      }

      // Required lazily so invocations that never flush a profile skip it.
      const { buildReport, writePidReport } =
        require('./perf-report') as typeof import('./perf-report');
      const { isOnDaemon } =
        require('../daemon/is-on-daemon') as typeof import('../daemon/is-on-daemon');

      const report = buildReport(
        profileEntries,
        nativeProfileEntries,
        process.argv.slice(2).join(' '),
        {
          gc: gcStats ?? undefined,
          eventLoopDelay: eldMonitor
            ? {
                p50Ms: eldMonitor.percentile(50) / 1e6,
                p99Ms: eldMonitor.percentile(99) / 1e6,
                maxMs: eldMonitor.max / 1e6,
              }
            : undefined,
          pid: process.pid,
          role: getProcessRole(isOnDaemon()),
        }
      );
      writePidReport(report, getPerfReportDir(PERF_MODE));
    } catch (e) {
      process.stderr.write(`[profile] failed to write report: ${e}\n`);
    }
  };

  flushReport = flushProfile;
  // 'exit' fires synchronously before the process terminates.
  process.on('exit', flushProfile);

  // SIGTERM needs care: registering *any* listener suppresses Node's default
  // termination, so we must not simply return (the process would become
  // unkillable by SIGTERM). Equally we must not `process.exit()` here — this
  // listener registers early (at module load, or right after the workspace
  // `.env` loads), so it usually runs before other SIGTERM handlers, and
  // exiting would starve them: the orchestrator's task cleanup
  // (task-orchestrator.ts), the daemon's shutdown (server.ts) and the plugin
  // worker's socket unlink would all be skipped, and a signalled death would
  // report exit code 0.
  //
  // So: defer to any other handler if one exists — they own shutdown, and the
  // 'exit' flush above will still run (and will capture measures emitted during
  // their cleanup). Only when we are the sole handler do we flush and re-raise,
  // which restores the default action and a genuine signalled exit.
  const onSigterm = () => {
    process.removeListener('SIGTERM', onSigterm);
    if (process.listenerCount('SIGTERM') === 0) {
      // No one else is handling this; re-raising terminates immediately, so
      // 'exit' will not fire. Flush now.
      flushProfile();
      process.kill(process.pid, 'SIGTERM');
    }
  };
  process.on('SIGTERM', onSigterm);
}

/**
 * Writes this process's report now instead of at exit, and returns the
 * directory the run's reports go to. Nx Cloud calls it before uploading them.
 * Measures taken after this call are not reported.
 */
export function flushPerfReport(): string | undefined {
  if (!flushReport) return undefined;
  flushReport();
  return getPerfReportDir(PERF_MODE);
}
// ─────────────────────────────────────────────────────────────────────────────

function isTrackedDetail(detail: unknown): detail is TrackedDetail {
  return (
    typeof detail === 'object' &&
    detail !== null &&
    (detail as any).track === true
  );
}

function onMeasures(entries: PerformanceMeasure[]) {
  const logEnabled = readPerfLoggingMode().enabled;
  const tracked = entries.filter((e) => isTrackedDetail(e.detail));

  // Capture every measure for the profile report before any short-circuit.
  if (REPORTING) {
    for (const entry of entries) {
      if (backfilledMeasures.delete(measureKey(entry))) continue;
      profileEntries.push({
        name: entry.name,
        duration: entry.duration,
        startTime: entry.startTime,
      });
    }
  }

  // Short-circuit before loading analytics / daemon logger (~60ms of native
  // binding + module init) when there's nothing to do.
  if (!logEnabled && tracked.length === 0) return;

  if (logEnabled) {
    logPerf(entries.map((e) => `Time taken for '${e.name}' ${e.duration}ms`));
    logNativeSpans();
  }

  if (tracked.length === 0) return;

  const { customDimensions, reportEvent } =
    require('../analytics') as typeof import('../analytics');
  if (!customDimensions) return;
  const dimensionValues = new Set(Object.values(customDimensions));

  for (const entry of tracked) {
    const { track, ...rest } = entry.detail as TrackedDetail;
    const params: import('../analytics').EventParameters = {
      [customDimensions.duration]: entry.duration,
    };
    for (const [key, value] of Object.entries(rest)) {
      if (dimensionValues.has(key)) params[key] = value;
    }
    reportEvent(entry.name, params);
  }
}

const measureObserver = new PerformanceObserver((list) =>
  onMeasures(list.getEntries() as PerformanceMeasure[])
);
measureObserver.observe({ entryTypes: ['measure'] });

beginPerfReporting();
