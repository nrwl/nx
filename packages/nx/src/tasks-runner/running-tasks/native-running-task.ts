import type { RunningTask } from './running-task';

/** A continuous task the native orchestrator runs, as `startContinuousTask` returns it */
export class NativeRunningTask implements RunningTask {
  private exit?: { code: number; terminalOutput: string };
  private exitCallbacks: Array<(code: number) => void> = [];
  private outputCallbacks: Array<
    (output: string, isCommandHeader?: boolean) => void
  > = [];

  constructor(
    private readonly killTask: (signal?: NodeJS.Signals) => Promise<void>,
    private readonly watchOutput: () => Promise<void>
  ) {}

  getResults(): Promise<{ code: number; terminalOutput: string }> {
    return new Promise((resolve) => this.onExit(() => resolve(this.exit!)));
  }

  // Memoized, so a late caller does not hang
  onExit(cb: (code: number) => void): void {
    if (this.exit) {
      cb(this.exit.code);
    } else {
      this.exitCallbacks.push(cb);
    }
  }

  async kill(signal?: NodeJS.Signals): Promise<void> {
    try {
      await this.killTask(signal);
    } catch (e) {
      // Once its exit is handled the run may stop, rejecting this call
      if (!this.exit) {
        throw e;
      }
    }
  }

  onOutput(cb: (output: string, isCommandHeader?: boolean) => void): void {
    this.outputCallbacks.push(cb);
    // Rust sends output only once something reads it
    if (this.outputCallbacks.length === 1) {
      this.watchOutput().catch(() => {});
    }
  }

  output(output: string, isCommandHeader: boolean): void {
    for (const cb of this.outputCallbacks) {
      cb(output, isCommandHeader);
    }
  }

  exited(code: number, terminalOutput: string): void {
    if (this.exit) {
      return;
    }
    this.exit = { code, terminalOutput };
    for (const cb of this.exitCallbacks) {
      cb(code);
    }
    this.exitCallbacks = [];
  }
}
