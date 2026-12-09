import { readFileSync } from 'fs';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { join } from 'path';
import { TaskStatus as NativeTaskStatus } from '../native';
import { SchemaError } from '../utils/params';
import type { ProjectGraph } from '../config/project-graph';
import type { Task } from '../config/task-graph';
import {
  forkedNodeArgv,
  NativeTaskOrchestrator,
  runCommandsOptionsJson,
} from './native-task-orchestrator';
import { performance } from 'perf_hooks';
import { customDimensions } from '../analytics';
import { NativeRunningTask } from './running-tasks/native-running-task';
import { SharedRunningTask } from './running-tasks/shared-running-task';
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
        runningTasks: vi.fn((_ids: string[]) => ['app:serve']),
      };
      const orchestrator = orchestratorWith({
        native,
        nativeRunningTasks: new Map(),
        taskGraph: { tasks: { 'app:serve': { id: 'app:serve' } } },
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

      orchestrator.nativeRunningTasks.get('app:serve').exited(0, 'serving');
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
      native.runningTasks.mockImplementation(() => rows);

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

  describe("the Rust life cycles' end", () => {
    afterEach(() => vi.restoreAllMocks());

    it("writes what the Rust life cycles' end left, then throws what one threw", () => {
      const written: string[] = [];
      vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
        written.push(String(chunk));
        return true;
      });
      const orchestrator = orchestratorWith({ tuiEnabled: false });

      expect(() =>
        orchestrator.finishCommandEnd({
          writes: [{ text: 'Task Execution Timings:\n{}\n', stderr: false }],
          error: 'profiling threw',
        })
      ).toThrow('profiling threw');
      expect(written).toEqual(['Task Execution Timings:\n{}\n']);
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
      forkJson: {},
    });

    expect(JSON.parse(orchestrator.projectGraphJson())).toEqual(projectGraph);
  });

  it('readies a task to batch only where the schedule may batch it', () => {
    const mayBatch = (batch: boolean | undefined, preferBatch: boolean) =>
      orchestratorWith({ options: { batch } }).mayBatch(preferBatch);

    expect(mayBatch(undefined, false)).toBe(false);
    expect(mayBatch(undefined, true)).toBe(true);
    expect(mayBatch(true, false)).toBe(true);
    expect(mayBatch(false, true)).toBe(false);
    vi.stubEnv('NX_BATCH_MODE', 'true');
    try {
      expect(mayBatch(undefined, false)).toBe(true);
      vi.stubEnv('NX_BATCH_MODE', 'false');
      expect(mayBatch(true, true)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
    }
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
