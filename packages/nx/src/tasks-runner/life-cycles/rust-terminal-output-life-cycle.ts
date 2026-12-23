import { flushTerminal, type TerminalOutput } from '../../native-bindings';
import { output } from '../../utils/output';
import { CompositeLifeCycle, type LifeCycle } from '../life-cycle';
import { shareTerminal, unshareTerminal } from '../native-terminal';

/**
 * What the native orchestrator runs in place of the static run-one, run-many,
 * summary and programmatic runner life cycles. Rust renders and writes.
 */
export function createRustTerminalOutputLifeCycle(
  native: TerminalOutput,
  style: 'runOne' | 'runMany' | 'summary' | 'invokeRunner'
): LifeCycle {
  // Nx Cloud's DTE main job calls it with no orchestrator, start or end. The
  // programmatic runner's never ends, and runs only inside the orchestrator's.
  let shared = style !== 'invokeRunner' ? shareTerminal() : undefined;
  return new CompositeLifeCycle([
    native,
    {
      // The orchestrator thread waits on this call, before init and after
      // cleanup, so JS's pending writes go first and the queue is written
      // before JS writes again
      async startCommand() {
        await shared;
        await output.drain();
        native.writeStart(process.stdout.columns);
        await flushTerminal();
      },
      async endCommand() {
        await output.drain();
        native.writeEnd(process.stdout.columns);
        await flushTerminal();
        if (shared) {
          shared = undefined;
          await unshareTerminal();
        }
      },
    },
  ]);
}
