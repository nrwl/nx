import type { ProjectGraph } from '../config/project-graph';
import type { Task } from '../config/task-graph';
import { logger } from '../utils/logger';
import { output } from '../utils/output';
import {
  planNativeFork,
  planNativeRunCommands,
  runCommandsOptionsJson,
  type TaskLaunchContext,
} from './task-launch';

describe('runCommandsOptionsJson', () => {
  const task = {
    id: 'proj:go',
    target: { project: 'proj', target: 'go' },
    overrides: { __overrides_unparsed__: [] },
  } as unknown as Task;
  const json = (options: unknown, executor = 'nx:run-commands') =>
    runCommandsOptionsJson(
      {
        nodes: {
          proj: {
            name: 'proj',
            type: 'lib',
            data: {
              root: 'libs/proj',
              targets: {
                go: {
                  executor,
                  options,
                  defaultConfiguration: 'prod',
                  configurations: { prod: { a: 1 } },
                },
              },
            },
          },
        },
        dependencies: {},
      } as unknown as ProjectGraph,
      task
    );

  it('sends what run-commands merges, with the default configuration', () => {
    const options = { command: 'echo', n: 1.5, list: [{ a: null }] };
    expect(JSON.parse(json(options)!)).toEqual({
      overrides: { __overrides_unparsed__: [] },
      configuration: 'prod',
      options,
      configurations: { prod: { a: 1 } },
    });
  });

  it('sends nothing for another executor', () => {
    expect(json({ command: 'echo' }, 'nx:noop')).toBeUndefined();
  });

  it('sends nothing JSON would not carry exactly', () => {
    class Instance {}
    for (const value of [
      new Date(0),
      NaN,
      Infinity,
      -0,
      BigInt(1),
      new Instance(),
      undefined,
      () => 1,
      { toJSON: () => 1 },
    ]) {
      expect(json({ command: 'echo', value })).toBeUndefined();
      expect(json({ command: 'echo', list: [value] })).toBeUndefined();
    }
  });
});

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

  it('plans parallel commands with their styles and readyWhen', () => {
    expect(
      plan({
        commands: [
          { command: 'echo one', prefix: 'a', color: 'red' },
          'echo two',
        ],
        parallel: true,
        readyWhen: ['one', 'two'],
      })
    ).toMatchObject({
      commands: ['echo one', 'echo two'],
      parallel: true,
      styles: [{ prefix: 'a', color: 'red' }, {}],
      readyWhen: ['one', 'two'],
    });
  });

  it('runs a lone command with readyWhen in parallel, as runCommands does', () => {
    expect(plan({ command: 'serve', readyWhen: 'up' })).toMatchObject({
      parallel: true,
      readyWhen: ['up'],
    });
  });

  it('leaves the options runCommands rejects to JS', () => {
    expect(
      plan({ commands: ['a', 'b'], parallel: false, readyWhen: 'up' })
    ).toBeUndefined();
    expect(
      plan({ commands: [{ command: 'a', color: 'red' }], parallel: false })
    ).toBeUndefined();
  });

  it('treats an empty prefix as unset, as run-commands does', () => {
    const planned = plan({
      commands: [{ command: 'a', prefix: '' }],
      parallel: false,
    });
    expect(planned?.commands).toEqual(['a']);
    expect(planned?.styles[0].prefix).toBeUndefined();
  });

  it('leaves the warnings of options it rejects to runCommands', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const options = {
      commands: [{ command: 'a', color: 'red' }],
      parallel: false,
      extra: { nested: true },
    };
    expect(plan(options)).toBeUndefined();
    expect(warn).not.toHaveBeenCalled();
    expect(plan({ ...options, parallel: true })).toBeDefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('declines a readyWhen plan for a JS handle before it logs anything', () => {
    const logCommand = vi
      .spyOn(output, 'logCommand')
      .mockImplementation(() => {});
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const context = contextFor({
      command: 'serve',
      readyWhen: 'up',
      extra: { nested: true },
    });
    const parsed = { ...task, overrides: { __overrides_unparsed__: [] } };
    try {
      expect(
        planNativeRunCommands(context, parsed, true, {}, true)
      ).toBeUndefined();
      expect(logCommand).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();

      expect(planNativeRunCommands(context, parsed, true, {})).toMatchObject({
        readyWhen: ['up'],
      });
      expect(logCommand).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledTimes(1);
      // As `launchTask` logs the command before `runCommands` warns
      expect(logCommand.mock.invocationCallOrder[0]).toBeLessThan(
        warn.mock.invocationCallOrder[0]
      );
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('plans prefixed streamed output with the project to prefix', () => {
    vi.spyOn(output, 'logCommand').mockImplementation(() => {});
    vi.stubEnv('NX_PREFIX_OUTPUT', 'true');
    try {
      const context = contextFor({ command: 'echo hi' });
      const parsed = { ...task, overrides: { __overrides_unparsed__: [] } };
      expect(planNativeRunCommands(context, parsed, true, {})?.prefix).toBe(
        'proj'
      );
      expect(plan({ command: 'echo hi' })?.prefix).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('plans the tty option for the pty', () => {
    expect(plan({ command: 'echo hi', tty: false })?.tty).toBe(false);
  });

  it("hands warnings to the TUI's pane instead of logging them", () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const options = { command: 'echo hi', extra: { not: 'forwarded' } };
    expect(
      plan(options, { tuiEnabled: true, nativeTui: true })?.warnings
    ).toEqual([
      'Option "extra" was not forwarded to the command for proj:go because its value is an object or array. Use "args" to pass extra values to the command.',
    ]);
    expect(warn).not.toHaveBeenCalled();
    expect(plan(options)?.warnings).toEqual([]);
    expect(warn).toHaveBeenCalledTimes(1);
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

describe('planNativeFork', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const ptyArgs: unknown[][] = [];
  beforeEach(() => (ptyArgs.length = 0));
  const contextFor = (
    executor: string,
    overrides: Partial<TaskLaunchContext> = {},
    onPseudoTerminal = false
  ): TaskLaunchContext => {
    const data = { root: 'libs/proj', targets: { go: { executor } } };
    return {
      projects: { proj: data },
      projectGraph: {
        nodes: { proj: { name: 'proj', type: 'lib', data } },
        dependencies: {},
      },
      tuiEnabled: false,
      initiatingProject: null,
      forkedProcessTaskRunner: {
        cliPath: '/nx/bin/run-executor.js',
        verbose: false,
        forksOnPseudoTerminal: (...args: unknown[]) => {
          ptyArgs.push(args);
          return onPseudoTerminal;
        },
      },
      ...overrides,
    } as unknown as TaskLaunchContext;
  };
  const task = {
    id: 'proj:go',
    target: { project: 'proj', target: 'go' },
    overrides: { watch: false },
  } as unknown as Task;
  const plan = (context: TaskLaunchContext, streamOutput = false) =>
    planNativeFork(context, task, streamOutput, { A: '1' }, () => '{"g":1}');

  it('plans the fork and message an executor run over pipes gets', () => {
    const forked = plan(contextFor('@scratch/x:build'));

    expect(forked).toMatchObject({
      kind: 'fork',
      env: { A: '1', NX_FORKED_TASK_EXECUTOR: 'true' },
      streamOutput: false,
      pty: false,
      commandLabel: undefined,
    });
    expect(forked!.argv.at(-1)).toBe('/nx/bin/run-executor.js');
    expect(JSON.parse(forked!.message)).toEqual({
      targetDescription: task.target,
      overrides: { watch: false },
      isVerbose: false,
      taskGraph: { g: 1 },
    });
  });

  it('plans a fork on a pseudo terminal, which prints the command itself', () => {
    const logCommand = vi
      .spyOn(output, 'logCommand')
      .mockImplementation(() => {});
    const parsed = { ...task, overrides: { __overrides_unparsed__: [] } };

    expect(
      planNativeFork(
        contextFor('@scratch/x:build', {}, true),
        parsed,
        true,
        {},
        () => '{}'
      )
    ).toMatchObject({
      kind: 'fork',
      pty: true,
      commandLabel: 'nx run proj:go',
      streamOutput: true,
    });
    expect(logCommand).not.toHaveBeenCalled();
  });

  it('asks the pty rule as forkProcess does: streaming, then whether the pty is off', () => {
    vi.spyOn(output, 'logCommand').mockImplementation(() => {});
    const parsed = { ...task, overrides: { __overrides_unparsed__: [] } };
    plan(contextFor('@scratch/x:build'));
    planNativeFork(
      contextFor('@scratch/x:build', { initiatingProject: 'proj' }),
      parsed,
      true,
      {},
      () => '{}'
    );

    // A run-many turns the pty off; a run-one leaves it on
    expect(ptyArgs).toEqual([
      [false, true],
      [true, false],
    ]);
  });

  it('plans a continuous task, which never gets the pty outside the TUI', () => {
    expect(
      planNativeFork(
        contextFor('@scratch/x:build', { initiatingProject: 'proj' }),
        { ...task, continuous: true },
        false,
        {},
        () => '{}'
      )
    ).toMatchObject({ kind: 'fork' });
    // `pseudoTerminalDisabled`: a continuous task in a run-one, TUI off
    expect(ptyArgs).toEqual([[false, true]]);
  });

  it('leaves Windows and a TUI it does not hold to JS', () => {
    const context = contextFor('@scratch/x:build');
    expect(
      plan(
        contextFor('@scratch/x:build', { tuiEnabled: true, nativeTui: false })
      )
    ).toBeUndefined();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    expect(plan(context)).toBeUndefined();
    expect(ptyArgs).toEqual([]);
  });

  it('leaves run-commands and noop alone, unless run-commands is forked', () => {
    expect(plan(contextFor('nx:noop'))).toBeUndefined();
    expect(plan(contextFor('nx:run-commands'))).toBeUndefined();
    vi.stubEnv('NX_RUN_COMMANDS_DIRECTLY', 'false');
    expect(plan(contextFor('nx:run-commands'))).toMatchObject({
      kind: 'fork',
    });
  });

  it('plans a prefixed fork, prefixed by its project', () => {
    vi.spyOn(output, 'logCommand').mockImplementation(() => {});
    vi.stubEnv('NX_PREFIX_OUTPUT', 'true');
    const parsed = { ...task, overrides: { __overrides_unparsed__: [] } };
    const prefixed = (context: TaskLaunchContext, streamOutput: boolean) =>
      planNativeFork(context, parsed, streamOutput, {}, () => '{}');
    expect(prefixed(contextFor('@scratch/x:build'), true)?.prefix).toBe('proj');
    // Only streamed output, outside the TUI, is prefixed
    expect(
      prefixed(contextFor('@scratch/x:build'), false)?.prefix
    ).toBeUndefined();
    expect(
      prefixed(
        contextFor('@scratch/x:build', { tuiEnabled: true, nativeTui: true }),
        true
      )?.prefix
    ).toBeUndefined();
  });

  it('leaves the legacy runner to JS', () => {
    vi.stubEnv('NX_NATIVE_COMMAND_RUNNER', 'false');
    expect(plan(contextFor('@scratch/x:build'))).toBeUndefined();
  });
});
