import type { RunningTask } from './running-task';

type OutputCallback = (output: string, isCommandHeader?: boolean) => void;

/** A continuous task the native orchestrator runs, as `startContinuousTask` returns it */
export class NativeRunningTask implements RunningTask {
  private exit?: { code: number; terminalOutput: string };
  private exitCallbacks: Array<(code: number, terminalOutput: string) => void> =
    [];
  private outputCallbacks: OutputCallback[] = [];
  // Output from before a caller could subscribe, for its first callback
  private earlyOutput: Array<[string, boolean]> | null = [];

  constructor(
    private readonly killTask: (signal?: NodeJS.Signals) => Promise<void>,
    private readonly watchOutput: (watch: boolean) => void
  ) {}

  getResults(): Promise<{ code: number; terminalOutput: string }> {
    return new Promise((resolve) => this.onExit(() => resolve(this.exit!)));
  }

  // Memoized, so a late caller does not hang
  onExit(cb: (code: number, terminalOutput: string) => void): void {
    if (this.exit) {
      cb(this.exit.code, this.exit.terminalOutput);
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

  onOutput(cb: OutputCallback): void {
    this.outputCallbacks.push(cb);
    if (this.earlyOutput) {
      for (const [output, isCommandHeader] of this.earlyOutput) {
        cb(output, isCommandHeader);
      }
      this.earlyOutput = null;
    } else if (this.outputCallbacks.length === 1) {
      this.setWatching(true);
    }
  }

  /** Once returned, output stops unless something subscribed in this turn */
  returned(): void {
    setImmediate(() => {
      if (this.outputCallbacks.length) {
        return;
      }
      this.earlyOutput = null;
      this.setWatching(false);
    });
  }

  output(output: string, isCommandHeader: boolean): void {
    if (this.earlyOutput) {
      this.earlyOutput.push([output, isCommandHeader]);
      return;
    }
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
      cb(code, terminalOutput);
    }
    this.exitCallbacks = [];
  }

  private setWatching(watch: boolean): void {
    if (this.exit) {
      return;
    }
    try {
      this.watchOutput(watch);
    } catch {
      // Disposed: the task was killed and its output is gone
    }
  }
}
