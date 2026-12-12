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
    task.returned();
    await nextTurn();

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

  it('hands each callback that subscribes as it is returned the output so far', async () => {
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
    expect(second).toEqual(first);
  });

  it('holds an exit that comes before it is returned until its output is heard', async () => {
    const { task } = handle();
    const heard: unknown[][] = [];
    task.output('port in use', false);
    task.exited(1, 'port in use');
    task.returned();
    task.onExit((code) => heard.push(['exit', code]));
    task.onOutput((output) => heard.push(['output', output]));
    expect(heard).toEqual([['output', 'port in use']]);

    await nextTurn();
    expect(heard).toEqual([
      ['output', 'port in use'],
      ['exit', 1],
    ]);
    task.onOutput((output) => heard.push(['output', output]));
    expect(heard).toHaveLength(2);
  });

  it('holds an exit that comes as it is returned until a later callback heard the output', async () => {
    const { task } = handle();
    const heard: unknown[][] = [];
    task.output('port in use', false);
    task.returned();
    task.onExit((code) => heard.push(['exit', code]));
    task.exited(1, 'port in use');
    task.onOutput((output) => heard.push(['output', output]));

    await nextTurn();
    expect(heard).toEqual([
      ['output', 'port in use'],
      ['exit', 1],
    ]);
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

  it('lets a callback that subscribes after the exit hear what is left running', async () => {
    const { task, watch } = handle();
    const outputs: string[] = [];
    task.returned();
    task.exited(0, 'serving');
    await nextTurn();
    await task.getResults();
    task.onOutput((output) => outputs.push(output));
    task.output('later', false);

    expect(watch.mock.calls).toEqual([[false], [true]]);
    expect(outputs).toEqual(['later']);
  });

  it('stops asking for output once Rust sends no more', async () => {
    const { task, watch } = handle();
    task.returned();
    task.exited(0, '');
    await nextTurn();
    task.close();
    task.onOutput(() => {});

    expect(watch.mock.calls).toEqual([[false]]);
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
