import * as pc from 'picocolors';
import { readNxJson } from '../../config/nx-json';
import { Task, TaskGraph } from '../../config/task-graph';
import {
  flushTerminal,
  TuiSummary,
  TaskStatus as NativeTaskStatus,
} from '../../native';
import { isNxCloudUsed } from '../../utils/nx-cloud-utils';
import { isLogGroupingEnabled } from '../../utils/output';
import type { LifeCycle } from '../life-cycle';
import { getLeafTasks } from '../task-graph-utils';
import { formatFlags, formatTargetsAndProjects } from './formatting-utils';
import { printNativeFlakyTasksMessage } from './task-history-life-cycle';

const EXTENDED_LEFT_PAD = `      `;

/** The native orchestrator finds this to tell `native` of stopped and skipped tasks itself */
export class RustTuiSummaryLifeCycle {
  constructor(readonly native: TuiSummary) {}
}

/**
 * What the native orchestrator runs in place of
 * `getTuiTerminalSummaryLifeCycle`. Rust prints the summary.
 */
export function getRustTuiTerminalSummaryLifeCycle({
  projectNames,
  tasks,
  taskGraph,
  args,
  overrides,
  initiatingProject,
  resolveRenderIsDonePromise,
}: {
  projectNames: string[];
  tasks: Task[];
  taskGraph: TaskGraph;
  args: { targets?: string[] };
  overrides: Record<string, unknown>;
  initiatingProject: string | null;
  resolveRenderIsDonePromise: (value: void) => void;
}) {
  const targets = args.targets;
  const runOne = !!initiatingProject && targets?.length === 1;
  const native = new TuiSummary({
    taskCount: tasks.length,
    runOne,
    initiatingProject: initiatingProject ?? undefined,
    target: targets?.[0],
    continuousLeaf: [...getLeafTasks(taskGraph)].some(
      (t) => taskGraph.tasks[t]?.continuous
    ),
    overrideLines: Object.entries(overrides)
      // nx release's data for the publish executor: large, and internal
      .filter(([flag]) => flag !== 'nxReleaseVersionData')
      .map(([flag, value]) => formatFlags(EXTENDED_LEFT_PAD, flag, value)),
    viewLogs: !isNxCloudUsed(readNxJson()),
    grouping: isLogGroupingEnabled(),
    colors: pc.isColorSupported,
  });

  const lifeCycle: LifeCycle = Object.assign(
    new RustTuiSummaryLifeCycle(native),
    {
      startTasks: (tasks) => native.startTasks(tasks.map((t) => t.id)),
      appendTaskOutput: (taskId, output) =>
        native.appendTaskOutput(taskId, output),
      printTaskTerminalOutput: (task, status, output) =>
        native.printTaskTerminalOutput(task.id, status, output ?? ''),
      setTaskStatus: (taskId, status) => {
        if (status === NativeTaskStatus.Stopped) {
          native.setTaskStopped(taskId);
        } else if (status === NativeTaskStatus.Skipped) {
          native.setTaskSkipped(taskId);
        }
      },
      endTasks: (taskResults) =>
        native.endTasks(
          taskResults.map(({ task, status, terminalOutput }) => ({
            taskId: task.id,
            status,
            terminalOutput,
          }))
        ),
      batchOutputAvailable: (batchId, path) =>
        native.batchOutputAvailable(batchId, path),
      endCommand: () => {
        native.endCommand();
        resolveRenderIsDonePromise();
      },
    } satisfies LifeCycle
  );

  const printSummary = () => {
    const text =
      tasks.length === 0
        ? ''
        : runOne
          ? formatTargetsAndProjects([initiatingProject!], targets!, tasks)
          : formatTargetsAndProjects(projectNames, targets, tasks);
    native.printSummary(text, process.stdout.columns);
    flushTerminal();
    printNativeFlakyTasksMessage();
  };

  return { lifeCycle, printSummary };
}
