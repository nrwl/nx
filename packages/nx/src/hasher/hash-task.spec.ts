import { hashTasksThatDoNotDependOnOutputsOfOtherTasks } from './hash-task';
import type { Hash, TaskHasher } from './task-hasher';
import { ProjectGraphBuilder } from '../project-graph/project-graph-builder';
import { createTaskGraph } from '../tasks-runner/create-task-graph';

vi.mock('../tasks-runner/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tasks-runner/utils')>()),
  getCustomHasher: (task: { target: { target: string } }) =>
    task.target.target === 'custom' ? () => null : null,
}));
// The real implementation reads the workspace's .env files.
vi.mock('../tasks-runner/task-env', () => ({
  getTaskSpecificEnv: () => ({}),
}));
const deferredByConfiguration = vi.hoisted(() => ({ ids: [] as string[] }));
vi.mock('../native', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../native')>()),
  getUltracacheDeferredTaskIds: () => deferredByConfiguration.ids,
}));

describe('hashTasksThatDoNotDependOnOutputsOfOtherTasks', () => {
  const nxJson = {
    namedInputs: {
      default: ['{projectRoot}/**/*'],
      production: ['default', { dependentTasksOutputFiles: '**/*.d.ts' }],
    },
  } as any;
  const hashOf = (id: string): Hash => ({
    value: `hash-${id}`,
    details: {} as any,
  });

  function graph() {
    const builder = new ProjectGraphBuilder();
    builder.addNode({
      name: 'app',
      type: 'app',
      data: {
        root: 'apps/app',
        targets: {
          build: {
            executor: 'nx:run-commands',
            outputs: ['{workspaceRoot}/dist/apps/app'],
          },
          e2e: {
            executor: 'nx:run-commands',
            dependsOn: ['build'],
            inputs: [
              '{projectRoot}/**/*',
              { dependentTasksOutputFiles: '**/*.d.ts' },
            ],
          },
          // Reads outputs only through its dependency's `production`, which
          // this side never expands.
          test: {
            executor: 'nx:run-commands',
            dependsOn: ['build'],
            inputs: ['^production'],
          },
          custom: { executor: 'nx:run-commands' },
        },
      },
    });
    const projectGraph = builder.getUpdatedProjectGraph();
    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['app'],
      ['build', 'e2e', 'test', 'custom'],
      undefined,
      {}
    );
    return { projectGraph, taskGraph };
  }

  it('offers every task without a custom hasher and assigns what the hasher returns', async () => {
    const { projectGraph, taskGraph } = graph();
    const hashTasksUpfront = vi.fn(async (tasks: { id: string }[]) => ({
      'app:build': hashOf('app:build'),
    }));
    const deferred = await hashTasksThatDoNotDependOnOutputsOfOtherTasks(
      { hashTasksUpfront } as unknown as TaskHasher,
      projectGraph,
      taskGraph,
      nxJson,
      null
    );

    // app:e2e reads outputs through its own inputs and app:test through
    // ^production. The hasher sees both, so it plans each once and keeps the
    // plan for when the task hashes, after its dependencies have run.
    expect(hashTasksUpfront.mock.calls[0][0].map((t) => t.id).sort()).toEqual([
      'app:build',
      'app:e2e',
      'app:test',
    ]);
    expect(taskGraph.tasks['app:build'].hash).toBe('hash-app:build');
    expect(taskGraph.tasks['app:e2e'].hash).toBeUndefined();
    expect(taskGraph.tasks['app:test'].hash).toBeUndefined();
    expect(taskGraph.tasks['app:custom'].hash).toBeUndefined();
    expect([...deferred].sort()).toEqual(['app:custom', 'app:e2e', 'app:test']);
  });

  it('holds back a task whose Ultracache configuration reads producer outputs, even when its inputs never said so', async () => {
    const { projectGraph, taskGraph } = graph();
    deferredByConfiguration.ids = ['app:test'];
    const hashTasksUpfront = vi.fn(async () => ({}));
    await hashTasksThatDoNotDependOnOutputsOfOtherTasks(
      { hashTasksUpfront } as unknown as TaskHasher,
      projectGraph,
      taskGraph,
      nxJson,
      null,
      {} as any
    );
    deferredByConfiguration.ids = [];
    expect(hashTasksUpfront.mock.calls[0][0].map((t) => t.id).sort()).toEqual([
      'app:build',
      'app:e2e',
    ]);
  });

  it('hashes and defers only the tasks it is given, read from the whole task graph', async () => {
    const { projectGraph, taskGraph } = graph();
    const hashTasksUpfront = vi.fn(async (tasks: { id: string }[]) => ({
      'app:build': hashOf('app:build'),
    }));
    const deferred = await hashTasksThatDoNotDependOnOutputsOfOtherTasks(
      { hashTasksUpfront } as unknown as TaskHasher,
      projectGraph,
      taskGraph,
      nxJson,
      null,
      undefined,
      [taskGraph.tasks['app:build'], taskGraph.tasks['app:e2e']]
    );

    expect(hashTasksUpfront.mock.calls[0][0].map((t) => t.id)).toEqual([
      'app:build',
      'app:e2e',
    ]);
    expect(hashTasksUpfront.mock.calls[0][1]).toBe(taskGraph);
    expect(taskGraph.tasks['app:build'].hash).toBe('hash-app:build');
    // app:test and app:custom are not this caller's to hash or defer
    expect([...deferred]).toEqual(['app:e2e']);
  });
});
