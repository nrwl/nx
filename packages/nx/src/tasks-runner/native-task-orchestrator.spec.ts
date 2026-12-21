import { setImmediate as nextTurn } from 'node:timers/promises';
import {
  killProcessesLeftRunning,
  TaskStatus as NativeTaskStatus,
} from '../native';
import { SchemaError } from '../utils/params';
import {
  forkedNodeArgv,
  NativeTaskOrchestrator,
  nxJsonForRust,
  outputNames,
} from './native-task-orchestrator';
import { output } from '../utils/output';
import { performance } from 'perf_hooks';
import { customDimensions } from '../analytics';
import { NativeRunningTask } from './running-tasks/native-running-task';
import { SharedRunningTask } from './running-tasks/shared-running-task';
import * as nativeTerminal from './native-terminal';
import * as utils from './utils';

// Built without its constructor, which starts the Rust orchestrator
const orchestratorWith = (fields: Record<string, unknown>) =>
  Object.assign(Object.create(NativeTaskOrchestrator.prototype), fields);

describe('NativeTaskOrchestrator', () => {
  it('hands Rust the message of a schema error a call throws', async () => {
    const message = "Property 'port' does not match the schema.";
    const orchestrator = orchestratorWith({
      handlers: {
        someCall: async () => {
          throw new SchemaError(message);
        },
      },
    });

    const error = await orchestrator
      .host({ kind: 'someCall', payload: {} })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(Error);
    expect(String(error)).toBe(message);
  });

  it("sends the overrides and each executor's schema once", () => {
    const schema = { properties: {} };
    const orchestrator = orchestratorWith({
      projectGraph: { nodes: {} },
      executorSchemas: [],
      schemaIndexes: new Map(),
    });
    vi.spyOn(utils, 'getExecutorForTask').mockReturnValue({ schema } as any);
    const read = (overrides: Record<string, unknown>) =>
      orchestrator.readTaskStatic(
        { id: 'a:b', target: { project: 'a', target: 'b' }, overrides },
        false
      );

    expect(read({ b: 1, a: 2 })).toMatchObject({
      overrides: '{"b":1,"a":2}',
      schema: 0,
    });
    expect(orchestrator.executorSchemas).toEqual(['{"properties":{}}']);
  });

  it("throws the daemon client's error for a daemon failure Rust rejects with", async () => {
    const daemonError = {
      name: 'DaemonProjectGraphError',
      message: 'no graph',
    };
    const orchestrator = orchestratorWith({
      native: {
        runTaskDirectly: async () => {
          throw Object.assign(new Error('no graph'), {
            code: 'DAEMON_ERROR',
            daemonError,
          });
        },
      },
    });

    const error = await orchestrator
      .runTaskDirectly(true, { id: 'a:build' }, 0)
      .catch((e: unknown) => e);

    expect(error).toBe(daemonError);
  });

  describe('startContinuousTask', () => {
    const task = { id: 'app:serve' } as never;
    const withNative = () => {
      let onEvent: (event: object) => void = () => {};
      const native = {
        startContinuousTask: vi.fn(
          async (_id: string, _group: number, cb: typeof onEvent) => {
            onEvent = cb;
            return { started: true, shared: false, terminalOutput: '' };
          }
        ),
        killContinuousTask: vi.fn(async () => {}),
        watchContinuousOutput: vi.fn(),
        continuousTaskExitHandled: vi.fn(async () => {}),
        runningTasks: vi.fn((_ids: string[]) => ['app:serve']),
      };
      const orchestrator = orchestratorWith({
        native,
        taskGraph: { tasks: { 'app:serve': { id: 'app:serve' } } },
      });
      const emit = (event: object) => onEvent(event);
      return { native, orchestrator, emit };
    };

    it('returns a handle to the server Rust runs', async () => {
      const { native, orchestrator } = withNative();

      const handle = await orchestrator.startContinuousTask(task, 0);
      await handle.kill('SIGINT');
      await orchestrator.waitForContinuousTaskExit('app:serve');

      expect(handle).toBeInstanceOf(NativeRunningTask);
      expect(native.startContinuousTask).toHaveBeenCalledWith(
        'app:serve',
        0,
        expect.any(Function)
      );
      expect(native.killContinuousTask).toHaveBeenCalledWith(
        'app:serve',
        'SIGINT'
      );
      expect(native.continuousTaskExitHandled).toHaveBeenCalledWith(
        'app:serve'
      );
    });

    it('hands the handle output until no command its exit left runs', async () => {
      const { native, orchestrator, emit } = withNative();
      let commandsGone: () => void;
      native.continuousTaskExitHandled.mockReturnValue(
        new Promise<void>((resolve) => (commandsGone = resolve))
      );
      const handle = await orchestrator.startContinuousTask(task, 0);
      const output: unknown[] = [];
      const exits: number[] = [];
      handle.onOutput((chunk: unknown) => output.push(chunk));
      handle.onExit((code: number) => exits.push(code));

      emit({ exit: { code: 0, terminalOutput: 'serving' } });
      emit({ output: 'later', isCommandHeader: false });
      commandsGone!();
      await nextTurn();

      expect(exits).toEqual([0]);
      expect(output).toEqual(['later']);
    });

    it('keeps output that comes before the start resolves for the handle', async () => {
      const { native, orchestrator } = withNative();
      native.startContinuousTask.mockImplementation(async (_id, _group, cb) => {
        cb({ output: '> serve', isCommandHeader: true });
        return { started: true, shared: false, terminalOutput: '' };
      });

      const handle = await orchestrator.startContinuousTask(task, 0);
      const output: unknown[][] = [];
      handle.onOutput((...chunk: unknown[]) => output.push(chunk));

      expect(output).toEqual([['> serve', true]]);
    });

    it('has nothing to wait for once disposed', async () => {
      const { native, orchestrator } = withNative();
      orchestrator.disposed = true;
      native.continuousTaskExitHandled.mockRejectedValue(
        new Error('The task orchestrator was disposed')
      );

      await expect(
        orchestrator.waitForContinuousTaskExit('app:serve')
      ).resolves.toBeUndefined();
    });

    it('returns a shared handle to a server another process runs', async () => {
      const { native, orchestrator } = withNative();
      native.startContinuousTask.mockResolvedValue({
        started: true,
        shared: true,
        terminalOutput: '',
      });
      // Disposed: its polling still hears the row go
      native.continuousTaskExitHandled.mockRejectedValue(
        new Error('The task orchestrator was disposed')
      );
      const rows = ['app:serve'];
      native.runningTasks.mockImplementation(() => rows);

      const handle = await orchestrator.startContinuousTask(task, 0);
      const exits: number[] = [];
      handle.onExit((code: number) => exits.push(code));
      rows.pop();
      await vi.waitFor(() => expect(exits).toEqual([0]));
      handle.kill();

      expect(handle).toBeInstanceOf(SharedRunningTask);
      expect(exits).toEqual([0]);
    });

    it('detaches a shared handle from the server Rust watches', async () => {
      const { native, orchestrator } = withNative();
      native.startContinuousTask.mockResolvedValue({
        started: true,
        shared: true,
        terminalOutput: '',
      });
      native.continuousTaskExitHandled.mockReturnValue(new Promise(() => {}));

      const handle = await orchestrator.startContinuousTask(task, 0);
      handle.kill();

      expect(native.killContinuousTask).toHaveBeenCalledWith('app:serve');
    });

    it('returns a finished handle to a server that did not start', async () => {
      const { native, orchestrator } = withNative();
      native.startContinuousTask.mockResolvedValue({
        started: false,
        shared: false,
        terminalOutput: 'no start',
      });

      const handle = await orchestrator.startContinuousTask(task, 0);

      expect(await handle.getResults()).toEqual({
        code: 1,
        terminalOutput: 'no start',
      });
    });
  });

  it("should remove its signal handlers before the life cycles' end, as JS's dispose does", async () => {
    const handler = () => {};
    process.on('SIGINT', handler);
    let listening: boolean | undefined;
    const orchestrator = orchestratorWith({
      signalHandlers: [['SIGINT', handler]],
      exitSummaryRead: true,
      options: {
        lifeCycle: {
          endCommand: async () => {
            listening = process.listeners('SIGINT').includes(handler);
          },
        },
      },
    });

    await orchestrator.endCommand({ batchLogs: [] });
    process.off('SIGINT', handler);

    expect(listening).toBe(false);
  });

  it('should leave the children Rust did not fork to the exit listener on dispose', async () => {
    const calls: string[] = [];
    const orchestrator = orchestratorWith({
      signalHandlers: [],
      killSpawnedOnExit: () => {},
      native: {
        killSpawnedProcesses: () => calls.push('kill'),
        dispose: () => calls.push('dispose'),
      },
    });

    await orchestrator.dispose();

    expect(calls).toEqual(['dispose']);
    expect(process.listeners('exit')).toContain(killProcessesLeftRunning);
  });

  describe('the terminal', () => {
    afterEach(() => vi.restoreAllMocks());

    const shared = async (hasTui: boolean) => {
      const share = vi
        .spyOn(nativeTerminal, 'shareTerminal')
        .mockResolvedValue(undefined);
      await orchestratorWith({ tuiEnabled: true, hasTui }).ownTerminal();
      return share.mock.calls.length;
    };

    it('is shared with Rust when NX_TUI is set but no TUI runs', async () => {
      expect(await shared(false)).toBe(1);
    });

    it('is left to a TUI that runs', async () => {
      expect(await shared(true)).toBe(0);
    });
  });

  describe("the Rust life cycles' end", () => {
    afterEach(() => vi.restoreAllMocks());

    it("writes what the Rust life cycles' end left, each to its stream", () => {
      const written: string[] = [];
      const write = (chunk: unknown) => {
        written.push(String(chunk));
        return true;
      };
      vi.spyOn(process.stdout, 'write').mockImplementation(write);
      vi.spyOn(process.stderr, 'write').mockImplementation((chunk) =>
        write(`stderr: ${chunk}`)
      );
      const orchestrator = orchestratorWith({ tuiEnabled: false });

      orchestrator.finishCommandEnd({
        writes: [
          { text: 'Task Execution Timings:\n{}\n', stderr: false },
          { text: 'Could not write the performance profile\n', stderr: true },
        ],
      });
      expect(written).toEqual([
        'Task Execution Timings:\n{}\n',
        'stderr: Could not write the performance profile\n',
      ]);
    });

    it('hands telemetry each count, and ends the measure at its turn', () => {
      const mark = vi.spyOn(performance, 'mark');
      const measure = vi
        .spyOn(performance, 'measure')
        .mockReturnValue(undefined as any);
      vi.spyOn(performance, 'now').mockReturnValue(1000);
      const orchestrator = orchestratorWith({ tuiEnabled: false });

      orchestrator.finishCommandEnd({
        writes: [],
        telemetry: {
          taskCount: 1,
          cachedTaskCount: 2,
          projectCount: 3,
          sinceTurn: 40,
        },
      });

      expect(mark).toHaveBeenCalledWith('task-execution-lifecycle:end', {
        startTime: 960,
      });
      expect(measure).toHaveBeenCalledWith('task-execution', {
        start: 'task-execution-lifecycle:start',
        end: 'task-execution-lifecycle:end',
        detail: {
          track: true,
          [customDimensions!.taskCount]: 1,
          [customDimensions!.cachedTaskCount]: 2,
          [customDimensions!.projectCount]: 3,
        },
      });
    });
  });

  it('hands batch workers the project graph', async () => {
    const projectGraph = { nodes: {}, dependencies: { a: [] } };
    const orchestrator = orchestratorWith({
      projectGraph,
      options: {},
      forkJsons: new Map(),
    });

    expect(JSON.parse(orchestrator.forkJson('projectGraph'))).toEqual(
      projectGraph
    );
  });
});

describe("batches' tasks", () => {
  const graph = (cache: boolean) => ({
    tasks: { 'a:t': { id: 'a:t', cache, hash: 'h' } },
    dependencies: { 'a:t': [] },
    continuousDependencies: { 'a:t': [] },
    roots: ['a:t'],
  });

  it("come from the caller's task graph on an agent", () => {
    const orchestrator = orchestratorWith({
      taskGraph: graph(false),
      fullTaskGraph: graph(true),
      forkJsons: new Map(),
    });

    expect(JSON.parse(orchestrator.forkJson('taskGraph')).tasks).toEqual({
      'a:t': { id: 'a:t', cache: false },
    });
  });

  it('share the full task graph JSON where it is the run', () => {
    const taskGraph = graph(false);
    const orchestrator = orchestratorWith({
      taskGraph,
      fullTaskGraph: taskGraph,
      forkJsons: new Map(),
    });

    expect(orchestrator.forkJson('taskGraph')).toBe(
      orchestrator.forkJson('fullTaskGraph')
    );
  });
});

describe('nxJsonForRust', () => {
  it('reads maxCacheSize null as no limit, as master does', () => {
    expect(nxJsonForRust({ maxCacheSize: null } as never).maxCacheSize).toBe(
      '0'
    );
    const nxJson = { maxCacheSize: '1GB' };
    expect(nxJsonForRust(nxJson)).toBe(nxJson);
  });
});

describe('forkedNodeArgv', () => {
  it('forks the script with Node and its exec args', () => {
    expect(forkedNodeArgv('/s.js')).toEqual([
      process.execPath,
      ...process.execArgv,
      '/s.js',
    ]);
  });
});

describe('outputNames', () => {
  const { cliName, formatCommand } = output;
  afterEach(() => {
    output.cliName = cliName;
    output.formatCommand = formatCommand;
  });

  it("sends Rust nothing for Nx's own output", () => {
    expect(outputNames()).toEqual({});
  });

  it("sends a wrapper's name and what its formatCommand adds", () => {
    output.cliName = 'Lerna (powered by Nx)';
    output.formatCommand = (taskId) => `[${taskId}]`;
    expect(outputNames()).toEqual({
      cliName: 'Lerna (powered by Nx)',
      commandFormat: ['[', ']'],
    });
  });
});
