import { hideCursor, showCursor } from '../../utils/cursor';
import { Task } from '../../config/task-graph';
import { flushTerminal, type DynamicOutput } from '../../native';
import { output } from '../../utils/output';
import type { LifeCycle, TaskResult } from '../life-cycle';
import { shareTerminal, unshareTerminal } from '../native-terminal';
import type { TaskStatus } from '../tasks-runner';

/**
 * What the native orchestrator runs in place of the dynamic run-one and
 * run-many renderers. Rust draws the footer and redraws it every 100ms.
 */
export async function createRustDynamicOutputRenderer(
  native: DynamicOutput
): Promise<{ lifeCycle: LifeCycle; renderIsDone: Promise<void> }> {
  native.startClock();
  // Its ticker writes between JS's writes, whoever drives it
  const shared = shareTerminal();
  hideCursor();
  const onResize = () => native.setColumns(process.stdout.columns);
  process.stdout.on('resize', onResize);
  process.on('exit', () => {
    native.stop();
    showCursor();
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
    showCursor();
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
