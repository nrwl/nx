import { appendFileSync } from 'node:fs';
import {
  TaskReadiness,
  type BatchInfo,
  type PerformanceSummaryPayload,
} from '../../native';
import { TaskGraph } from '../../config/task-graph';
import {
  buildExitSummaryPayload,
  formatReport,
  formatReportMarkdown,
} from './performance-report';
import { LifeCycle, TaskResult } from '../life-cycle';
import { isTuiEnabled } from '../is-tui-enabled';
import {
  PerformanceAnalysis,
  type PerformanceLifeCycleOptions,
  type PerformanceSummary,
  type TaskTiming,
} from './performance-analysis';

/**
 * Measures how much wall-clock a run loses to parallelism contention versus its
 * critical-path floor, and reports it at the end of a run. Added on every run by
 * `constructLifeCycles` unless the native experiment is on, where the native
 * orchestrator analyzes the run instead. Only emitted where the report is flushed (the CLI
 * `invokeTasksRunner` path) — the programmatic `init-tasks-runner` path collects
 * timings but never displays them.
 *
 * overhead = runDuration − criticalPathDuration, split by CAUSE off the occupancy
 * timeline: slot-queued time (recoverable by parallelism / machines) versus
 * coordinator time (hashing, scheduling, continuous-dep waits).
 *
 * Scope: discrete tasks only. Continuous tasks (no end time) are excluded; a
 * discrete task's wait for a continuous dependency to start, or to be ready, is
 * eligibility, not contention.
 */
export class PerformanceLifeCycle implements LifeCycle {
  private readonly timings = new Map<string, TaskTiming>();
  /** taskId → terminal status (cache hit vs ran), for the cache summary. */
  private readonly statuses = new Map<string, TaskResult['status']>();
  /** taskId → other tasks in its batch (batches run sequentially). */
  private readonly batchSiblings = new Map<string, string[]>();
  /** Resolved `--parallel`, set by the runner via {@link startCommand}'s second arg once the thread pool is sized. */
  private parallel = 1;

  constructor(
    private readonly taskGraph: TaskGraph,
    private readonly options: PerformanceLifeCycleOptions = {}
  ) {
    activePerformanceLifeCycle = this;
  }

  // === Lifecycle hooks (called by the orchestrator as the run progresses) ===

  /**
   * The runner passes the resolved `--parallel` (getThreadPoolSize's `discrete`) as the
   * second arg; the first (thread count) is for the TUI and ignored here.
   */
  startCommand(_threadCount?: number, parallel?: number): void {
    if (parallel != null) {
      this.parallel = parallel;
    }
  }

  registerRunningBatch(_batchId: string, batchInfo: BatchInfo): void {
    for (const id of batchInfo.taskIds) {
      this.batchSiblings.set(
        id,
        batchInfo.taskIds.filter((other) => other !== id)
      );
    }
  }

  setTaskReadiness(taskId: string, readiness: TaskReadiness): void {
    const entry = this.entry(taskId);
    // Each waiter polling a shared producer reports Ready; the first one counts.
    if (readiness === TaskReadiness.Ready && entry.readyTime == null) {
      entry.readyTime = Date.now();
    }
  }

  endTasks(taskResults: TaskResult[]): void {
    // Called incrementally (per group/batch); accumulate so the last call sees every timing.
    for (const { task, status } of taskResults) {
      const entry = this.entry(task.id);
      // `!= null`, not truthiness: synthetic/relative timelines can legitimately start at 0.
      if (task.startTime != null) {
        entry.startTime = task.startTime;
      }
      if (task.endTime != null) {
        entry.endTime = task.endTime;
      }
      if (status != null) {
        this.statuses.set(task.id, status);
      }
    }
  }

  private entry(taskId: string): TaskTiming {
    let entry = this.timings.get(taskId);
    if (!entry) {
      entry = { continuous: this.taskGraph.tasks[taskId]?.continuous ?? false };
      this.timings.set(taskId, entry);
    }
    return entry;
  }

  /** Analyze the collected timings into a structured summary, or `null` when no discrete task timings were recorded. */
  getSummary(): PerformanceSummary | null {
    return new PerformanceAnalysis(
      this.timings,
      this.statuses,
      this.taskGraph,
      this.batchSiblings,
      this.parallel,
      this.options
    ).summary();
  }
}

/** What the report reads its summary from: this life cycle, or the native orchestrator's */
export interface PerformanceSource {
  getSummary(): PerformanceSummary | null;
}

/** The most recently constructed performance source, read after the run. Cleared once consumed. */
let activePerformanceLifeCycle: PerformanceSource | null = null;

export function setActivePerformanceSource(source: PerformanceSource): void {
  activePerformanceLifeCycle = source;
}

/**
 * Structured report for the TUI's exit-countdown popup, or null when nothing to
 * show. Clears the active lifecycle so the popup owns the report and a later terminal
 * flush can't re-print it. Best-effort: a throw degrades to null.
 */
export function getPerformanceSummaryPayload(): PerformanceSummaryPayload | null {
  const lifeCycle = activePerformanceLifeCycle;
  if (!lifeCycle) {
    return null;
  }
  try {
    const summary = lifeCycle.getSummary();
    if (!summary) {
      return null;
    }
    activePerformanceLifeCycle = null;
    return buildExitSummaryPayload(summary);
  } catch (e) {
    // Best-effort: the report must never break the run. Surface the cause only under
    // verbose logging so a missing report stays debuggable.
    if (process.env.NX_VERBOSE_LOGGING === 'true') {
      console.error(e);
    }
    return null;
  }
}

/**
 * The performance report payload for `endCommand`'s TUI exit popup, or undefined when the
 * report should instead be flushed to the terminal — non-TUI runs, or a single task (the
 * complement of run-command's flush gate). Reading it consumes the report so the flush
 * won't reprint it.
 */
export function getPerformanceReport(
  taskCount: number
): PerformanceSummaryPayload | undefined {
  if (!isTuiEnabled() || taskCount <= 1) {
    return undefined;
  }
  return getPerformanceSummaryPayload() ?? undefined;
}

/**
 * Print the performance report (if enabled) after the run summary. Called once the
 * terminal is restored, so it appears in every output mode including the TUI.
 *
 * `printToTerminal: false` skips the terminal copy and keeps the GitHub Actions job
 * summary. The `summary` output style passes it: its reader is an AI agent, which
 * cannot act on the report's recommendations and pays context for every line.
 */
export function flushPerformanceReport({
  printToTerminal = true,
}: { printToTerminal?: boolean } = {}): void {
  const lifeCycle = activePerformanceLifeCycle;
  activePerformanceLifeCycle = null;
  if (!lifeCycle) {
    return;
  }
  // Cosmetic report; a throw (e.g. EPIPE to a closed pipe) must never mask the
  // real task error or fail an otherwise successful run.
  try {
    const summary = lifeCycle.getSummary();
    if (!summary) {
      return;
    }
    // restore_terminal cooks the terminal back post-TUI, so console.log's plain \n
    // renders fine; it also supplies the single trailing newline formatReport omits.
    if (printToTerminal) {
      console.log(formatReport(summary));
    }
    // In GitHub Actions, also append the report to the job summary page — the same stats
    // as above, led by the run's outcome (a failed-tasks list, or a success line).
    // Independent of the console.log above so neither masks the other.
    writePerformanceReportToGitHubActions(summary);
  } catch (e) {
    // Best-effort report; never let it affect the run's exit behavior. Surface the
    // cause only under verbose logging.
    if (process.env.NX_VERBOSE_LOGGING === 'true') {
      console.error(e);
    }
  }
}

/**
 * Append the performance report to the GitHub Actions job summary page when running in
 * Actions (`$GITHUB_STEP_SUMMARY` is set there and nowhere else). No-op otherwise. The
 * Markdown is rendered below the guard, so non-CI runs don't pay to format a report
 * nothing reads. Best-effort: a write failure must never affect the run.
 *
 * Skipped for a nested run (one nx command invoked by another nx task's command), so only
 * the outermost run writes to the summary. Nx sets `NX_TASK_TARGET_PROJECT` on every task's
 * environment, which a nested nx inherits; its absence marks the top-level invocation (the
 * same "NX is already running" signal `nx exec` uses).
 */
function writePerformanceReportToGitHubActions(
  summary: PerformanceSummary
): void {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (
    process.env.GITHUB_ACTIONS !== 'true' ||
    !summaryPath ||
    process.env.NX_TASK_TARGET_PROJECT
  ) {
    return;
  }
  try {
    const report = formatReportMarkdown(summary, currentNxCommand());
    appendFileSync(summaryPath, `${report}\n`);
  } catch (e) {
    if (process.env.NX_VERBOSE_LOGGING === 'true') {
      console.error(e);
    }
  }
}

/**
 * The nx command as typed — everything after the nx bin (`process.argv[0]` is node,
 * `[1]` is the bin). Only read on the CLI flush path, where argv is always the real nx
 * invocation, so it identifies the run in the summary heading.
 */
function currentNxCommand(): string {
  return process.argv.slice(2).join(' ').trim();
}
