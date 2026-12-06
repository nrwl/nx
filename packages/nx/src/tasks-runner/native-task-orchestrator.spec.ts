import { existsSync, mkdtempSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { join } from 'path';
import type { ProjectGraph } from '../config/project-graph';
import type { TaskGraph } from '../config/task-graph';
import { TaskStatus as NativeTaskStatus } from '../native';
import { output } from '../utils/output';
import { SchemaError } from '../utils/params';
import { BatchMessageType } from './batch/batch-messages';
import {
  forkedNodeArgv,
  NativeTaskOrchestrator,
  rustLifeCyclesOf,
  shareTerminal,
  unshareTerminal,
} from './native-task-orchestrator';
import { CompositeLifeCycle } from './life-cycle';
import { RustLifeCycles } from './life-cycles/rust-life-cycles';
import { NativeRunningTask } from './running-tasks/native-running-task';
import { SharedRunningTask } from './running-tasks/shared-running-task';
import { pruneTaskGraph } from './prune-task-graph';
import { readySignalSocketPath } from './readiness/ready-signal-server';

vi.mock('./readiness/ready-signal-server', async (original) => ({
  ...(await original<typeof import('./readiness/ready-signal-server')>()),
  readySignalSocketPath: vi.fn(() => '/sockets/ready'),
}));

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

  // Rust's `ReadyWhenInputs::parse` reads the same fixture
  it('sends Rust the readyWhen inputs it parses', () => {
    const fixture = JSON.parse(
      readFileSync(
        join(
          __dirname,
          '../native/tasks/orchestrator/fixtures/ready-when-inputs.json'
        ),
        'utf8'
      )
    );
    const orchestrator = orchestratorWith({
      readyWhenSchemas: [],
      projectGraph: {
        nodes: {
          web: {
            name: 'web',
            data: {
              root: 'apps/web',
              targets: {
                serve: {
                  executor: 'nx:run-commands',
                  options: fixture.options,
                  configurations: fixture.configurations,
                  readyWhen: fixture.readyWhen,
                },
              },
            },
          },
        },
      },
    });
    const task = {
      id: 'web:serve:production',
      target: { project: 'web', target: 'serve', configuration: 'production' },
      overrides: fixture.overrides,
      continuous: true,
      projectRoot: process.cwd(),
    };

    const inputs = orchestrator.readyWhenInputs(task, { properties: {} });

    expect(JSON.parse(inputs)).toEqual(fixture);
  });

  describe('startContinuousTask', () => {
    const task = { id: 'app:serve' } as never;
    const withNative = () => {
      const native = {
        startContinuousTask: vi.fn(async () => ({
          started: true,
          shared: false,
          terminalOutput: '',
        })),
        killContinuousTask: vi.fn(async () => {}),
        watchContinuousOutput: vi.fn(),
        continuousTaskExitHandled: vi.fn(async () => {}),
      };
      const orchestrator = orchestratorWith({
        native,
        nativeRunningTasks: new Map(),
        taskGraph: { tasks: { 'app:serve': { id: 'app:serve' } } },
        runningTasksService: { getRunningTasks: () => ['app:serve'] },
      });
      return { native, orchestrator };
    };

    it('returns a handle to the server Rust runs', async () => {
      const { native, orchestrator } = withNative();

      const handle = await orchestrator.startContinuousTask(task, 0);
      await handle.kill('SIGINT');
      await orchestrator.waitForContinuousTaskExit('app:serve');

      expect(handle).toBeInstanceOf(NativeRunningTask);
      expect(native.startContinuousTask).toHaveBeenCalledWith('app:serve', 0);
      expect(native.killContinuousTask).toHaveBeenCalledWith(
        'app:serve',
        'SIGINT'
      );
      expect(native.continuousTaskExitHandled).toHaveBeenCalledWith(
        'app:serve'
      );
    });

    it('hands the handle output until no command its exit left runs', async () => {
      const { native, orchestrator } = withNative();
      let commandsGone: () => void;
      native.continuousTaskExitHandled.mockReturnValue(
        new Promise<void>((resolve) => (commandsGone = resolve))
      );
      const handle = await orchestrator.startContinuousTask(task, 0);
      const output: unknown[] = [];
      const exits: number[] = [];
      handle.onOutput((chunk: unknown) => output.push(chunk));
      handle.onExit((code: number) => exits.push(code));

      orchestrator.continuousTaskOutput({
        taskId: 'app:serve',
        code: 0,
        terminalOutput: 'serving',
        print: false,
      });
      orchestrator.nativeRunningTasks.get('app:serve').output('later', false);
      commandsGone!();
      await nextTurn();

      expect(exits).toEqual([0]);
      expect(output).toEqual(['later']);
      expect(orchestrator.nativeRunningTasks.size).toBe(0);
    });

    it('keeps output that comes before the start resolves for the handle', async () => {
      const { native, orchestrator } = withNative();
      native.startContinuousTask.mockImplementation(async () => {
        orchestrator.nativeRunningTasks
          .get('app:serve')
          .output('> serve', true);
        return { started: true, shared: false, terminalOutput: '' };
      });

      const handle = await orchestrator.startContinuousTask(task, 0);
      const output: unknown[][] = [];
      handle.onOutput((...chunk: unknown[]) => output.push(chunk));

      expect(output).toEqual([['> serve', true]]);
    });

    it('forgets the handle to a server whose start throws', async () => {
      const { native, orchestrator } = withNative();
      const failed = new Error('The task orchestrator has stopped');
      native.startContinuousTask.mockRejectedValue(failed);

      await expect(orchestrator.startContinuousTask(task, 0)).rejects.toBe(
        failed
      );
      expect(orchestrator.nativeRunningTasks.size).toBe(0);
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
      orchestrator.runningTasksService = { getRunningTasks: () => rows };

      const handle = await orchestrator.startContinuousTask(task, 0);
      const exits: number[] = [];
      handle.onExit((code: number) => exits.push(code));
      rows.pop();
      await vi.waitFor(() => expect(exits).toEqual([0]));
      handle.kill();

      expect(handle).toBeInstanceOf(SharedRunningTask);
      expect(orchestrator.nativeRunningTasks.size).toBe(0);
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
      expect(orchestrator.nativeRunningTasks.size).toBe(0);
    });
  });

  it('sends the target whose dotenv files an atomized task reads', () => {
    const projectGraph = {
      nodes: {
        web: {
          data: {
            metadata: { targetGroups: { E2E: ['e2e-ci--a', 'e2e-ci'] } },
            targets: {
              'e2e-ci--a': { metadata: { nonAtomizedTarget: 'e2e-ci' } },
              'e2e-ci': {},
              build: {},
            },
          },
        },
      },
    };
    const orchestrator = orchestratorWith({ projectGraph, projects: {} });
    const envOwnerTarget = (target: string) =>
      orchestrator.readTaskStatic(
        {
          id: `web:${target}`,
          target: { project: 'web', target },
          outputs: [],
          overrides: {},
        },
        false
      ).envOwnerTarget;

    expect(envOwnerTarget('e2e-ci--a')).toEqual(['e2e-ci--a', 'e2e-ci']);
    expect(envOwnerTarget('build')).toBeUndefined();
  });

  it('sends which forks write their own output under the legacy runner', () => {
    const projects = {
      web: {
        root: 'web',
        targets: {
          build: { executor: '@nx/missing:build' },
          lint: { executor: 'nx:run-commands', options: { command: 'x' } },
        },
      },
    };
    const projectGraph = {
      nodes: { web: { name: 'web', type: 'lib', data: projects.web } },
      dependencies: {},
    };
    const orchestrator = orchestratorWith({
      projectGraph,
      projects,
      tuiEnabled: false,
    });
    const directOutput = (target: string) =>
      orchestrator.readTaskStatic(
        {
          id: `web:${target}`,
          target: { project: 'web', target },
          outputs: [],
          overrides: {},
        },
        false
      ).directOutput;

    expect(directOutput('build')).toBe(false);
    vi.stubEnv('NX_NATIVE_COMMAND_RUNNER', 'false');
    try {
      // `pipeOutputCapture` pipes nothing whose executor it cannot read
      expect(directOutput('build')).toBe(true);
      expect(directOutput('lint')).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('sends a fork message for run-commands, as Rust picks what forks', () => {
    const projects = {
      web: {
        root: 'web',
        targets: {
          lint: { executor: 'nx:run-commands', options: { command: 'x' } },
        },
      },
    };
    const projectGraph = {
      nodes: { web: { name: 'web', type: 'lib', data: projects.web } },
      dependencies: {},
    };
    const orchestrator = orchestratorWith({
      projectGraph,
      projects,
      forkedProcessTaskRunner: { verbose: false },
    });
    const forkMessage = () =>
      orchestrator.readTaskStatic(
        {
          id: 'web:lint',
          target: { project: 'web', target: 'lint' },
          outputs: [],
          overrides: {},
        },
        false
      ).forkMessage;
    expect(JSON.parse(forkMessage())).toEqual({
      targetDescription: { project: 'web', target: 'lint' },
      overrides: {},
      isVerbose: false,
    });
  });

  it('warns once when a runner hides the Rust life cycles', () => {
    const warn = vi.spyOn(output, 'warn').mockImplementation(() => {});
    const rust = Object.assign(Object.create(RustLifeCycles.prototype), {
      native: 'native',
    });

    expect(rustLifeCyclesOf(new CompositeLifeCycle([{}, rust]))).toBe('native');
    expect(warn).not.toHaveBeenCalled();

    // As Nx Cloud's NoTerminalOutputLifeCycle holds Nx's composite
    const wrapped = {
      lifeCycles: [new CompositeLifeCycle([rust])],
      startTasks: () => {},
    };
    expect(rustLifeCyclesOf(wrapped)).toBeNull();
    expect(rustLifeCyclesOf(wrapped)).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  describe('renderBatch', () => {
    const task = (id: string) => ({
      id,
      target: { project: id, target: 'build' },
      overrides: { __overrides_unparsed__: [] },
      outputs: [],
    });
    const withBatch = (calls: string[]) =>
      orchestratorWith({
        taskGraph: { tasks: { a: task('a'), b: task('b') } },
        options: {
          lifeCycle: {
            printTaskTerminalOutput: (t: { id: string }, status: string) =>
              calls.push(`print ${t.id} ${status}`),
          },
        },
      });

    afterEach(() => vi.restoreAllMocks());

    it('writes the fold, its redirect lines, then each task, in one call', () => {
      const calls: string[] = [];
      vi.spyOn(output, 'logBatchGroup').mockImplementation(
        (label, body, status) =>
          calls.push(`group ${label} ${body.capturedOutputPath} ${status}`)
      );
      vi.spyOn(output, 'logCommandRedirect').mockImplementation(
        (command, status, note) =>
          calls.push(`redirect ${command} ${status} ${note}`)
      );

      withBatch(calls).renderBatch({
        batchId: 'exec 1',
        fold: {
          label: 'batch exec 1',
          worst: 'failure',
          capturedOutputPath: '/log',
          trailer: null,
          redirects: [{ taskId: 'a', status: 'failure' }],
        },
        prints: [{ taskId: 'b', status: 'success', terminalOutput: 'B' }],
      });

      expect(calls).toEqual([
        'group batch exec 1 /log failure',
        'redirect run a:build failure (output in "batch exec 1" above)',
        'print b success',
      ]);
    });

    it("sets each task's times as it parses the batch's results", () => {
      const orchestrator = withBatch([]);

      const reports = orchestrator.batchResults(
        JSON.stringify({
          type: BatchMessageType.CompleteBatchExecution,
          results: {
            a: {
              success: false,
              terminalOutput: 'A',
              startTime: 1,
              endTime: 2,
            },
            b: { success: true },
          },
        })
      );

      expect(reports.map((r: { taskId: string }) => r.taskId)).toEqual([
        'a',
        'b',
      ]);
      expect(orchestrator.taskGraph.tasks.a).toMatchObject({
        startTime: 1,
        endTime: 2,
      });
      expect(orchestrator.taskGraph.tasks.b.startTime).toBeUndefined();
    });

    it("fills a task's pane before the life cycle prints it, then reports it", () => {
      const calls: string[] = [];
      const orchestrator = orchestratorWith({
        taskGraph: { tasks: { a: task('a') } },
        options: {
          lifeCycle: {
            appendTaskOutput: (id: string, text: string) =>
              calls.push(`append ${id} ${text}`),
            printTaskTerminalOutput: (t: { id: string }, status: string) =>
              calls.push(`print ${t.id} ${status}`),
            setTaskTiming: (id: string, start: number, end: number) =>
              calls.push(`timing ${id} ${start}-${end}`),
            setTaskStatus: (id: string, status: number) =>
              calls.push(`status ${id} ${status}`),
          },
        },
      });

      orchestrator.reportBatchTask({
        taskId: 'a',
        status: 'failure',
        terminalOutput: 'A',
        print: true,
        startTime: 1,
        endTime: 2,
      });

      expect(calls).toEqual([
        'append a A',
        'print a failure',
        'timing a 1-2',
        `status a ${NativeTaskStatus.Failure}`,
      ]);
    });

    it('warns instead of throwing, as renderBatchOutputSafely does', () => {
      const calls: string[] = [];
      vi.spyOn(output, 'logBatchGroup').mockImplementation(() => {
        throw new Error('EPIPE');
      });
      const warn = vi.spyOn(output, 'warn').mockImplementation(() => {});

      withBatch(calls).renderBatch({
        batchId: 'exec 1',
        fold: {
          label: 'batch exec 1',
          worst: 'failure',
          capturedOutputPath: null,
          trailer: 'boom',
          redirects: [],
        },
        prints: [{ taskId: 'b', status: 'success', terminalOutput: 'B' }],
      });

      expect(warn).toHaveBeenCalledWith({
        title: 'Could not render output for batch exec 1',
        bodyLines: ['EPIPE'],
      });
      expect(calls).toEqual([]);
    });
  });

  it('should kill the children Rust holds before ending its thread on dispose', async () => {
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

    expect(calls).toEqual(['kill', 'dispose']);
  });

  it('should send a batch worker the RunTasks message forkProcessForBatch sends', () => {
    const task = (id: string) => ({
      id,
      target: { project: id, target: 'build' },
      overrides: {},
      outputs: [],
      parallelism: true,
    });
    const fullTaskGraph = {
      roots: ['a'],
      tasks: { a: task('a'), b: task('b') },
      dependencies: { a: [], b: ['a'] },
      continuousDependencies: { a: [], b: [] },
    } as unknown as TaskGraph;
    const batchTaskGraph = {
      ...fullTaskGraph,
      roots: ['b'],
      tasks: { b: task('b') },
      dependencies: { b: [] },
      continuousDependencies: { b: [] },
    } as unknown as TaskGraph;
    const projectGraph = {
      nodes: {},
      dependencies: { a: [] },
    } as unknown as ProjectGraph;
    const orchestrator = orchestratorWith({
      projectGraph,
      fullTaskGraph,
      forkJson: {},
    });

    expect(
      JSON.parse(orchestrator.runTasksMessage('@x/y:build', batchTaskGraph))
    ).toEqual(
      JSON.parse(
        JSON.stringify({
          type: BatchMessageType.RunTasks,
          executorName: '@x/y:build',
          projectGraph,
          batchTaskGraph: pruneTaskGraph(batchTaskGraph),
          fullTaskGraph: pruneTaskGraph(fullTaskGraph),
        })
      )
    );
  });
});

describe('shareTerminal', () => {
  it('routes writes from the first owner to the last, however they overlap', async () => {
    const stdout = process.stdout.write;
    const exitListeners = process.listenerCount('exit');
    await shareTerminal();
    const routed = process.stdout.write;
    await shareTerminal();
    unshareTerminal();
    expect(process.stdout.write).toBe(routed);
    expect(output.lineStartDelegate).toBeDefined();
    expect(process.listenerCount('exit')).toBe(exitListeners + 1);
    unshareTerminal();
    expect(process.stdout.write).toBe(stdout);
    expect(output.lineStartDelegate).toBeUndefined();
    expect(process.listenerCount('exit')).toBe(exitListeners);
  });
});

describe('forkedNodeArgv', () => {
  const platform = process.platform;
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
  });

  it('forks the script with Node and its exec args', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    expect(forkedNodeArgv('/s.js')).toEqual([
      process.execPath,
      ...process.execArgv,
      '/s.js',
    ]);
  });

  it('forks it through the relay on Windows', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect(forkedNodeArgv('/s.js')).toEqual([
      process.execPath,
      join(__dirname, 'native-fork-relay.js'),
      ...process.execArgv,
      '/s.js',
    ]);
  });
});

describe('NativeTaskOrchestrator ready signal socket', () => {
  const platform = process.platform;
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
    vi.clearAllMocks();
  });

  const orchestratorFor = (readyWhen: unknown) =>
    orchestratorWith({
      taskGraph: {
        tasks: {
          'app:serve': {
            id: 'app:serve',
            target: { project: 'app', target: 'serve' },
            continuous: true,
          },
        },
      },
      projectGraph: {
        nodes: { app: { data: { targets: { serve: { readyWhen } } } } },
      },
    });

  it('hands Rust a socket when a server may signal', () => {
    expect(orchestratorFor({ signal: true }).readySignalSocket()).toEqual({
      readySignalSocket: '/sockets/ready',
    });
  });

  it('hands Rust no socket when no server may report a url', () => {
    expect(orchestratorFor(null).readySignalSocket()).toEqual({});
    expect(readySignalSocketPath).not.toHaveBeenCalled();
  });

  it('hands Rust a socket on Windows too', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect(orchestratorFor({ signal: true }).readySignalSocket()).toEqual({
      readySignalSocket: '/sockets/ready',
    });
  });

  it('hands Rust the reason it has no socket', () => {
    vi.mocked(readySignalSocketPath).mockImplementationOnce(() => {
      throw new Error('The socket path is too long');
    });
    expect(orchestratorFor({ signal: true }).readySignalSocket()).toEqual({
      readySignalSocketError: 'The socket path is too long',
    });
  });
});

describe('NativeTaskOrchestrator continuous tasks', () => {
  afterEach(() => vi.clearAllMocks());

  const task = {
    id: 'app:serve',
    target: { project: 'app', target: 'serve' },
    overrides: {},
    hash: 'h1',
  };
  const orchestratorFor = (fields: Record<string, unknown>) =>
    orchestratorWith({
      taskGraph: { tasks: { [task.id]: task } },
      nativeRunningTasks: new Map(),
      tasksWithPersistedOutput: new Set(),
      ...fields,
    });

  describe('continuousTaskOutput', () => {
    const outputFor = (
      streamed: boolean,
      hashed: boolean
    ): {
      orchestrator: any;
      printed: unknown[][];
      recorded: string[];
      file: string;
    } => {
      const file = join(mkdtempSync(join(tmpdir(), 'nx-output-')), 'out');
      const printed: unknown[][] = [];
      const recorded: string[] = [];
      const orchestrator = orchestratorFor({
        taskGraph: {
          tasks: {
            [task.id]: { ...task, hash: hashed ? task.hash : undefined },
          },
        },
        streamsOutput: () => streamed,
        cache: { temporaryOutputPath: () => file },
        options: {
          lifeCycle: {
            printTaskTerminalOutput: (...args: unknown[]) => printed.push(args),
          },
        },
        recordContinuousTerminalOutput: ({ id }: { id: string }) =>
          recorded.push(id),
      });
      return { orchestrator, printed, recorded, file };
    };
    const keep = (orchestrator: any) =>
      orchestrator.continuousTaskOutput({
        taskId: task.id,
        code: 143,
        terminalOutput: 'serving\n',
        print: true,
      });

    it('should print output it did not stream, keep it and record it', () => {
      const { orchestrator, printed, recorded, file } = outputFor(false, true);

      keep(orchestrator);

      expect(printed).toEqual([
        [expect.objectContaining({ id: task.id }), 'failure', 'serving\n'],
      ]);
      expect(readFileSync(file, 'utf8')).toBe('serving\n');
      expect(orchestrator.tasksWithPersistedOutput.has(task.id)).toBe(true);
      expect(recorded).toEqual([task.id]);
    });

    it("should keep a noop's output without printing it", () => {
      const { orchestrator, printed, recorded, file } = outputFor(false, true);

      orchestrator.continuousTaskOutput({
        taskId: task.id,
        code: 0,
        terminalOutput: '',
        print: false,
      });

      expect(printed).toEqual([]);
      expect(readFileSync(file, 'utf8')).toBe('');
      expect(recorded).toEqual([task.id]);
    });

    it('should leave the file of a fork that writes its own output', () => {
      const { orchestrator, file } = outputFor(false, true);

      orchestrator.continuousTaskOutput({
        taskId: task.id,
        code: 3,
        terminalOutput: '',
        print: false,
        writtenByChild: true,
      });

      expect(existsSync(file)).toBe(false);
    });

    describe('with why the server failed its check', () => {
      const keptWith = (fields: Record<string, unknown>) => {
        const file = join(mkdtempSync(join(tmpdir(), 'nx-output-')), 'out');
        const recordTerminalOutputs = vi.fn();
        const orchestrator = orchestratorFor({
          streamsOutput: () => true,
          cache: { temporaryOutputPath: () => file, recordTerminalOutputs },
          options: { lifeCycle: {} },
          ...fields,
        });
        return { orchestrator, file, recordTerminalOutputs };
      };

      it('should keep it after the output of a server Rust ran', () => {
        const { orchestrator, file, recordTerminalOutputs } = keptWith({});

        orchestrator.continuousTaskOutput({
          taskId: task.id,
          code: 1,
          terminalOutput: 'serving\n',
          readinessFailure: 'Not ready.',
        });

        expect(readFileSync(file, 'utf8')).toBe('serving\n\nNot ready.\n');
        expect(recordTerminalOutputs).toHaveBeenCalledWith([
          { hash: task.hash, size: 20 },
        ]);
      });
    });

    it('should settle its handle even when keeping its output fails', async () => {
      const handle = new NativeRunningTask(vi.fn(), vi.fn());
      handle.returned();
      const orchestrator = orchestratorFor({
        nativeRunningTasks: new Map([[task.id, handle]]),
        streamsOutput: () => true,
        cache: {
          temporaryOutputPath: () =>
            join(mkdtempSync(join(tmpdir(), 'nx-none-')), 'missing', 'out'),
        },
        options: { lifeCycle: {} },
      });

      expect(() => keep(orchestrator)).toThrow();
      expect(await handle.getResults()).toEqual({
        code: 143,
        terminalOutput: 'serving\n',
      });
    });

    it('should not print streamed output again, nor keep it for a task with no hash', () => {
      const { orchestrator, printed, file } = outputFor(true, false);

      keep(orchestrator);

      expect(printed).toEqual([]);
      expect(() => readFileSync(file)).toThrow();
      expect(orchestrator.tasksWithPersistedOutput.size).toBe(0);
    });
  });
});
