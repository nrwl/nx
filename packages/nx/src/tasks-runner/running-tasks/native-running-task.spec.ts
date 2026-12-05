import { setImmediate as nextTurn } from 'node:timers/promises';
import { NativeRunningTask } from './native-running-task';

describe('NativeRunningTask', () => {
  const handle = () => {
    const kill = vi.fn(async () => {});
    const watch = vi.fn((_watch: boolean) => {});
    return { task: new NativeRunningTask(kill, watch), kill, watch };
  };

  it('settles its results and exit callbacks once, including late ones', async () => {
    const { task } = handle();
    const exits: [number, string][] = [];
    task.onExit((code, terminalOutput) => exits.push([code, terminalOutput]));
    const results = task.getResults();

    task.exited(130, 'out');
    task.exited(1, 'again');
    task.onExit((code, terminalOutput) => exits.push([code, terminalOutput]));

    expect(await results).toEqual({ code: 130, terminalOutput: 'out' });
    expect(await task.getResults()).toEqual({
      code: 130,
      terminalOutput: 'out',
    });
    expect(exits).toEqual([
      [130, 'out'],
      [130, 'out'],
    ]);
  });

  it('hands its first callback the output from before it subscribed', async () => {
    const { task, watch } = handle();
    const first: [string, boolean?][] = [];
    const second: [string, boolean?][] = [];
    task.output('> serve', true);
    task.returned();
    task.onOutput((output, isCommandHeader) =>
      first.push([output, isCommandHeader])
    );
    task.onOutput((output, isCommandHeader) =>
      second.push([output, isCommandHeader])
    );
    task.output('ready', false);
    await nextTurn();

    expect(watch).not.toHaveBeenCalled();
    expect(first).toEqual([
      ['> serve', true],
      ['ready', false],
    ]);
    expect(second).toEqual([['ready', false]]);
  });

  it('stops output nothing subscribed to as it was returned, until something does', async () => {
    const { task, watch } = handle();
    const outputs: string[] = [];
    task.output('early', false);
    task.returned();
    await nextTurn();
    task.output('in flight', false);

    expect(watch.mock.calls).toEqual([[false]]);
    task.onOutput((output) => outputs.push(output));
    task.output('later', false);

    expect(watch.mock.calls).toEqual([[false], [true]]);
    expect(outputs).toEqual(['later']);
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
