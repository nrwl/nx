import { SharedRunningTask } from './shared-running-task';

describe('SharedRunningTask', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('should fire exit callbacks once when the owning process finishes the task', async () => {
    const service = { getRunningTasks: vi.fn(() => ['t1']) };
    const task = new SharedRunningTask(service as any, 't1');
    const exits: number[] = [];
    task.onExit((code) => exits.push(code));

    await vi.advanceTimersByTimeAsync(300);
    expect(exits).toEqual([]);

    service.getRunningTasks.mockReturnValue([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(exits).toEqual([0]);
  });

  it('should stop watching the db and not re-fire exit callbacks after kill()', async () => {
    const service = { getRunningTasks: vi.fn(() => ['t1']) };
    const task = new SharedRunningTask(service as any, 't1');
    const exits: number[] = [];
    task.onExit((code) => exits.push(code));

    await vi.advanceTimersByTimeAsync(500);
    const pollsBeforeKill = service.getRunningTasks.mock.calls.length;
    expect(pollsBeforeKill).toBeGreaterThan(0);

    task.kill();
    expect(exits).toEqual([0]);

    // The watcher previously kept polling (and re-fired callbacks) until the
    // owning process finished, pinning the caller's object graph.
    await vi.advanceTimersByTimeAsync(1000);
    expect(service.getRunningTasks.mock.calls.length).toBe(pollsBeforeKill);
    expect(exits).toEqual([0]);

    task.kill();
    expect(exits).toEqual([0]);
  });

  it('should exit once the native orchestrator stops watching it', async () => {
    const service = { getRunningTasks: vi.fn(() => ['t1']) };
    let stop!: () => void;
    const stopped = new Promise<void>((resolve) => (stop = resolve));
    const task = new SharedRunningTask(service as any, 't1', {
      stopped,
      detach: vi.fn(),
    });
    const exits: number[] = [];
    task.onExit((code) => exits.push(code));

    await vi.advanceTimersByTimeAsync(300);
    expect(exits).toEqual([]);

    stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(exits).toEqual([0]);
  });

  it('should not fire exit callbacks again when killed after it finished', async () => {
    const service = { getRunningTasks: vi.fn(() => [] as string[]) };
    const detach = vi.fn();
    const task = new SharedRunningTask(service as any, 't1', {
      stopped: new Promise(() => {}),
      detach,
    });
    const exits: number[] = [];
    task.onExit((code) => exits.push(code));

    await vi.advanceTimersByTimeAsync(200);
    task.kill();

    expect(exits).toEqual([0]);
    expect(detach).not.toHaveBeenCalled();
  });

  it('should exit when the row goes while the native orchestrator still watches it', async () => {
    const service = { getRunningTasks: vi.fn(() => ['t1']) };
    const task = new SharedRunningTask(service as any, 't1', {
      stopped: new Promise(() => {}),
      detach: vi.fn(),
    });
    const exits: number[] = [];
    task.onExit((code) => exits.push(code));

    service.getRunningTasks.mockReturnValue([]);
    await vi.advanceTimersByTimeAsync(200);

    expect(exits).toEqual([0]);
  });

  it('should not exit again once the native orchestrator stops after a kill', async () => {
    const service = { getRunningTasks: vi.fn(() => ['t1']) };
    let stop!: () => void;
    const task = new SharedRunningTask(service as any, 't1', {
      stopped: new Promise<void>((resolve) => (stop = resolve)),
      detach: vi.fn(),
    });
    const exits: number[] = [];
    task.onExit((code) => exits.push(code));

    task.kill();
    stop();
    await vi.advanceTimersByTimeAsync(0);

    expect(exits).toEqual([0]);
  });

  it('should detach the native orchestrator once when killed', () => {
    const service = { getRunningTasks: vi.fn(() => ['t1']) };
    const detach = vi.fn();
    const task = new SharedRunningTask(service as any, 't1', {
      stopped: new Promise(() => {}),
      detach,
    });

    task.kill();
    task.kill();
    expect(detach).toHaveBeenCalledTimes(1);
  });
});
