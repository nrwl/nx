import type { ProjectGraph } from '../config/project-graph';
import type { TaskGraph } from '../config/task-graph';
import { BatchMessageType } from './batch/batch-messages';
import { envOverlay, NativeTaskOrchestrator } from './native-task-orchestrator';
import { pruneTaskGraph } from './prune-task-graph';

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
