import { rmSync } from 'node:fs';
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import type { ProjectGraph } from '../config/project-graph';
import type { Task, TaskGraph } from '../config/task-graph';
import type { TargetConfiguration } from '../config/workspace-json-project-json';
import { runCommands } from '../executors/run-commands/run-commands.impl';
import { RunningTasksService } from '../native-bindings';
import { getLocalDbConnection } from '../utils/db-connection';
import type { LifeCycle } from './life-cycle';
import { SharedRunningTask } from './running-tasks/shared-running-task';
import { getExecutorForTask } from './utils';

const { root } = vi.hoisted(() => {
  const { mkdtempSync, realpathSync, writeFileSync } = require('node:fs');
  const { tmpdir } = require('node:os');
  const { join } = require('node:path');
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'nx-agent-tasks-')));
  writeFileSync(
    join(root, 'nx.json'),
    JSON.stringify({ neverConnectToCloud: true })
  );
  return { root };
});

vi.mock('../utils/workspace-root', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/workspace-root')>()),
  workspaceRoot: root,
}));
const hashTask = vi.hoisted(() =>
  vi.fn(async (task: Task) => ({
    value: `${task.id}-hash`,
    details: { command: '', nodes: {}, implicitDeps: {}, runtime: {} },
  }))
);
const hashTasks = vi.hoisted(() => vi.fn());
vi.mock('../hasher/create-task-hasher', () => ({
  createTaskHasher: () => ({ hashTask, hashTasks }),
}));
vi.mock('../utils/dotenv', () => ({ loadRootEnvFiles: vi.fn() }));
vi.mock('./run-command', () => ({
  constructLifeCycles: () => [],
  getRunner: () => ({ runnerOptions: {} }),
  setEnvVarsBasedOnArgs: vi.fn(),
}));
vi.mock('./utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./utils')>()),
  // Source ships no built run-executor.js; nothing here forks a process
  getCliPath: vi.fn(() => 'run-executor.js'),
  getCustomHasher: vi.fn(() => null),
  getExecutorForTask: vi.fn(() => ({ schema: { properties: {} } })),
}));
vi.mock('../executors/run-commands/run-commands.impl', () => ({
  runCommands: vi.fn(async (options: { command: string }) => {
    const outputListeners: ((output: string) => void)[] = [];
    const exitListeners: ((code: number, output: string) => void)[] = [];
    let exit: (code: number) => void;
    const results = new Promise<{ code: number; terminalOutput: string }>(
      (resolve) => {
        exit = (code) => {
          resolve({ code, terminalOutput: options.command });
          exitListeners.forEach((cb) => cb(code, options.command));
        };
      }
    );
    setTimeout(() => outputListeners.forEach((cb) => cb(options.command)));
    return {
      getResults: () => results,
      onOutput: (cb: (output: string) => void) => outputListeners.push(cb),
      onExit: (cb: (code: number, output: string) => void) =>
        exitListeners.push(cb),
      kill: () => exit(0),
    };
  }),
}));

import { runContinuousTasks, runDiscreteTasks } from './init-tasks-runner';

function createTask(id: string, task: Partial<Task> = {}): Task {
  const [project, target] = id.split(':');
  return {
    id,
    target: { project, target },
    overrides: { __overrides_unparsed__: [] },
    outputs: [],
    projectRoot: project,
    cache: false,
    parallelism: true,
    ...task,
  };
}

function createGraphs(
  targets: Record<string, TargetConfiguration>,
  tasks: Task[],
  continuousDependencies: TaskGraph['continuousDependencies'] = {}
) {
  const projectGraph = {
    nodes: Object.fromEntries(
      tasks.map(({ target: { project, target } }) => [
        project,
        {
          name: project,
          type: 'app',
          data: { root: project, targets: { [target]: targets[project] } },
        },
      ])
    ),
    dependencies: Object.fromEntries(tasks.map((t) => [t.target.project, []])),
  } as ProjectGraph;
  const fullTaskGraph: TaskGraph = {
    roots: tasks.map((t) => t.id),
    tasks: Object.fromEntries(
      tasks.map((t) => [t.id, { ...t, hash: `${t.id}-hash` }])
    ),
    dependencies: Object.fromEntries(tasks.map((t) => [t.id, []])),
    continuousDependencies: Object.fromEntries(
      tasks.map((t) => [t.id, continuousDependencies[t.id] ?? []])
    ),
  };
  // Nx Cloud hands the agent its batch with the hashes cleared
  const batch = tasks.map((t) => ({ ...t, hash: null }));
  return { projectGraph, fullTaskGraph, batch };
}

function listenerLimits() {
  return [process, process.stdout, process.stderr].map((emitter) =>
    emitter.getMaxListeners()
  );
}

function processListenerCounts() {
  return ['exit', 'message', 'SIGINT', 'SIGTERM', 'SIGHUP'].map((event) =>
    process.listenerCount(event)
  );
}

describe('agent entry points', () => {
  const initialLimits = listenerLimits();
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it('hashes and starts a server held back for a server in the same batch', async () => {
    const tasks = [
      createTask('api:serve', { continuous: true }),
      createTask('web:serve', { continuous: true }),
    ];
    const { projectGraph, fullTaskGraph, batch } = createGraphs(
      {
        api: {
          executor: 'nx:run-commands',
          continuous: true,
          options: { command: 'api listening' },
          readyWhen: { logMatches: 'listening' },
        },
        web: {
          executor: 'nx:run-commands',
          continuous: true,
          options: { command: 'web listening' },
        },
      },
      tasks,
      { 'web:serve': [{ id: 'api:serve', waitFor: 'ready' }] }
    );

    const running = await runContinuousTasks(
      batch,
      projectGraph,
      fullTaskGraph,
      {},
      {} as LifeCycle
    );
    const servers = await Promise.all(Object.values(running));

    expect(vi.mocked(runCommands).mock.calls.map(([, , task]) => task)).toEqual(
      [
        expect.objectContaining({ id: 'api:serve', hash: 'api:serve-hash' }),
        expect.objectContaining({ id: 'web:serve', hash: 'web:serve-hash' }),
      ]
    );
    await Promise.all(servers.map((server) => server.kill()));
  });

  it('ignores a failure to hash a server another process runs', async () => {
    const tasks = [createTask('api:serve', { continuous: true })];
    const { projectGraph, fullTaskGraph, batch } = createGraphs(
      {
        api: {
          executor: 'nx:run-commands',
          continuous: true,
          options: { command: 'api listening' },
        },
      },
      tasks
    );
    const otherProcess = new RunningTasksService(getLocalDbConnection());
    otherProcess.addRunningTask('api:serve');
    hashTask.mockRejectedValueOnce(new Error('hashing failed'));

    const running = await runContinuousTasks(
      batch,
      projectGraph,
      fullTaskGraph,
      {},
      {} as LifeCycle
    );
    const api = await running['api:serve'];

    expect(api).toBeInstanceOf(SharedRunningTask);
    await api.kill();
    otherProcess.removeRunningTask('api:serve');
  });

  it('keeps a restarted server claimed once the orchestrator that first ran it is collected', async () => {
    const tasks = [createTask('db:serve', { continuous: true })];
    const { projectGraph, fullTaskGraph, batch } = createGraphs(
      {
        db: {
          executor: 'nx:run-commands',
          continuous: true,
          options: { command: 'db listening' },
        },
      },
      tasks
    );
    const startDb = async () => {
      const running = await runContinuousTasks(
        batch,
        projectGraph,
        fullTaskGraph,
        {},
        {} as LifeCycle
      );
      return running['db:serve'];
    };
    const initialCounts = processListenerCounts();
    await (await startDb()).kill();
    // The first orchestrator is unreachable once it has disposed
    await vi.waitFor(() =>
      expect(processListenerCounts()).toEqual(initialCounts)
    );
    const restarted = await startDb();

    // The mock's recorded results keep the first orchestrator reachable
    vi.mocked(runCommands).mockClear();
    try {
      setFlagsFromString('--expose-gc');
      const collectGarbage: () => void = runInNewContext('gc');
      for (let i = 0; i < 5; i++) {
        collectGarbage();
        await new Promise((resolve) => setImmediate(resolve));
      }

      expect(
        new RunningTasksService(getLocalDbConnection()).getRunningTasks([
          'db:serve',
        ])
      ).toEqual(['db:serve']);
    } finally {
      await restarted.kill();
    }
  });

  it('claims a server the Rust orchestrator runs where other processes look for it', async () => {
    vi.stubEnv('NX_NATIVE_EXPERIMENT', 'true');
    hashTasks.mockImplementationOnce((tasks: Task[]) =>
      Promise.all(tasks.map((task) => hashTask(task)))
    );
    const tasks = [createTask('rust:serve', { continuous: true })];
    const { projectGraph, fullTaskGraph, batch } = createGraphs(
      {
        rust: {
          executor: 'nx:run-commands',
          continuous: true,
          options: { command: 'node -e "setInterval(() => {}, 1000)"' },
        },
      },
      tasks
    );
    try {
      const running = await runContinuousTasks(
        batch,
        projectGraph,
        fullTaskGraph,
        {},
        {} as LifeCycle
      );
      const server = await running['rust:serve'];

      try {
        expect(
          new RunningTasksService(getLocalDbConnection()).getRunningTasks([
            'rust:serve',
          ])
        ).toEqual(['rust:serve']);
      } finally {
        await server.kill();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('hashes and runs every task of a batch with a task that is not parallel', async () => {
    const tasks = [
      createTask('a:build', { cache: true, parallelism: false }),
      createTask('b:build', { cache: true }),
    ];
    const { projectGraph, fullTaskGraph, batch } = createGraphs(
      { a: { executor: 'nx:noop' }, b: { executor: 'nx:noop' } },
      tasks
    );

    const results = await runDiscreteTasks(
      batch,
      projectGraph,
      fullTaskGraph,
      {},
      {} as LifeCycle
    );

    expect(
      (await Promise.all(results))
        .flat()
        .map(({ task, status }) => [task.id, task.hash, status])
    ).toEqual([
      ['a:build', 'a:build-hash', 'success'],
      ['b:build', 'b:build-hash', 'success'],
    ]);
  });

  it('runs more run-commands tasks at once than the default listener limit allows', async () => {
    const tasks = Array.from({ length: 12 }, (_, i) =>
      createTask(`p${i}:lint`)
    );
    const { projectGraph, fullTaskGraph, batch } = createGraphs(
      Object.fromEntries(
        tasks.map(({ target: { project } }) => [
          project,
          {
            executor: 'nx:run-commands',
            options: {
              command: 'node -e "setTimeout(() => {}, 500)"',
              __unparsed__: [],
            },
          },
        ])
      ),
      tasks
    );
    const actual = await vi.importActual<
      typeof import('../executors/run-commands/run-commands.impl')
    >('../executors/run-commands/run-commands.impl');
    const mocked = vi.mocked(runCommands).getMockImplementation();
    vi.mocked(runCommands).mockImplementation(actual.runCommands);
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => warnings.push(warning);
    process.on('warning', onWarning);

    try {
      const results = await runDiscreteTasks(
        batch,
        projectGraph,
        fullTaskGraph,
        {},
        {} as LifeCycle
      );
      expect(
        (await Promise.all(results)).flat().map(({ status }) => status)
      ).toEqual(tasks.map(() => 'success'));
      await vi.waitFor(() => expect(listenerLimits()).toEqual(initialLimits));
    } finally {
      process.off('warning', onWarning);
      vi.mocked(runCommands).mockImplementation(mocked);
    }
    expect(warnings.map(({ name }) => name)).not.toContain(
      'MaxListenersExceededWarning'
    );
  });

  it('removes its listeners and gives their room back when a call fails before its tasks start', async () => {
    const tasks = [createTask('a:build', { cache: true })];
    const { projectGraph, fullTaskGraph, batch } = createGraphs(
      { a: { executor: 'nx:noop' } },
      tasks
    );
    // Earlier tests' calls give their room back once their tasks settle
    await vi.waitFor(() => expect(listenerLimits()).toEqual(initialLimits));
    const initialCounts = processListenerCounts();
    hashTask.mockRejectedValueOnce(new Error('hashing failed'));

    await expect(
      runDiscreteTasks(batch, projectGraph, fullTaskGraph, {}, {} as LifeCycle)
    ).rejects.toThrow('hashing failed');
    await vi.waitFor(() => {
      expect(processListenerCounts()).toEqual(initialCounts);
      expect(listenerLimits()).toEqual(initialLimits);
    });
  });

  it('keeps its listeners until the batches it started settle when a call fails', async () => {
    const tasks = [
      createTask('a:build', { cache: true }),
      createTask('b:build'),
    ];
    const { projectGraph, fullTaskGraph, batch } = createGraphs(
      { a: { executor: 'nx:noop' }, b: { executor: 'batched:build' } },
      tasks
    );
    const executorForTask = vi.mocked(getExecutorForTask);
    const defaultExecutor = executorForTask.getMockImplementation();
    executorForTask.mockImplementation((task, projects) => {
      const executor = defaultExecutor(task, projects);
      return task.target.project === 'b'
        ? {
            ...executor,
            batchImplementationFactory: () => vi.fn(),
            preferBatch: true,
          }
        : executor;
    });
    await vi.waitFor(() => expect(listenerLimits()).toEqual(initialLimits));
    const initialCounts = processListenerCounts();
    let failBatchHashing: (error: Error) => void;
    hashTasks.mockReturnValueOnce(
      new Promise((_, reject) => (failBatchHashing = reject))
    );
    hashTask.mockRejectedValueOnce(new Error('hashing failed'));

    try {
      await expect(
        runDiscreteTasks(
          batch,
          projectGraph,
          fullTaskGraph,
          {},
          {} as LifeCycle
        )
      ).rejects.toThrow('hashing failed');
      // Lets a disposal that does not wait for the batch finish first
      await new Promise((resolve) => setImmediate(resolve));
      // The orchestrator's listeners (one per event) and the call's room (2 tasks + 1)
      expect(processListenerCounts()).toEqual(
        initialCounts.map((count) => count + 1)
      );
      expect(listenerLimits()).toEqual(initialLimits.map((limit) => limit + 3));

      failBatchHashing(new Error('batch hashing failed'));
      await vi.waitFor(() => {
        expect(processListenerCounts()).toEqual(initialCounts);
        expect(listenerLimits()).toEqual(initialLimits);
      });
    } finally {
      executorForTask.mockImplementation(defaultExecutor);
    }
  });
});
