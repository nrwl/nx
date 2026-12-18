import { RunningTask } from './running-task';
import { RunningTasksService } from '../../native';

export class SharedRunningTask implements RunningTask {
  private exitCallbacks: ((code: number) => void)[] = [];
  private detached = false;

  constructor(
    private runningTasksService: Pick<RunningTasksService, 'getRunningTasks'>,
    taskId: string,
    // Set where the native orchestrator watches the task too
    private native?: { stopped: Promise<void>; detach: () => void }
  ) {
    const finished = this.waitForTaskToFinish(taskId);
    (native ? Promise.race([finished, native.stopped]) : finished).then(() => {
      if (this.detached) {
        return;
      }
      // Finished: a later kill has nothing to detach from
      this.detached = true;
      this.exitCallbacks.forEach((cb) => cb(0));
      this.exitCallbacks = [];
    });
  }

  async getResults(): Promise<{ code: number; terminalOutput: string }> {
    throw new Error('Results cannot be retrieved from a shared task');
  }

  // Detaches from the shared task; the owning process keeps running it.
  kill(): void {
    if (this.detached) {
      return;
    }
    this.detached = true;
    this.native?.detach();
    this.exitCallbacks.forEach((cb) => cb(0));
    this.exitCallbacks = [];
  }

  onExit(cb: (code: number) => void): void {
    this.exitCallbacks.push(cb);
  }

  private async waitForTaskToFinish(taskId: string) {
    // wait for the running task to finish
    do {
      await new Promise((resolve) => setTimeout(resolve, 100));
    } while (
      !this.detached &&
      this.runningTasksService.getRunningTasks([taskId]).length
    );
  }
}
