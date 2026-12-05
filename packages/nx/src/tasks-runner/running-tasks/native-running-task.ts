import type { RunningTask } from './running-task';

type OutputCallback = (output: string, isCommandHeader?: boolean) => void;

/** A continuous task the native orchestrator runs, as `startContinuousTask` returns it */
export class NativeRunningTask implements RunningTask {
  private exit?: { code: number; terminalOutput: string };
  private exitCallbacks: Array<(code: number, terminalOutput: string) => void> =
    [];
  private outputCallbacks: OutputCallback[] = [];
  // The output so far, until the turn after it is returned: each callback
  // that subscribes by then hears all of it, as a JS handle's would
  private earlyOutput: Array<[string, boolean]> | null = [];
  // Rust sends no more output: after the exit when a readyWhen match left commands
  private closed = false;

  constructor(
    private readonly killTask: (signal?: NodeJS.Signals) => Promise<void>,
    private readonly watchOutput: (watch: boolean) => void
  ) {}

  getResults(): Promise<{ code: number; terminalOutput: string }> {
    return new Promise((resolve) => this.onExit(() => resolve(this.exit!)));
  }

  // Memoized, so a late caller does not hang. Until the turn after it is
  // returned, an exit waits for its callbacks to hear the output.
  onExit(cb: (code: number, terminalOutput: string) => void): void {
    if (this.exit && !this.earlyOutput) {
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
    } else if (this.outputCallbacks.length === 1) {
      this.setWatching(true);
    }
  }

  /** Once returned: after this turn, output stops unless something
   * subscribed, and an exit held until then is heard */
  returned(): void {
    setImmediate(() => {
      this.earlyOutput = null;
      if (!this.outputCallbacks.length) {
        this.setWatching(false);
      }
      if (this.exit) {
        this.notifyExit();
      }
    });
  }

  /** Once Rust sends it no more output */
  close(): void {
    this.closed = true;
  }

  output(output: string, isCommandHeader: boolean): void {
    this.earlyOutput?.push([output, isCommandHeader]);
    for (const cb of this.outputCallbacks) {
      cb(output, isCommandHeader);
    }
  }

  exited(code: number, terminalOutput: string): void {
    if (this.exit) {
      return;
    }
    this.exit = { code, terminalOutput };
    if (!this.earlyOutput) {
      this.notifyExit();
    }
  }

  private notifyExit(): void {
    const { code, terminalOutput } = this.exit!;
    for (const cb of this.exitCallbacks) {
      cb(code, terminalOutput);
    }
    this.exitCallbacks = [];
  }

  private setWatching(watch: boolean): void {
    if (this.closed) {
      return;
    }
    try {
      this.watchOutput(watch);
    } catch {
      // Disposed: the task was killed and its output is gone
    }
  }
}
