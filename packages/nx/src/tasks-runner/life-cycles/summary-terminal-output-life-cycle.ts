import { stripVTControlCharacters } from 'node:util';
import { Task } from '../../config/task-graph';
import { output } from '../../utils/output';
import { terminalOutputPathForHash } from '../terminal-output-path';
import type { LifeCycle, TaskResult } from '../life-cycle';

/**
 * Keep the summary bounded per failure: at most one short compiler diagnostic
 * and a path to the full log, never a transcript.
 *
 * Selected by `--output-style=summary`, and by default when Nx is driven by an
 * AI agent, which otherwise reads thousands of lines of passing output to find
 * the one failure.
 */
export class SummaryTerminalOutputLifeCycle implements LifeCycle {
  private readonly failed: {
    task: Task;
    hasOutput: boolean;
    diagnostic?: string;
  }[] = [];
  private readonly stopped: {
    task: Task;
    hasOutput: boolean;
  }[] = [];
  private readonly completed = new Set<string>();
  private succeeded = 0;
  private cached = 0;
  private cloudLink: { label: string; url: string } | undefined;
  private readonly batchLogs: [batchId: string, path: string][] = [];

  constructor(private readonly tasks: Task[]) {}

  setCloudLink(label: string, url: string): void {
    this.cloudLink = { label, url };
  }

  batchOutputAvailable(batchId: string, path: string): void {
    this.batchLogs.push([batchId, path]);
  }

  /**
   * Nothing is printed as tasks complete. A summary that interleaved with
   * progress would be a transcript again.
   */
  printTaskTerminalOutput(): void {}

  endTasks(taskResults: TaskResult[]): void {
    for (const { task, status, terminalOutput } of taskResults) {
      this.completed.add(task.id);
      switch (status) {
        case 'failure':
          // Whether a log file exists is decided here, not at render time.
          // `persistTerminalOutputs` skips only an undefined `terminalOutput`,
          // so an empty one still writes a 0-byte file - truthiness, not
          // definedness, is what says a reader will find something there.
          this.failed.push({
            task,
            hasOutput: !!terminalOutput,
            diagnostic: firstCompilerError(terminalOutput),
          });
          break;
        case 'stopped':
          // Every task of a stopped batch carries `''`: the worker's partial
          // log is announced as the batch's own artifact now, not folded into
          // any task. So these address a file only when something else wrote
          // one, and the batch log is addressed once below.
          this.stopped.push({
            task,
            hasOutput: !!terminalOutput,
          });
          break;
        case 'local-cache':
        case 'local-cache-kept-existing':
        case 'remote-cache':
          this.cached++;
          this.succeeded++;
          break;
        default:
          this.succeeded++;
      }
    }
  }

  endCommand(): void {
    const skipped = this.tasks.filter((t) => !this.completed.has(t.id)).length;
    const bodyLines: string[] = [];

    for (const { task, hasOutput, diagnostic } of this.failed) {
      bodyLines.push('', ...this.failureBlock(task, hasOutput, diagnostic));
    }
    if (this.stopped.length > 0) {
      bodyLines.push(
        '',
        output.dim('Stopped before finishing:'),
        ...this.stopped.flatMap(({ task, hasOutput }) => {
          const line = `${output.dim('-')} ${task.id}`;
          return task.hash && hasOutput
            ? [
                line,
                output.dim(
                  `  full log: ${terminalOutputPathForHash(task.hash)}`
                ),
              ]
            : [line];
        })
      );
    }
    if (this.batchLogs.length > 0) {
      // One line per worker, not per task: a batch's log explains the whole
      // batch, and no task's own output file contains it.
      bodyLines.push('', output.dim('Batch worker logs:'));
      for (const [batchId, path] of this.batchLogs) {
        bodyLines.push(
          `${output.dim('-')} ${output.dim(`${batchId}: ${path}`)}`
        );
      }
    }
    if (this.cloudLink) {
      bodyLines.push('', `${this.cloudLink.label} ${this.cloudLink.url}`);
    }
    bodyLines.push(
      '',
      output.dim('Re-run with --output-style=static to inline logs.')
    );

    const title = this.countsLine(skipped);
    // A discrete task that never reported was skipped, which fails the run; a
    // continuous one nothing needed is never started
    if (
      this.failed.length > 0 ||
      this.stopped.length > 0 ||
      this.tasks.some((t) => !t.continuous && !this.completed.has(t.id))
    ) {
      output.error({ title, bodyLines });
    } else {
      output.success({ title, bodyLines });
    }
  }

  private countsLine(skipped: number): string {
    const parts = [`${this.succeeded} succeeded`];
    if (this.cached > 0) {
      parts.push(`${this.cached} cached`);
    }
    if (this.failed.length > 0) {
      parts.push(`${this.failed.length} failed`);
    }
    if (this.stopped.length > 0) {
      parts.push(`${this.stopped.length} stopped`);
    }
    if (skipped > 0) {
      parts.push(`${skipped} skipped`);
    }
    return `${this.tasks.length} ${
      this.tasks.length === 1 ? 'task' : 'tasks'
    }: ${parts.join(', ')}`;
  }

  private failureBlock(
    task: Task,
    hasOutput: boolean,
    diagnostic?: string
  ): string[] {
    // No exit code: `completeTasks` rebuilds `TaskResult.code` from the status,
    // so every failure arrives as 1 and a task killed with 137 or a missing
    // binary's 127 would all render `(exit 1)`. Printing a number that is
    // always 1 to a reader whose job is to machine-read this line is worse than
    // printing none. formatCommand is what every other renderer uses, so a task
    // reads the same here as it does under --output-style=static.
    const lines = [
      `${output.colors.red('✖')} ${output.formatCommand(task.id)}`,
    ];

    if (diagnostic) {
      lines.push(`  ${diagnostic}`);
    }

    if (task.hash && hasOutput) {
      lines.push(
        output.dim(`  full log: ${terminalOutputPathForHash(task.hash)}`)
      );
    }

    return lines;
  }
}

function firstCompilerError(terminalOutput = ''): string | undefined {
  const limit = 240;
  for (const [raw] of terminalOutput.matchAll(/^.*error.*$/gm)) {
    let line = stripVTControlCharacters(raw).trim();
    const error =
      /(?:^|\(\d+,\d+\): |:\d+:\d+ - )error [A-Z]+\d+: \S/.exec(line) ??
      /:\d+(?::\d+)?: error: \S/.exec(line);
    if (!error) {
      continue;
    }

    if (line.length > limit && error.index > limit / 2) {
      line = `...${line.slice(error.index - limit / 2)}`;
    }
    if (line.length > limit) {
      line = `${line.slice(0, limit - 3)}...`;
    }

    // A substring can keep the entire task log alive until endCommand.
    return Buffer.from(line)
      .toString()
      .replace(/\p{Cc}/gu, ' ');
  }
}
