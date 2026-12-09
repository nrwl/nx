import * as cliCursor from 'cli-cursor';
import * as pc from 'picocolors';
import { readNxJson } from '../../config/nx-json';
import { Task } from '../../config/task-graph';
import { flushTerminal, DynamicOutput } from '../../native';
import { isNxCloudUsed } from '../../utils/nx-cloud-utils';
import { isLogGroupingEnabled, output } from '../../utils/output';
import type { LifeCycle, TaskResult } from '../life-cycle';
import { shareTerminal, unshareTerminal } from '../native-terminal';
import type { TaskStatus } from '../tasks-runner';
import { formatFlags, formatTargetsAndProjects } from './formatting-utils';

const EXTENDED_LEFT_PAD = `      `;

/**
 * What the native orchestrator runs in place of the dynamic run-one and
 * run-many renderers. Rust draws the footer and redraws it every 100ms.
 */
export async function createRustDynamicOutputRenderer({
  initiatingProject,
  projectNames,
  tasks,
  args,
  overrides,
}: {
  initiatingProject?: string;
  projectNames?: string[];
  tasks: Task[];
  args: { targets?: string[]; parallel?: number };
  overrides: Record<string, unknown>;
}): Promise<{ lifeCycle: LifeCycle; renderIsDone: Promise<void> }> {
  const runOne = initiatingProject !== undefined;
  const native = new DynamicOutput({
    runOne,
    tasks: tasks.map((task) => ({ id: task.id, project: task.target.project })),
    initiatingProject,
    targetName: runOne ? tasks[0].target.target : '',
    targets: runOne
      ? formatTargetsAndProjects(
          [initiatingProject],
          [tasks[0].target.target],
          tasks
        )
      : formatTargetsAndProjects(projectNames ?? [], args.targets, tasks),
    projectCount: projectNames?.length ?? 0,
    overrideLines: Object.entries(overrides)
      // nx release's data for the publish executor: large, and internal
      .filter(([flag]) => flag !== 'nxReleaseVersionData')
      .map(([flag, value]) => formatFlags(EXTENDED_LEFT_PAD, flag, value)),
    verbose: overrides.verbose === true,
    parallel: Number.isInteger(args.parallel) ? args.parallel : undefined,
    viewLogs: !isNxCloudUsed(readNxJson()),
    grouping: isLogGroupingEnabled(),
    colors: pc.isColorSupported,
    columns: process.stdout.columns,
  });

  // Its ticker writes between JS's writes, whoever drives it
  const shared = shareTerminal();
  cliCursor.hide();
  const onResize = () => native.setColumns(process.stdout.columns);
  process.stdout.on('resize', onResize);
  process.on('exit', () => {
    native.stop();
    cliCursor.show();
  });
  const onSignal = () => native.stopBySignal();
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal);

  let resolveRenderIsDone: () => void;
  const renderIsDone = new Promise<void>(
    (resolve) => (resolveRenderIsDone = resolve)
  ).then(() => {
    native.stop();
    process.stdout.off('resize', onResize);
    cliCursor.show();
    unshareTerminal();
  });

  const lifeCycle: LifeCycle = {
    // The orchestrator thread waits on this call, before init and after
    // cleanup, so JS's pending writes go first and the queue is written
    // before JS writes again
    async startCommand() {
      await shared;
      await output.drain();
      const done = native.startCommand();
      flushTerminal();
      if (done) resolveRenderIsDone();
    },
    async endCommand() {
      await output.drain();
      native.endCommand();
      flushTerminal();
      resolveRenderIsDone();
    },
    startTasks(tasks: Task[]) {
      native.startTasks(tasks.map((task) => task.id));
    },
    printTaskTerminalOutput(
      task: Task,
      status: TaskStatus,
      terminalOutput: string
    ) {
      native.printTaskTerminalOutput(task.id, status, terminalOutput ?? '');
    },
    endTasks(taskResults: TaskResult[]) {
      native.endTasks(
        taskResults.map(({ task, status }) => ({ taskId: task.id, status }))
      );
    },
  };
  return { lifeCycle, renderIsDone };
}
