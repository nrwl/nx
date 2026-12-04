import type { ProjectGraph } from '../config/project-graph';
import type { Task } from '../config/task-graph';
import { logger } from '../utils/logger';
import { planNativeRunCommands, type TaskLaunchContext } from './task-launch';

describe('planNativeRunCommands', () => {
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
    overrides: Partial<TaskLaunchContext> = {}
  ) => planNativeRunCommands(contextFor(options, overrides), task, false, {});

  it('plans a lone command', () => {
    expect(plan({ command: 'echo hi' })).toMatchObject({
      commands: ['echo hi'],
      parallel: false,
    });
  });

  it('plans several commands under the TUI, for the orchestrator to run on a pty', () => {
    expect(
      plan(
        { commands: ['echo one', 'echo two'], parallel: false },
        { tuiEnabled: true, nativeTui: true }
      )
    ).toMatchObject({ commands: ['echo one', 'echo two'] });
  });

  it('leaves the TUI to JS when the native orchestrator does not hold it', () => {
    expect(
      plan({ command: 'echo hi' }, { tuiEnabled: true, nativeTui: false })
    ).toBeUndefined();
  });

  it('plans the tty option for the pty', () => {
    expect(plan({ command: 'echo hi', tty: false })?.tty).toBe(false);
  });

  it('leaves a task whose planning warns under the TUI to JS', () => {
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    expect(
      plan(
        { command: 'echo hi', extra: { not: 'forwarded' } },
        { tuiEnabled: true, nativeTui: true }
      )
    ).toBeUndefined();
  });

  it('leaves a task whose planning warns to its start when planning ahead', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const options = { command: 'echo hi', extra: { not: 'forwarded' } };
    const context = contextFor(options);

    expect(
      planNativeRunCommands(context, task, false, {}, true)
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
      planNativeRunCommands(context, withArgs, false, {})?.commands;

    expect(commands()).toEqual(['jest src/a.spec.ts']);
    expect(commands()).toEqual(['jest src/a.spec.ts']);
  });
});
