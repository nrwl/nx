import {
  killProcessesLeftRunning,
  TaskStatus as NativeTaskStatus,
} from '../native';
import { SchemaError } from '../utils/params';
import {
  forkedNodeArgv,
  hashesChangedSince,
  NativeTaskOrchestrator,
  nxJsonForRust,
  outputNames,
} from './native-task-orchestrator';
import { output } from '../utils/output';
import { performance } from 'perf_hooks';
import { customDimensions } from '../analytics';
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

  it('tells Rust only the hashes that changed since it hashed up front', () => {
    const upfront = {
      hashes: { 'a:kept': { value: 'h1' }, 'a:reset': { value: 'h2' } },
    } as never;
    const task = (id: string, hash?: string) => ({ id, hash }) as never;

    expect(
      hashesChangedSince(upfront, [
        task('a:kept', 'h1'),
        task('a:deferred'),
        task('a:reset', 'other'),
        task('a:hashed-in-js', 'h3'),
      ])
    ).toEqual([
      { taskId: 'a:reset', hash: 'other' },
      { taskId: 'a:hashed-in-js', hash: 'h3' },
    ]);
    expect(
      hashesChangedSince(upfront, [task('a:kept'), task('a:reset', 'h2')])
    ).toEqual([{ taskId: 'a:kept', hash: undefined }]);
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
      const handle = { kill: vi.fn(async () => {}) };
      const native = {
        startContinuousTask: vi.fn(async () => handle),
        continuousTaskExitHandled: vi.fn(async () => {}),
      };
      const orchestrator = orchestratorWith({
        native,
        taskGraph: { tasks: { 'app:serve': { id: 'app:serve' } } },
      });
      return { native, orchestrator, handle };
    };

    it('returns the handle Rust starts the server under', async () => {
      const { native, orchestrator, handle } = withNative();

      expect(await orchestrator.startContinuousTask(task, 0)).toBe(handle);
      await orchestrator.waitForContinuousTaskExit('app:serve');

      expect(native.startContinuousTask).toHaveBeenCalledWith('app:serve', 0);
      expect(native.continuousTaskExitHandled).toHaveBeenCalledWith(
        'app:serve'
      );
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
  });

  it("should handle signals only once the life cycles' start is done", async () => {
    const before = process.listenerCount('SIGINT');
    const added: Record<string, number> = {};
    const count = (when: string) =>
      (added[when] = process.listenerCount('SIGINT') - before);
    const orchestrator = orchestratorWith({
      hasTui: true,
      signalHandlers: [],
      killSpawnedOnExit: () => {},
      options: { lifeCycle: { startCommand: async () => count('start') } },
      native: {
        run: async () => {
          await orchestrator.startCommand({ total: 1, discrete: 1 });
          count('tasks');
          return { statuses: [] };
        },
        dispose: () => {},
      },
    });

    await orchestrator.run();
    count('end');

    expect(added).toEqual({ start: 0, tasks: 1, end: 0 });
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
