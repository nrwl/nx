import { Task } from '../../config/task-graph';
import {
  flushTerminal,
  type TuiSummary,
  TaskStatus as NativeTaskStatus,
} from '../../native';
import type { LifeCycle } from '../life-cycle';
import { formatTargetsAndProjects } from './formatting-utils';
import { printNativeFlakyTasksMessage } from './task-history-life-cycle';

/** The native orchestrator finds this to tell `native` of stopped and skipped tasks itself */
export class RustTuiSummaryLifeCycle {
  constructor(readonly native: TuiSummary) {}
}

/**
 * What the native orchestrator runs in place of
 * `getTuiTerminalSummaryLifeCycle`. Rust prints the summary.
 */
export function getRustTuiTerminalSummaryLifeCycle({
  native,
  projectNames,
  tasks,
  args,
  initiatingProject,
  resolveRenderIsDonePromise,
}: {
  native: TuiSummary;
  projectNames: string[];
  tasks: Task[];
  args: { targets?: string[] };
  initiatingProject: string | null;
  resolveRenderIsDonePromise: (value: void) => void;
}) {
  const targets = args.targets;
  const runOne = !!initiatingProject && targets?.length === 1;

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
