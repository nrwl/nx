import { Task } from '../../config/task-graph';
import { flushTerminal, type TuiSummary } from '../../native-bindings';
import { CompositeLifeCycle } from '../life-cycle';
import { formatTargetsAndProjects } from './formatting-utils';
import { printNativeFlakyTasksMessage } from './task-history-life-cycle';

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

  // The native orchestrator finds `native` in here, to mark tasks itself
  const lifeCycle = new CompositeLifeCycle([
    native,
    { endCommand: () => resolveRenderIsDonePromise() },
  ]);

  const printSummary = async () => {
    const text =
      tasks.length === 0
        ? ''
        : runOne
          ? formatTargetsAndProjects([initiatingProject!], targets!, tasks)
          : formatTargetsAndProjects(projectNames, targets, tasks);
    native.printSummary(text, process.stdout.columns);
    await flushTerminal();
    printNativeFlakyTasksMessage();
  };

  return { lifeCycle, printSummary };
}
