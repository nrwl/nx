import { NativeRunningTask } from './native-running-task';

describe('NativeRunningTask', () => {
  const handle = () => {
    const kill = vi.fn(async () => {});
    const watch = vi.fn(async () => {});
    return { task: new NativeRunningTask(kill, watch), kill, watch };
  };

  it('settles its results and exit callbacks once, including late ones', async () => {
    const { task } = handle();
    const exits: number[] = [];
    task.onExit((code) => exits.push(code));
    const results = task.getResults();

    task.exited(130, 'out');
    task.exited(1, 'again');
    task.onExit((code) => exits.push(code));

    expect(await results).toEqual({ code: 130, terminalOutput: 'out' });
    expect(await task.getResults()).toEqual({
      code: 130,
      terminalOutput: 'out',
    });
    expect(exits).toEqual([130, 130]);
  });

  it('asks Rust for output once, when the first callback subscribes', () => {
    const { task, watch } = handle();
    const first: [string, boolean?][] = [];
    const second: [string, boolean?][] = [];
    task.onOutput((output, isCommandHeader) =>
      first.push([output, isCommandHeader])
    );
    task.onOutput((output, isCommandHeader) =>
      second.push([output, isCommandHeader])
    );

    task.output('> serve', true);
    task.output('ready', false);

    expect(watch).toHaveBeenCalledTimes(1);
    expect(first).toEqual([
      ['> serve', true],
      ['ready', false],
    ]);
    expect(second).toEqual(first);
  });

  it('kills with the signal it is given', async () => {
    const { task, kill } = handle();
    await task.kill('SIGINT');
    expect(kill).toHaveBeenCalledWith('SIGINT');
  });

  it('resolves a kill the stop of the run rejects once the task exited', async () => {
    const { task, kill } = handle();
    const stopped = new Error('The task orchestrator has stopped');
    kill.mockRejectedValue(stopped);

    await expect(task.kill()).rejects.toBe(stopped);
    task.exited(130, '');
    await expect(task.kill()).resolves.toBeUndefined();
  });
});
