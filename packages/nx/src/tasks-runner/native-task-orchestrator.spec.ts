import { mkdtempSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import type { ProjectGraph } from '../config/project-graph';
import type { TaskGraph } from '../config/task-graph';
import { BatchMessageType } from './batch/batch-messages';
import { envOverlay, NativeTaskOrchestrator } from './native-task-orchestrator';
import { pruneTaskGraph } from './prune-task-graph';
import { launchTask } from './task-launch';

vi.mock('./task-launch', async (original) => ({
  ...(await original<typeof import('./task-launch')>()),
  launchTask: vi.fn(async () => ({ onExit: () => {} })),
}));

describe('envOverlay', () => {
  it('should hold only what differs from the base', () => {
    expect(
      envOverlay(
        { SHARED: '1', CHANGED: 'base', BASE_ONLY: 'x' },
        { SHARED: '1', CHANGED: 'task', TASK_ONLY: 'y' }
      )
    ).toEqual({
      set: { CHANGED: 'task', TASK_ONLY: 'y' },
      unset: ['BASE_ONLY'],
    });
  });

  it('should treat keys named like Object.prototype members as plain keys', () => {
    const env = JSON.parse('{"__proto__": "p", "constructor": "c"}');
    const overlay = envOverlay({ toString: 'base' }, env);
    expect(Object.keys(overlay.set).sort()).toEqual([
      '__proto__',
      'constructor',
    ]);
    expect(overlay.set['constructor']).toBe('c');
    expect(overlay.unset).toEqual(['toString']);
  });

  it('should be empty for the base itself', () => {
    const base = { A: '1' };
    expect(envOverlay(base, base)).toEqual({ set: {}, unset: [] });
  });
});

// Built without its constructor, which starts the Rust orchestrator
const orchestratorWith = (fields: Record<string, unknown>) =>
  Object.assign(Object.create(NativeTaskOrchestrator.prototype), fields);

describe('NativeTaskOrchestrator', () => {
  it('should kill the children Rust holds before ending its thread on dispose', async () => {
    const calls: string[] = [];
    const orchestrator = orchestratorWith({
      signalHandlers: [],
      killSpawnedOnExit: () => {},
      forkedProcessTaskRunner: {
        cleanup: async () => calls.push('cleanup'),
        removeProcessEventListeners: () => {},
      },
      native: {
        killSpawnedProcesses: () => calls.push('kill'),
        dispose: () => calls.push('dispose'),
      },
    });

    await orchestrator.dispose();

    expect(calls).toEqual(['cleanup', 'kill', 'dispose']);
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

describe('NativeTaskOrchestrator continuous tasks', () => {
  afterEach(() => vi.clearAllMocks());

  const task = {
    id: 'app:serve',
    target: { project: 'app', target: 'serve' },
    overrides: {},
    hash: 'h1',
  };
  const plan = { kind: 'commands', streamOutput: false };
  const orchestratorFor = (
    readyWhen: { kind: string } | null,
    fields: Record<string, unknown> = {}
  ) => {
    const probes: unknown[][] = [];
    const orchestrator = orchestratorWith({
      taskGraph: { tasks: { [task.id]: task } },
      pendingLaunches: new Map([
        [task.id, { env: { A: '1' }, streamOutput: false, readyWhen }],
      ]),
      plannedStreamOutput: new Map(),
      ownedContinuousTasks: new Set(),
      runningTasks: new Map(),
      tasksWithPersistedOutput: new Set(),
      plan: () => plan,
      launchContext: () => ({}),
      trackContinuousExit: () => {},
      startReadinessProbe(taskId: string) {
        probes.push([taskId, this.runningTasks.get(taskId)]);
      },
      ...fields,
    });
    return { orchestrator, probes };
  };
  const start = (orchestrator: any, mayPlan = true) =>
    orchestrator.startContinuous({
      taskId: task.id,
      isLastTask: false,
      mayPlan,
    });

  it('should hand Rust the plan and start the probe with no process', async () => {
    const { orchestrator, probes } = orchestratorFor({ kind: 'port' });

    expect(await start(orchestrator)).toEqual({ plan });

    expect(launchTask).not.toHaveBeenCalled();
    expect(probes).toEqual([[task.id, undefined]]);
    expect(orchestrator.ownedContinuousTasks.has(task.id)).toBe(true);
    expect(orchestrator.plannedStreamOutput.get(task.id)).toBe(false);
  });

  it('should start a server whose check reads its log in JS', async () => {
    const { orchestrator, probes } = orchestratorFor({ kind: 'logMatches' });

    expect(await start(orchestrator)).toEqual({ plan: null });

    expect(launchTask).toHaveBeenCalledTimes(1);
    const running = orchestrator.runningTasks.get(task.id);
    expect(running).toBeDefined();
    expect(probes).toEqual([[task.id, running]]);
  });

  it('should start the server in JS when Rust may not plan it', async () => {
    const { orchestrator, probes } = orchestratorFor(null);

    expect(await start(orchestrator, false)).toEqual({ plan: null });

    expect(launchTask).toHaveBeenCalledTimes(1);
    expect(probes).toEqual([]);
    expect(orchestrator.ownedContinuousTasks.has(task.id)).toBe(true);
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
      const { orchestrator } = orchestratorFor(null, {
        taskGraph: {
          tasks: {
            [task.id]: { ...task, hash: hashed ? task.hash : undefined },
          },
        },
        plannedStreamOutput: new Map([[task.id, streamed]]),
        ownedContinuousTasks: new Set([task.id]),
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
      });

    it('should print output it did not stream, keep it and record it', () => {
      const { orchestrator, printed, recorded, file } = outputFor(false, true);

      keep(orchestrator);

      expect(printed).toEqual([
        [expect.objectContaining({ id: task.id }), 'failure', 'serving\n'],
      ]);
      expect(readFileSync(file, 'utf8')).toBe('serving\n');
      expect(orchestrator.tasksWithPersistedOutput.has(task.id)).toBe(true);
      expect(orchestrator.ownedContinuousTasks.has(task.id)).toBe(false);
      expect(recorded).toEqual([task.id]);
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
