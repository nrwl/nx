import { statSync } from 'fs';
import { performance } from 'perf_hooks';
import type { OutputStyle } from '../command-line/yargs-utils/shared-options';
import type { ProjectGraph } from '../config/project-graph';
import type { TaskGraph } from '../config/task-graph';
import { parseTaskStatus } from '../native';
import type { NxArgs } from '../utils/command-line-utils';
import { isErrorLike } from '../utils/is-error-like';
import {
  output,
  printsFullTaskOutput,
  printsTaskOutput,
  shouldGroupBatchOutput,
} from '../utils/output';
import type { DefaultTasksRunnerOptions } from './default-tasks-runner';
import type { ForkedProcessTaskRunner } from './forked-process-task-runner';
import type { TaskResult as BatchTaskResult } from '../config/misc-interfaces';
import type { BatchResults } from './batch/batch-messages';
import type { TaskResult } from './life-cycle';
import type { BatchProcess } from './running-tasks/batch-process';
import type { TaskStatus } from './tasks-runner';
import type { Batch } from './tasks-schedule';
import { getPrintableCommandArgsForTask } from './utils';

/** What running and rendering a batch reads from the orchestrator. */
export interface BatchRunContext {
  options: NxArgs & DefaultTasksRunnerOptions;
  projectGraph: ProjectGraph;
  taskGraph: TaskGraph;
  fullTaskGraph: TaskGraph;
  forkedProcessTaskRunner: ForkedProcessTaskRunner;
  tuiEnabled: boolean;
  resolvedOutputStyle: OutputStyle;
  batchFoldRenders: Map<string, number>;
  isStopping: () => boolean;
}

/**
 * Resolve a batch executor's per-task result to a TaskStatus. Prefers an
 * explicit `status` from the executor; falls back to the `success` boolean
 * for executors that pre-date the `status` field.
 */
function resolveBatchTaskStatus(result: {
  success: boolean;
  status?: TaskStatus;
}): TaskStatus {
  return result.status ?? (result.success ? 'success' : 'failure');
}

function batchWorkerLogExplains(status: TaskStatus): boolean {
  switch (status) {
    case 'failure':
    case 'stopped':
    // The worker never reached it, e.g. `@nx/gradle` after a build failure
    // outside the batch's own tasks
    case 'skipped':
      return true;
    case 'success':
    case 'local-cache':
    case 'local-cache-kept-existing':
    case 'remote-cache':
      return false;
    default: {
      const unhandled: never = status;
      void unhandled;
      // Batch executors report their statuses untyped, so an unknown one can
      // still arrive here. Nx can't tell it succeeded, so its log is shown
      return true;
    }
  }
}

/** Whether a path names a file with bytes in it. */
function hasContent(path: string): boolean {
  try {
    return statSync(path).size > 0;
  } catch {
    return false;
  }
}

export async function runBatch(
  ctx: BatchRunContext,
  batch: Batch,
  env: NodeJS.ProcessEnv,
  groupId: number
): Promise<TaskResult[]> {
  const runBatchStart = performance.mark('TaskOrchestrator-run-batch:start');
  let batchProcess: BatchProcess | undefined;
  let workerLogAnnounced = false;
  try {
    batchProcess = await ctx.forkedProcessTaskRunner.forkProcessForBatch(
      batch,
      ctx.projectGraph,
      ctx.fullTaskGraph,
      env,
      printsBatchOutput(ctx)
    );

    // Stream output from batch process to the batch
    batchProcess.onOutput((output) => {
      ctx.options.lifeCycle.appendBatchOutput?.(batch.id, output);
    });

    // Stream task results as they complete
    // Heavy operations (caching, scheduling, complete) happen at batch-end in postRunSteps
    batchProcess.onTaskResults((taskId, result) =>
      applyBatchTaskResult(ctx, taskId, result)
    );

    const results = await batchProcess.getResults();
    const taskResults = batchTaskResults(ctx, results);

    // The capture stream buffers, so both readers below would otherwise be
    // racing bytes that have not reached the file yet.
    await batchProcess.flushCapturedOutput();

    workerLogAnnounced = renderBatchResults(
      ctx,
      batch,
      taskResults,
      batchProcess.getCapturedOutputPath()
    );
    return taskResults;
  } catch (e) {
    await batchProcess?.flushCapturedOutput();
    const crashed = renderCrashedBatch(
      ctx,
      batch,
      e,
      batchProcess?.getCapturedOutputPath()
    );
    workerLogAnnounced = crashed.workerLogAnnounced;
    return crashed.taskResults;
  } finally {
    // Kept only when something failed and the log was announced; an all-green
    // batch's chatter explains nothing and would sit in `batchOutputs/` until
    // the sweep.
    if (!workerLogAnnounced) {
      batchProcess?.discardCapturedOutput();
    }
    const runBatchEnd = performance.mark('TaskOrchestrator-run-batch:end');
    performance.measure(
      'TaskOrchestrator-run-batch',
      runBatchStart.name,
      runBatchEnd.name
    );
  }
}

/** One task's result, as a batch worker reports it on completing the task. */
export function applyBatchTaskResult(
  ctx: BatchRunContext,
  taskId: string,
  result: BatchTaskResult
) {
  const task = ctx.taskGraph.tasks[taskId];
  const status = resolveBatchTaskStatus(result);

  // Append before print so printTaskTerminalOutput finds the PTY already
  // populated and no-ops; reversing the order writes terminalOutput twice.
  if (result.terminalOutput) {
    ctx.options.lifeCycle.appendTaskOutput?.(
      taskId,
      result.terminalOutput,
      false
    );
  }

  // Skipped tasks didn't run, so they have no terminal output and don't
  // need a per-task PTY — calling printTaskTerminalOutput would otherwise
  // allocate one just to write a cursor-hide escape.
  //
  // When the batch is being folded, printing is deferred to batch end
  // (printGroupedBatchOutput), which always renders each task through the
  // life cycle and adds the worker's whole log as a fold when the run
  // asked for full output or any task failed, was stopped or was never
  // reached.
  if (status !== 'skipped' && !shouldGroupBatchOutput()) {
    ctx.options.lifeCycle.printTaskTerminalOutput?.(
      task,
      status,
      result.terminalOutput ?? ''
    );
  }

  task.startTime = result.startTime;
  task.endTime = result.endTime;

  if (result.startTime && result.endTime) {
    ctx.options.lifeCycle.setTaskTiming?.(
      taskId,
      result.startTime,
      result.endTime
    );
  }
  ctx.options.lifeCycle.setTaskStatus?.(taskId, parseTaskStatus(status));
}

/** The results a batch worker reported once it finished. */
export function batchTaskResults(
  ctx: BatchRunContext,
  results: BatchResults
): TaskResult[] {
  return Object.entries(results).map(([taskId, result]) => {
    const task = ctx.taskGraph.tasks[taskId];
    task.startTime = result.startTime;
    task.endTime = result.endTime;
    const status = resolveBatchTaskStatus(result);
    return {
      code: status === 'success' ? 0 : 1,
      task,
      status,
      terminalOutput: result.terminalOutput,
    };
  });
}

/**
 * Renders a finished batch from its complete capture. Returns whether the
 * worker's log was announced, which keeps the capture.
 */
export function renderBatchResults(
  ctx: BatchRunContext,
  batch: Batch,
  taskResults: TaskResult[],
  capturedOutputPath: string | undefined
): boolean {
  if (shouldGroupBatchOutput()) {
    renderBatchOutputSafely(ctx, batch.id, () =>
      printGroupedBatchOutput(ctx, batch, taskResults, capturedOutputPath)
    );
  }
  return announceBatchWorkerLog(ctx, batch.id, taskResults, capturedOutputPath);
}

/**
 * Results for a batch whose worker failed before reporting them, rendered
 * from its complete capture.
 */
export function renderCrashedBatch(
  ctx: BatchRunContext,
  batch: Batch,
  e: unknown,
  capturedOutputPath: string | undefined
): { taskResults: TaskResult[]; workerLogAnnounced: boolean } {
  const isBatchStopping = ctx.isStopping();

  const taskResults = Object.keys(batch.taskGraph.tasks).map((taskId) => {
    const task = ctx.taskGraph.tasks[taskId];
    if (isBatchStopping) {
      task.endTime = Date.now();
    }
    return {
      task,
      code: 1,
      status: (isBatchStopping ? 'stopped' : 'failure') as TaskStatus,
      terminalOutput:
        isBatchStopping || !isErrorLike(e) ? '' : (e.stack ?? e.message),
    };
  });

  const workerLogAnnounced = announceBatchWorkerLog(
    ctx,
    batch.id,
    taskResults,
    capturedOutputPath
  );

  // The worker died without reporting results, so nothing was attributed to
  // a task and no per-task output ran. Everything it wrote went to
  // stdout/stderr, held back under grouping - surface it as one fold. Under
  // a style that prints nothing there is no fold; the log is announced by
  // path above instead. Outside both, it already streamed live. This
  // matters just as much when the batch was stopped: every task
  // is marked stopped whether or not it finished, so the log is the only
  // record of what got through. Only the exit-code error is dropped there,
  // since it restates the cancellation.
  if (shouldGroupBatchOutput() && printsTaskOutput(ctx.resolvedOutputStyle)) {
    const trailer = isBatchStopping || !isErrorLike(e) ? undefined : e.message;
    if (capturedOutputPath || trailer) {
      renderBatchOutputSafely(ctx, batch.id, () =>
        printBatchFold(ctx, batch, taskResults, {
          capturedOutputPath,
          trailer,
        })
      );
    }
  }

  return { taskResults, workerLogAnnounced };
}

/**
 * Under the TUI, batch worker output reaches only the batch's pane, which
 * closes with the batch (or the TUI, if pinned), so it is captured instead.
 */
export function printsBatchOutput(ctx: BatchRunContext): boolean {
  return printsTaskOutput(ctx.resolvedOutputStyle) && !ctx.tuiEnabled;
}

/**
 * Tells the life cycle where the batch worker's own log is, when something
 * failed and its output was not printed as it streamed.
 *
 * The path is announced rather than the bytes copied into a task: one worker
 * produces one log, it explains the batch rather than any single task, and a
 * task's own output file is read back verbatim on a cache hit.
 */
function announceBatchWorkerLog(
  ctx: BatchRunContext,
  batchId: string,
  results: { status: TaskStatus }[],
  capturedOutputPath: string | undefined
): boolean {
  if (!capturedOutputPath || printsBatchOutput(ctx)) {
    return false;
  }
  const failed = results.some((r) => batchWorkerLogExplains(r.status));
  if (!failed) {
    return false;
  }
  // The path is minted when the file is opened, before any byte reaches it,
  // so a capture that failed on its first write leaves one that exists and is
  // empty. Announcing that offers the reader an address holding nothing.
  // Checked after the flush, so the size is what a reader will actually see.
  if (!hasContent(capturedOutputPath)) {
    return false;
  }
  ctx.options.lifeCycle.batchOutputAvailable?.(batchId, capturedOutputPath);
  return true;
}

/**
 * Rendering a batch's output must never change the batch's results. A throw
 * from the printer would otherwise land in `runBatch`'s own error handling:
 * on the resolved path it rewrites every task to `failure` with the printer's
 * stack as its output — reporting a green build red to the life cycles and Nx
 * Cloud — and on the crash path it escapes `runBatch`, replacing the built
 * failure results with the printer's error. Both call sites degrade to a
 * warning here instead.
 */
function renderBatchOutputSafely(
  ctx: BatchRunContext,
  batchId: string,
  render: () => void
) {
  try {
    render();
  } catch (e) {
    output.warn({
      title: `Could not render output for batch ${batchId}`,
      bodyLines: [isErrorLike(e) ? e.message : String(e)],
    });
  }
}

/**
 * Prints a completed batch's output once, under log grouping. Live forwarding
 * was suppressed while grouping, so this is the only copy — which is why the
 * requested output style has to reach this path rather than stopping at the
 * life cycle.
 *
 * Two things are rendered, and they answer different questions.
 *
 * Every task always renders through the life cycle, exactly as in a non-batch
 * run - failures in full, successes collapsed to a line for run-many, plus the
 * initiating project in full for run-one. That is what attributes output to a
 * task, and it is the only place some of it exists: `@nx/jest` synthesizes
 * each task's `terminalOutput` from an aggregated result and never writes
 * those per-project summaries to the worker's stdio at all.
 *
 * The worker's whole captured log is rendered as a fold above them when the
 * run asked for full output, or when any task failed, was stopped or was
 * never reached.
 * A diagnostic that explains a failure is routinely one no task claimed:
 * `@nx/maven`'s batch impl writes its exit-code dump and failed-task outputs
 * to the worker's stderr via `console.error`, and the Maven JVM it spawns
 * points slf4j at `System.out` because its own stderr carries the result
 * protocol - two layers, two streams, both captured and neither attributed to
 * a task - and `@nx/gradle` emits configuration-phase errors before the first
 * `> Task :x:y` header tells it which task to attribute to. Both catch their
 * own crash and backfill task results, so the batch resolves and lands here
 * rather than in the caller's failure path.
 *
 * Rendering both duplicates some bytes, deliberately. `@nx/maven` and
 * `@nx/gradle` tee each task's output into the worker's stdio on the way to
 * `terminalOutput`, so a failing task's body appears in the fold and again in
 * its own block. That is bounded on the default style, where successes
 * collapse to a line each and a crashed batch backfills a short
 * `e.toString()` rather than a body, so the case with the largest fold
 * duplicates the least. Under a full-output style it is not bounded: every
 * task prints in full beside a log that already contains it, which is the
 * price of that style asking for everything. What it buys either way is
 * attribution the fold cannot express. The
 * alternative, letting the fold replace per-task rendering, silently dropped
 * `@nx/jest`'s summaries and is what this shape exists to avoid.
 *
 * A batch that never reported results is handled by the caller instead.
 */
export function printGroupedBatchOutput(
  ctx: BatchRunContext,
  batch: Batch,
  taskResults: TaskResult[],
  capturedOutputPath: string | undefined
) {
  // Reads `resolvedOutputStyle` - what the run actually renders with. The
  // streaming decision deliberately reads `specifiedOutputStyle` instead,
  // since it has to tell a named style from an inferred default. `ctx.options`
  // has its own `outputStyle`, merged from `nx.json`'s tasksRunnerOptions, so
  // the two disagree whenever a style is configured there but not named on the
  // command line.
  const printsFullOutput = printsFullTaskOutput({
    verbose: ctx.options.verbose,
    outputStyle: ctx.resolvedOutputStyle,
  });
  const batchOwnsTheDiagnostic = taskResults.some((r) =>
    batchWorkerLogExplains(r.status)
  );
  if (
    printsTaskOutput(ctx.resolvedOutputStyle) &&
    (printsFullOutput || batchOwnsTheDiagnostic) &&
    capturedOutputPath
  ) {
    // No redirect lines: every task renders itself below, so there is nothing
    // to redirect anyone to.
    printBatchFold(
      ctx,
      batch,
      taskResults,
      { capturedOutputPath },
      { redirectLines: false }
    );
  }

  for (const { task, status, terminalOutput } of taskResults) {
    if (status !== 'skipped') {
      ctx.options.lifeCycle.printTaskTerminalOutput?.(
        task,
        status,
        terminalOutput ?? ''
      );
    }
  }
}

/**
 * Renders a batch's whole output as one fold, plus — unless `redirectLines`
 * is off — a line per task pointing at it. The fold is labelled with the
 * executor and a run-unique id (the same
 * executor can run more than one batch), rather than an arbitrary task. Safe
 * to write to `output` directly: grouping implies GitHub Actions implies a
 * non-TTY, static lifecycle.
 */
function printBatchFold(
  ctx: BatchRunContext,
  batch: Batch,
  taskResults: TaskResult[],
  body: { capturedOutputPath?: string; trailer?: string },
  { redirectLines = true }: { redirectLines?: boolean } = {}
) {
  // batch.id is already `<executor> <n>`, numbered per executor when the batch
  // was scheduled. Deriving a second number here would drift from it, since
  // only batches that render a fold would be counted. The suffix disambiguates
  // re-runs of the same batch rather than replacing the id, so it cannot.
  const renders = (ctx.batchFoldRenders.get(batch.id) ?? 0) + 1;
  ctx.batchFoldRenders.set(batch.id, renders);
  const label =
    renders === 1 ? `batch ${batch.id}` : `batch ${batch.id}:${renders}`;
  const worst = taskResults.some((r) => r.status === 'failure')
    ? 'failure'
    : taskResults.some((r) => r.status === 'stopped')
      ? 'stopped'
      : taskResults.some((r) => r.status === 'skipped')
        ? 'skipped'
        : 'success';
  output.logBatchGroup(label, body, worst);
  if (!redirectLines) {
    return;
  }
  for (const { task, status } of taskResults) {
    if (status !== 'skipped') {
      output.logCommandRedirect(
        getPrintableCommandArgsForTask(task).join(' '),
        status,
        `(output in "${label}" above)`
      );
    }
  }
}
