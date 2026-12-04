import type { ProjectGraph } from '../config/project-graph';
import type { Task } from '../config/task-graph';
import { logger } from '../utils/logger';
import { PseudoTerminal } from './pseudo-terminal';
import { planNativeRunCommands, type TaskLaunchContext } from './task-launch';

describe('planNativeRunCommands', () => {
  let ptySupported = true;
  beforeEach(() => {
    ptySupported = true;
    vi.spyOn(PseudoTerminal, 'isSupported').mockImplementation(
      () => ptySupported
    );
  });
  afterEach(() => vi.restoreAllMocks());

  const projectWith = (options: Record<string, unknown>) => ({
    root: 'libs/proj',
    targets: { go: { executor: 'nx:run-commands', options } },
  });
  const contextFor = (
    options: Record<string, unknown>,
    overrides: Partial<TaskLaunchContext> = {}
  ): TaskLaunchContext => {
    const projects = { proj: projectWith(options) };
    const projectGraph = {
      nodes: { proj: { name: 'proj', type: 'lib', data: projects.proj } },
      dependencies: {},
    } as unknown as ProjectGraph;
    return {
      projects,
      projectGraph,
      tuiEnabled: false,
      ...overrides,
    } as unknown as TaskLaunchContext;
  };
  const task = {
    id: 'proj:go',
    target: { project: 'proj', target: 'go' },
    overrides: {},
    projectRoot: 'libs/proj',
    outputs: [],
  } as unknown as Task;
  const plan = (
    options: Record<string, unknown>,
    overrides: Partial<TaskLaunchContext> = {},
    isLastTask = false
  ) =>
    planNativeRunCommands(
      contextFor(options, overrides),
      task,
      false,
      {},
      isLastTask
    );

  it('plans plain commands without the TUI', () => {
    expect(plan({ command: 'echo hi' })).toMatchObject({
      commands: ['echo hi'],
    });
    expect(plan({ command: 'echo hi' })?.pty).toBeUndefined();
  });

  it('leaves the only task to JS without the TUI, for its pty', () => {
    expect(plan({ command: 'echo hi' }, {}, true)).toBeUndefined();
  });

  it('plans a lone command on a pty when the native orchestrator holds the TUI', () => {
    const tui = { tuiEnabled: true, nativeTui: true };
    expect(plan({ command: 'echo hi' }, tui, true)).toMatchObject({
      commands: ['echo hi'],
      pty: true,
    });
  });

  it('leaves the TUI to JS when the native orchestrator does not hold it', () => {
    expect(
      plan({ command: 'echo hi' }, { tuiEnabled: true, nativeTui: false })
    ).toBeUndefined();
  });

  it('leaves several commands under the TUI to JS', () => {
    expect(
      plan(
        { commands: ['echo one', 'echo two'] },
        { tuiEnabled: true, nativeTui: true }
      )
    ).toBeUndefined();
  });

  it('leaves a task whose planning warns to its start when planning ahead', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const options = { command: 'echo hi', extra: { not: 'forwarded' } };
    const context = contextFor(options);

    expect(
      planNativeRunCommands(context, task, false, {}, false, true)
    ).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();

    expect(plan(options)).toMatchObject({ commands: ['echo hi'] });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('Option "extra" was not forwarded')
    );
  });

  it('plans the same commands each time a task is planned', () => {
    const context = contextFor({ commands: [{ command: 'jest' }] });
    const withArgs = {
      ...task,
      overrides: { __overrides_unparsed__: ['src/a.spec.ts'] },
    } as Task;
    const commands = () =>
      planNativeRunCommands(context, withArgs, false, {}, false)?.commands;

    expect(commands()).toEqual(['jest src/a.spec.ts']);
    expect(commands()).toEqual(['jest src/a.spec.ts']);
  });

  it('leaves the TUI to JS where a pty is unsupported', () => {
    ptySupported = false;
    expect(
      plan({ command: 'echo hi' }, { tuiEnabled: true, nativeTui: true })
    ).toBeUndefined();
  });
});
