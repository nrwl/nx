import * as pc from 'picocolors';
import { Task } from '../../config/task-graph';
import { flushTerminal, NativeTerminalOutput } from '../../native';
import {
  isLogGroupingEnabled,
  output,
  printsFullTaskOutput,
} from '../../utils/output';
import type { LifeCycle, TaskResult } from '../life-cycle';
import { shareTerminal, unshareTerminal } from '../native-terminal';
import { terminalOutputPathForHash } from '../terminal-output-path';
import { TaskStatus } from '../tasks-runner';
import {
  getPrintableCommandArgsForTask,
  getUnparsedOverrideArgs,
} from '../utils';
import { formatFlags, formatTargetsAndProjects } from './formatting-utils';

type Style = 'runOne' | 'runMany' | 'summary' | 'invokeRunner';

/**
 * What the native orchestrator runs in place of the static run-one, run-many,
 * summary and programmatic runner life cycles. Rust renders and writes.
 */
export class RustTerminalOutputLifeCycle implements LifeCycle {
  private readonly native: NativeTerminalOutput;
  private targetsText: string | undefined;
  private shared: Promise<void> | undefined;

  constructor(
    private readonly style: Style,
    private readonly tasks: Task[],
    private readonly projectNames: string[] = [],
    private readonly args: {
      targets?: string[];
      verbose?: boolean;
      outputStyle?: string;
    } = {},
    options: { initiatingProject?: string; overrides?: any } = {}
  ) {
    this.native = new NativeTerminalOutput({
      style,
      tasks: tasks.map((task) => ({
        id: task.id,
        project: task.target.project,
        continuous: !!task.continuous,
        command: getPrintableCommandArgsForTask(task).join(' '),
        overrides: getUnparsedOverrideArgs(task).join(' '),
      })),
      projectNames,
      initiatingProject: options.initiatingProject,
      overrideLines: Object.entries(options.overrides ?? {})
        // nx release's data for the publish executor: large, and internal
        .filter(([flag]) => flag !== 'nxReleaseVersionData')
        .map(([flag, value]) => formatFlags('', flag, value)),
      printsFullOutput: printsFullTaskOutput(args),
      grouping: isLogGroupingEnabled(),
      colors: pc.isColorSupported,
    });
    // Nx Cloud's DTE main job calls it with no orchestrator, start or end. The
    // programmatic runner's never ends, and runs only inside the orchestrator's.
    if (style !== 'invokeRunner') this.shared = shareTerminal();
  }

  private targets(): string | undefined {
    if (
      this.tasks.length === 0 ||
      (this.style !== 'runOne' && this.style !== 'runMany')
    ) {
      return undefined;
    }
    return (this.targetsText ??= formatTargetsAndProjects(
      this.projectNames,
      this.args.targets,
      this.tasks
    ));
  }

  // Outside the orchestrator's run, so JS's pending writes go first and the
  // queue is written before JS writes again
  async startCommand(): Promise<void> {
    await this.shared;
    await output.drain();
    this.native.startCommand(this.targets(), process.stdout.columns);
    flushTerminal();
  }

  async endCommand(): Promise<void> {
    await output.drain();
    this.native.endCommand(this.targets(), process.stdout.columns);
    flushTerminal();
    if (this.shared) {
      this.shared = undefined;
      unshareTerminal();
    }
  }

  endTasks(taskResults: TaskResult[]): void {
    this.native.endTasks(
      taskResults.map(({ task, status, terminalOutput }) => ({
        taskId: task.id,
        status,
        hasOutput: !!terminalOutput,
        logPath: task.hash ? terminalOutputPathForHash(task.hash) : undefined,
      }))
    );
  }

  printTaskTerminalOutput(
    task: Task,
    status: TaskStatus,
    terminalOutput: string
  ): void {
    if (this.style !== 'summary') {
      this.native.printTaskTerminalOutput(
        task.id,
        status,
        terminalOutput ?? ''
      );
    }
  }

  setCloudLink(label: string, url: string): void {
    this.native.setCloudLink(label, url);
  }

  batchOutputAvailable(batchId: string, path: string): void {
    this.native.batchOutputAvailable(batchId, path);
  }
}
