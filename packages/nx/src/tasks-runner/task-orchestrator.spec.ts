import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { stripVTControlCharacters } from 'util';
import { ProjectGraph } from '../config/project-graph';
import { Task, TaskGraph } from '../config/task-graph';
import { PseudoIPCClient } from './pseudo-ipc';
import type { RunningTask } from './running-tasks/running-task';
import { TaskOrchestrator } from './task-orchestrator';
import { BatchStatus, TaskStatus as NativeTaskStatus } from '../native';
import type { TaskResult } from './life-cycle';
import { getExecutorForTask } from './utils';

performance.mark = vi.fn((name: string) => ({ name }) as PerformanceMark);
performance.measure = vi.fn();

vi.mock('./task-env', async () => ({
  ...(await vi.importActual('./task-env')),
  getTaskSpecificEnv: vi.fn(() => process.env),
}));

vi.mock('./utils', async () => ({
  ...(await vi.importActual('./utils')),
  getCustomHasher: vi.fn(() => null),
  getExecutorForTask: vi.fn(() => ({ schema: { properties: {} } })),
}));

describe('TaskOrchestrator', () => {
  describe('batch re-hash of depsOutputs tasks', () => {
    function createTask(id: string): Task {
      const [project, target] = id.split(':');
      return {
        id,
        target: { project, target },
        overrides: {},
        outputs: [`{workspaceRoot}/dist/${project}`],
        projectRoot: project,
        cache: true,
        parallelism: true,
      } as Task;
    }

    function createProjectGraph(): ProjectGraph {
      const node = (name: string, inputs?: unknown[]) => ({
        name,
        type: 'lib' as const,
        data: {
          root: name,
          targets: {
            build: {
              executor: 'my-plugin:build',
              ...(inputs ? { inputs } : {}),
            },
          },
        },
      });
      return {
        nodes: {
          dep: node('dep'),
          consumer: node('consumer', [
            { dependentTasksOutputFiles: '**/*.jar', transitive: true },
          ]),
          reader: node('reader'),
        },
        dependencies: {
          dep: [],
          consumer: [{ source: 'consumer', target: 'dep', type: 'static' }],
          reader: [{ source: 'reader', target: 'dep', type: 'static' }],
        },
        externalNodes: {},
      } as unknown as ProjectGraph;
    }

    function createOrchestrator(
      taskGraph: TaskGraph,
      deferredTaskIds?: Set<string>
    ) {
      let hasherCallCount = 0;
      const hasher = {
        hashTasks: vi.fn(async (tasks: Task[]) => {
          hasherCallCount++;
          return tasks.map((t) => ({
            value: `${t.id}|call-${hasherCallCount}`,
            details: {
              command: 'cmd',
              nodes: {},
              implicitDeps: {},
              runtime: {},
            },
          }));
        }),
      };

      // Bypass the constructor — its field initializers open db connections
      // and fork processes that this test doesn't need.
      const orchestrator: any = Object.create(TaskOrchestrator.prototype);
      orchestrator.hasher = hasher;
      orchestrator.projectGraph = createProjectGraph();
      orchestrator.taskGraph = taskGraph;
      orchestrator.fullTaskGraph = taskGraph;
      orchestrator.hashingDeferredTaskIds = deferredTaskIds;
      orchestrator.nxJson = {};
      orchestrator.taskDetails = null;
      orchestrator.taskInvocationTracker = null;
      orchestrator.completedTasks = new Map();
      orchestrator.options = { lifeCycle: { scheduleTask: vi.fn() } };
      orchestrator.forkedProcessTaskRunner = {
        cleanUpBatchProcesses: vi.fn(),
      };
      orchestrator.applyCachedResults = vi.fn().mockResolvedValue([]);
      orchestrator.preRunSteps = vi.fn();
      const hashesAtCacheTime: Record<string, string> = {};
      orchestrator.postRunSteps = vi.fn(async (results: any[]) => {
        for (const r of results) {
          hashesAtCacheTime[r.task.id] = r.task.hash;
          orchestrator.completedTasks.set(r.task.id, r.status);
        }
      });
      orchestrator.runBatch = vi.fn(async (batch: any) =>
        Object.values(batch.taskGraph.tasks).map((task) => ({
          task,
          status: 'success',
          code: 0,
        }))
      );

      return { orchestrator, hasher, hashesAtCacheTime };
    }

    it('should re-hash tasks with depsOutputs inputs after their deps execute in the same batch', async () => {
      const dep = createTask('dep:build');
      const consumer = createTask('consumer:build');
      const taskGraph: TaskGraph = {
        roots: ['dep:build'],
        tasks: { 'dep:build': dep, 'consumer:build': consumer },
        dependencies: {
          'dep:build': [],
          'consumer:build': [{ id: 'dep:build' }],
        },
        continuousDependencies: { 'dep:build': [], 'consumer:build': [] },
      };
      const { orchestrator, hasher, hashesAtCacheTime } = createOrchestrator(
        taskGraph,
        new Set(['consumer:build'])
      );

      await orchestrator.applyFromCacheOrRunBatch(
        true,
        { id: 'batch-1', executorName: 'my-plugin:batch', taskGraph },
        0
      );

      // Preliminary hashes: dep (call 1), consumer (call 2). The consumer's
      // preliminary hash predates the dep's outputs being written, so a third
      // call must re-hash the consumer after the batch ran.
      expect(hasher.hashTasks).toHaveBeenCalledTimes(3);
      expect(hasher.hashTasks.mock.calls[2][0].map((t: Task) => t.id)).toEqual([
        'consumer:build',
      ]);
      expect(consumer.hash).toBe('consumer:build|call-3');
      expect(dep.hash).toBe('dep:build|call-1');

      // The re-hashed value is what gets cached, not the preliminary one
      expect(hashesAtCacheTime['consumer:build']).toBe('consumer:build|call-3');
      expect(hashesAtCacheTime['dep:build']).toBe('dep:build|call-1');
    });

    function createDepConsumerGraph() {
      const dep = createTask('dep:build');
      const consumer = createTask('consumer:build');
      const taskGraph: TaskGraph = {
        roots: ['dep:build'],
        tasks: { 'dep:build': dep, 'consumer:build': consumer },
        dependencies: {
          'dep:build': [],
          'consumer:build': [{ id: 'dep:build' }],
        },
        continuousDependencies: { 'dep:build': [], 'consumer:build': [] },
      };
      return { dep, taskGraph };
    }

    describe('local cache entry eviction', () => {
      function useRealCacheResolution(
        orchestrator: any,
        task: Task,
        outputsPath: string | undefined,
        beforeOutputCopy?: () => void
      ) {
        orchestrator.applyCachedResults =
          TaskOrchestrator.prototype['applyCachedResults'];
        orchestrator.cacheMissedHashes = new Set();
        orchestrator.copiedOutputFiles = new Map();
        orchestrator.cache = {
          getBatch: vi.fn(
            async () =>
              new Map([
                [
                  task.hash,
                  {
                    code: 0,
                    terminalOutput: 'cached output',
                    remote: false,
                    outputsPath,
                  },
                ],
              ])
          ),
          copyFilesFromCache: vi.fn(async () => []),
        };
        orchestrator.shouldCopyOutputsFromCacheBatch = vi.fn(async () => {
          beforeOutputCopy?.();
          return new Map([[task.hash, true]]);
        });
        orchestrator.options.lifeCycle.printTaskTerminalOutput = vi.fn();
      }

      function createSingleTaskGraph() {
        const task = createTask('app:build');
        const taskGraph: TaskGraph = {
          roots: ['app:build'],
          tasks: { 'app:build': task },
          dependencies: { 'app:build': [] },
          continuousDependencies: { 'app:build': [] },
        };
        return { task, taskGraph };
      }

      it('runs the task when the selected cache entry disappears before restoration', async () => {
        const { task, taskGraph } = createSingleTaskGraph();
        const { orchestrator } = createOrchestrator(taskGraph);
        const outputsPath = mkdtempSync(join(tmpdir(), 'nx-evicted-cache-'));
        onTestFinished(() =>
          rmSync(outputsPath, { recursive: true, force: true })
        );
        useRealCacheResolution(orchestrator, task, outputsPath, () =>
          rmSync(outputsPath, { recursive: true, force: true })
        );

        const results = await orchestrator.applyFromCacheOrRunBatch(
          true,
          { id: 'batch-1', executorName: 'my-plugin:batch', taskGraph },
          0
        );

        expect(orchestrator.cache.copyFilesFromCache).not.toHaveBeenCalled();
        expect(orchestrator.runBatch).toHaveBeenCalledTimes(1);
        expect(results).toEqual([
          expect.objectContaining({ task, status: 'success', code: 0 }),
        ]);
      });

      it('runs the task when the cache entry disappears during restoration', async () => {
        const { task, taskGraph } = createSingleTaskGraph();
        const { orchestrator } = createOrchestrator(taskGraph);
        const outputsPath = mkdtempSync(
          join(tmpdir(), 'nx-evict-during-copy-')
        );
        onTestFinished(() =>
          rmSync(outputsPath, { recursive: true, force: true })
        );
        useRealCacheResolution(orchestrator, task, outputsPath);
        orchestrator.cache.copyFilesFromCache.mockImplementation(async () => {
          rmSync(outputsPath, { recursive: true, force: true });
          return [];
        });

        const results = await orchestrator.applyFromCacheOrRunBatch(
          true,
          { id: 'batch-1', executorName: 'my-plugin:batch', taskGraph },
          0
        );

        expect(orchestrator.cache.copyFilesFromCache).toHaveBeenCalledTimes(1);
        expect(orchestrator.runBatch).toHaveBeenCalledTimes(1);
        expect(results).toEqual([
          expect.objectContaining({ task, status: 'success', code: 0 }),
        ]);
      });

      it('runs the task when restoration rejects after the entry disappears', async () => {
        const { task, taskGraph } = createSingleTaskGraph();
        const { orchestrator } = createOrchestrator(taskGraph);
        const outputsPath = mkdtempSync(join(tmpdir(), 'nx-evict-copy-error-'));
        onTestFinished(() =>
          rmSync(outputsPath, { recursive: true, force: true })
        );
        useRealCacheResolution(orchestrator, task, outputsPath);
        orchestrator.cache.copyFilesFromCache.mockImplementation(async () => {
          rmSync(outputsPath, { recursive: true, force: true });
          throw Object.assign(new Error('cache entry vanished'), {
            code: 'ENOENT',
          });
        });

        await expect(
          orchestrator.applyFromCacheOrRunBatch(
            true,
            { id: 'batch-1', executorName: 'my-plugin:batch', taskGraph },
            0
          )
        ).resolves.toEqual([
          expect.objectContaining({ task, status: 'success', code: 0 }),
        ]);
        expect(orchestrator.runBatch).toHaveBeenCalledTimes(1);
      });

      it('preserves unrelated restoration errors', async () => {
        const { task, taskGraph } = createSingleTaskGraph();
        const { orchestrator } = createOrchestrator(taskGraph);
        const outputsPath = mkdtempSync(join(tmpdir(), 'nx-cache-copy-error-'));
        onTestFinished(() =>
          rmSync(outputsPath, { recursive: true, force: true })
        );
        useRealCacheResolution(orchestrator, task, outputsPath);
        const error = Object.assign(new Error('permission denied'), {
          code: 'EACCES',
        });
        orchestrator.cache.copyFilesFromCache.mockRejectedValue(error);

        await expect(
          orchestrator.applyFromCacheOrRunBatch(
            true,
            { id: 'batch-1', executorName: 'my-plugin:batch', taskGraph },
            0
          )
        ).rejects.toBe(error);
        expect(orchestrator.runBatch).not.toHaveBeenCalled();
      });

      it('keeps replaying a cache hit without an outputsPath', async () => {
        const { task, taskGraph } = createSingleTaskGraph();
        const { orchestrator } = createOrchestrator(taskGraph);
        useRealCacheResolution(orchestrator, task, undefined);

        await expect(
          orchestrator.applyFromCacheOrRunBatch(
            true,
            { id: 'batch-1', executorName: 'my-plugin:batch', taskGraph },
            0
          )
        ).resolves.toEqual([
          expect.objectContaining({ task, status: 'local-cache', code: 0 }),
        ]);
        expect(orchestrator.runBatch).not.toHaveBeenCalled();
      });

      it('replays an intact cache entry without running the task', async () => {
        const { task, taskGraph } = createSingleTaskGraph();
        const { orchestrator } = createOrchestrator(taskGraph);
        const outputsPath = mkdtempSync(join(tmpdir(), 'nx-intact-cache-'));
        onTestFinished(() =>
          rmSync(outputsPath, { recursive: true, force: true })
        );
        useRealCacheResolution(orchestrator, task, outputsPath);

        const results = await orchestrator.applyFromCacheOrRunBatch(
          true,
          { id: 'batch-1', executorName: 'my-plugin:batch', taskGraph },
          0
        );

        expect(orchestrator.cache.copyFilesFromCache).toHaveBeenCalledTimes(1);
        expect(orchestrator.runBatch).not.toHaveBeenCalled();
        expect(results).toEqual([
          expect.objectContaining({ task, status: 'local-cache', code: 0 }),
        ]);
      });
    });

    it('does not start the lifecycle of a member skipped while the cache was resolved', async () => {
      const { dep, taskGraph } = createDepConsumerGraph();
      const { orchestrator } = createOrchestrator(taskGraph);
      // A failed dependency elsewhere skips the consumer mid-resolution
      orchestrator.applyCachedResults = vi.fn(async () => {
        orchestrator.completedTasks.set('consumer:build', 'skipped');
        return [];
      });

      await orchestrator.applyFromCacheOrRunBatch(
        true,
        { id: 'batch-1', executorName: 'my-plugin:batch', taskGraph },
        0
      );

      expect(orchestrator.options.lifeCycle.scheduleTask).toHaveBeenCalledWith(
        dep
      );
      expect(orchestrator.preRunSteps).toHaveBeenCalledWith([dep], {
        groupId: 0,
      });
    });

    it('drops a member skipped while the start hooks ran', async () => {
      const { taskGraph } = createDepConsumerGraph();
      const { orchestrator } = createOrchestrator(taskGraph);
      orchestrator.preRunSteps = vi.fn(async () => {
        orchestrator.completedTasks.set('consumer:build', 'skipped');
      });

      await orchestrator.applyFromCacheOrRunBatch(
        true,
        { id: 'batch-1', executorName: 'my-plugin:batch', taskGraph },
        0
      );

      expect(orchestrator.runBatch).toHaveBeenCalledTimes(1);
      expect(
        Object.keys(orchestrator.runBatch.mock.calls[0][0].taskGraph.tasks)
      ).toEqual(['dep:build']);
    });

    it('does not fork a batch whose every member was skipped meanwhile', async () => {
      const { taskGraph } = createDepConsumerGraph();
      const { orchestrator } = createOrchestrator(taskGraph);
      orchestrator.preRunSteps = vi.fn(async () => {
        orchestrator.completedTasks.set('dep:build', 'skipped');
        orchestrator.completedTasks.set('consumer:build', 'skipped');
      });

      const results = await orchestrator.applyFromCacheOrRunBatch(
        true,
        { id: 'batch-1', executorName: 'my-plugin:batch', taskGraph },
        0
      );

      expect(orchestrator.runBatch).not.toHaveBeenCalled();
      expect(orchestrator.postRunSteps).not.toHaveBeenCalled();
      expect(results.map((r) => [r.task.id, r.status]).sort()).toEqual([
        ['consumer:build', 'skipped'],
        ['dep:build', 'skipped'],
      ]);
    });

    it('should not re-hash tasks whose deps were all cache hits', async () => {
      const dep = createTask('dep:build');
      const consumer = createTask('consumer:build');
      const taskGraph: TaskGraph = {
        roots: ['dep:build'],
        tasks: { 'dep:build': dep, 'consumer:build': consumer },
        dependencies: {
          'dep:build': [],
          'consumer:build': [{ id: 'dep:build' }],
        },
        continuousDependencies: { 'dep:build': [], 'consumer:build': [] },
      };
      const { orchestrator, hasher } = createOrchestrator(
        taskGraph,
        new Set(['consumer:build'])
      );
      // dep resolves from cache, so its outputs are already settled on disk
      // when the consumer's hash is computed
      orchestrator.applyCachedResults = vi.fn(async (tasks: Task[]) =>
        tasks
          .filter((t) => t.id === 'dep:build')
          .map((task) => ({ task, status: 'local-cache', code: 0 }))
      );

      await orchestrator.applyFromCacheOrRunBatch(
        true,
        { id: 'batch-1', executorName: 'my-plugin:batch', taskGraph },
        0
      );

      // dep (call 1) and consumer (call 2) — no post-execution re-hash needed
      expect(hasher.hashTasks).toHaveBeenCalledTimes(2);
      expect(consumer.hash).toBe('consumer:build|call-2');
    });

    // `reader` stands in for any task whose plan reads `dep`'s outputs, e.g.
    // through an includeIgnored fileset.
    async function runReaderBatch(deferredTaskIds?: Set<string>) {
      const taskGraph: TaskGraph = {
        roots: ['dep:build'],
        tasks: {
          'dep:build': createTask('dep:build'),
          'reader:build': createTask('reader:build'),
        },
        dependencies: {
          'dep:build': [],
          'reader:build': [{ id: 'dep:build' }],
        },
        continuousDependencies: { 'dep:build': [], 'reader:build': [] },
      };
      const { orchestrator, hasher, hashesAtCacheTime } = createOrchestrator(
        taskGraph,
        deferredTaskIds
      );

      await orchestrator.applyFromCacheOrRunBatch(
        true,
        { id: 'batch-1', executorName: 'my-plugin:batch', taskGraph },
        0
      );

      const lookedUp = orchestrator.applyCachedResults.mock.calls.flatMap(
        ([tasks]: [Task[]]) => tasks.map((t: Task) => t.id)
      );
      return { lookedUp, hasher, hashesAtCacheTime };
    }

    it('should not look up a deferred task before its deps run in the same batch', async () => {
      const { lookedUp, hasher, hashesAtCacheTime } = await runReaderBatch(
        new Set(['reader:build'])
      );

      expect(lookedUp).toEqual(['dep:build']);
      // dep (call 1), reader (call 2), reader re-hashed after the batch (call 3)
      expect(hasher.hashTasks).toHaveBeenCalledTimes(3);
      expect(hashesAtCacheTime['reader:build']).toBe('reader:build|call-3');
    });

    async function runBatch(
      deps: Record<string, string[]>,
      opts: {
        deferred: string[];
        cached?: string[];
        uncacheable?: string[];
        uncacheableCache?: false | undefined;
        failed?: string[];
        bail?: boolean;
        skipDependents?: boolean;
      }
    ) {
      const tasks = Object.fromEntries(
        Object.keys(deps).map((id) => {
          const task = createTask(id);
          if (opts.uncacheable?.includes(id))
            task.cache =
              'uncacheableCache' in opts ? opts.uncacheableCache : false;
          return [id, task];
        })
      );
      const taskGraph: TaskGraph = {
        roots: Object.keys(deps).filter((id) => deps[id].length === 0),
        tasks,
        dependencies: Object.fromEntries(
          Object.entries(deps).map(([id, ids]) => [
            id,
            ids.map((dep) => ({ id: dep })),
          ])
        ),
        continuousDependencies: Object.fromEntries(
          Object.keys(deps).map((id) => [id, []])
        ),
      };
      const { orchestrator, hasher } = createOrchestrator(
        taskGraph,
        new Set(opts.deferred)
      );
      orchestrator.options.lifeCycle.registerRunningBatch = vi.fn();
      orchestrator.options.lifeCycle.setBatchStatus = vi.fn();
      orchestrator.applyCachedResults = vi.fn(async (ts: Task[]) =>
        ts
          .filter((t) => opts.cached?.includes(t.id))
          .map((task) => ({ task, status: 'local-cache', code: 0 }))
      );
      orchestrator.runBatch = vi.fn(async (batch: any) =>
        Object.values(batch.taskGraph.tasks).map((task: Task) =>
          opts.failed?.includes(task.id)
            ? { task, status: 'failure', code: 1 }
            : { task, status: 'success', code: 0 }
        )
      );
      if (opts.bail) {
        // What completeTasks does under --nx-bail; postRunSteps is mocked here.
        const postRunSteps = orchestrator.postRunSteps;
        orchestrator.postRunSteps = vi.fn(
          async (results: TaskResult[], ...rest) => {
            await postRunSteps(results, ...rest);
            if (results.some((r) => r.status === 'failure')) {
              orchestrator.bailed = true;
            }
          }
        );
      }
      if (opts.skipDependents) {
        // What completeTasks does to a failed task's dependents.
        const postRunSteps = orchestrator.postRunSteps;
        orchestrator.postRunSteps = vi.fn(
          async (results: TaskResult[], ...rest) => {
            await postRunSteps(results, ...rest);
            for (const { task, status } of results) {
              if (status !== 'failure') continue;
              for (const [id, ids] of Object.entries(deps)) {
                if (ids.includes(task.id)) {
                  orchestrator.completedTasks.set(id, 'skipped');
                }
              }
            }
          }
        );
      }

      const results: TaskResult[] = await orchestrator.applyFromCacheOrRunBatch(
        true,
        { id: 'batch-1', executorName: 'my-plugin:batch', taskGraph },
        0
      );

      const ids = (calls: any[][]) =>
        calls.map(([arg]) =>
          (Array.isArray(arg) ? arg : Object.values(arg.taskGraph.tasks)).map(
            (t: Task) => t.id
          )
        );
      return {
        lifeCycle: orchestrator.options.lifeCycle,
        lookups: ids(orchestrator.applyCachedResults.mock.calls),
        hashed: ids(hasher.hashTasks.mock.calls),
        runs: ids(orchestrator.runBatch.mock.calls),
        // Lookups and runs interleaved in call order
        order: [
          ...ids(orchestrator.applyCachedResults.mock.calls).map((t, i) => [
            orchestrator.applyCachedResults.mock.invocationCallOrder[i],
            `lookup ${t}`,
          ]),
          ...ids(orchestrator.runBatch.mock.calls).map((t, i) => [
            orchestrator.runBatch.mock.invocationCallOrder[i],
            `run ${t}`,
          ]),
        ]
          .sort(([a], [b]) => a - b)
          .map(([, step]) => step),
        resultIds: results.map((r) => r.task.id),
        statuses: Object.fromEntries(results.map((r) => [r.task.id, r.status])),
      };
    }

    it.each([false, undefined])(
      'should hash and look up a deferred task behind a non-cacheable (cache: %s) task in the next wave',
      async (cache) => {
        const { lookups, hashed, runs, order, resultIds } = await runBatch(
          { 'dep:install': [], 'reader:build': ['dep:install'] },
          {
            deferred: ['reader:build'],
            uncacheable: ['dep:install'],
            uncacheableCache: cache,
            cached: ['reader:build'],
          }
        );

        // Wave 1 runs only the install; wave 2 hashes reader after it ran and
        // restores it.
        expect(lookups).toEqual([['dep:install'], ['reader:build']]);
        expect(hashed).toEqual([['dep:install'], ['reader:build']]);
        expect(runs).toEqual([['dep:install']]);
        expect(order).toEqual([
          'lookup dep:install',
          'run dep:install',
          'lookup reader:build',
        ]);
        expect(resultIds.sort()).toEqual(['dep:install', 'reader:build']);
      }
    );

    it('should hold back a task downstream of a held-back task, then restore both', async () => {
      const { lookups, runs, resultIds } = await runBatch(
        {
          'dep:install': [],
          'reader:build': ['dep:install'],
          'reader:test': ['reader:build'],
        },
        {
          deferred: ['reader:build'],
          uncacheable: ['dep:install'],
          cached: ['reader:build', 'reader:test'],
        }
      );

      // reader:test is not deferred, but cannot run before reader:build.
      expect(lookups).toEqual([
        ['dep:install'],
        ['reader:build'],
        ['reader:test'],
      ]);
      expect(runs).toEqual([['dep:install']]);
      expect(resultIds.sort()).toEqual([
        'dep:install',
        'reader:build',
        'reader:test',
      ]);
    });

    it('should not start a later wave once the run bails', async () => {
      const { lookups, runs } = await runBatch(
        { 'dep:install': [], 'reader:build': ['dep:install'] },
        {
          deferred: ['reader:build'],
          uncacheable: ['dep:install'],
          failed: ['dep:install'],
          bail: true,
        }
      );

      expect(lookups).toEqual([['dep:install']]);
      expect(runs).toEqual([['dep:install']]);
    });

    it('should return a result for a held-back task skipped by its failed dependency', async () => {
      const { runs, statuses } = await runBatch(
        { 'dep:install': [], 'reader:build': ['dep:install'] },
        {
          deferred: ['reader:build'],
          uncacheable: ['dep:install'],
          failed: ['dep:install'],
          skipDependents: true,
        }
      );

      expect(runs).toEqual([['dep:install']]);
      expect(statuses).toEqual({
        'dep:install': 'failure',
        'reader:build': 'skipped',
      });
    });

    it('should run a deferred task behind both a cache miss and a non-cacheable task in the first wave', async () => {
      const { lookups, hashed, runs } = await runBatch(
        {
          'dep:build': [],
          'dep:install': [],
          'reader:build': ['dep:build', 'dep:install'],
        },
        { deferred: ['reader:build'], uncacheable: ['dep:install'] }
      );

      expect(lookups).toEqual([['dep:build', 'dep:install']]);
      expect(runs).toEqual([['dep:build', 'dep:install', 'reader:build']]);
      // Preliminary hash, then re-hashed once its deps ran.
      expect(hashed).toEqual([
        ['dep:build', 'dep:install'],
        ['reader:build'],
        ['reader:build'],
      ]);
    });

    it('should not start a batch once the run has bailed', async () => {
      const taskGraph: TaskGraph = {
        roots: ['dep:build'],
        tasks: { 'dep:build': createTask('dep:build') },
        dependencies: { 'dep:build': [] },
        continuousDependencies: { 'dep:build': [] },
      };
      const { orchestrator, hasher } = createOrchestrator(taskGraph);
      orchestrator.options.lifeCycle.registerRunningBatch = vi.fn();
      orchestrator.options.lifeCycle.setBatchStatus = vi.fn();
      orchestrator.bailed = true;

      const results = await orchestrator.applyFromCacheOrRunBatch(
        true,
        { id: 'batch-1', executorName: 'my-plugin:batch', taskGraph },
        0
      );

      expect(results).toEqual([]);
      expect(hasher.hashTasks).not.toHaveBeenCalled();
      expect(orchestrator.runBatch).not.toHaveBeenCalled();
      expect(
        orchestrator.options.lifeCycle.registerRunningBatch
      ).not.toHaveBeenCalled();
      expect(
        orchestrator.options.lifeCycle.setBatchStatus
      ).not.toHaveBeenCalled();
    });

    it('should register a batch and report its status once across waves', async () => {
      const { lifeCycle, runs } = await runBatch(
        {
          'dep:install': [],
          'other:build': [],
          'reader:build': ['dep:install'],
        },
        {
          deferred: ['reader:build'],
          uncacheable: ['dep:install'],
          failed: ['other:build'],
        }
      );

      expect(runs).toEqual([['dep:install', 'other:build'], ['reader:build']]);
      expect(lifeCycle.registerRunningBatch).toHaveBeenCalledTimes(1);
      // A wave-1 failure still fails the batch after wave 2 succeeds.
      expect(lifeCycle.setBatchStatus.mock.calls).toEqual([
        ['batch-1', BatchStatus.Failure],
      ]);
    });

    it('should run a deferred task in the same wave as a cache miss upstream of it', async () => {
      const { lookups, runs } = await runBatch(
        {
          'dep:build': [],
          'dep:install': ['dep:build'],
          'reader:build': ['dep:install'],
        },
        {
          deferred: ['reader:build'],
          cached: ['dep:install'],
          uncacheable: [],
        }
      );

      // reader is behind dep:build through the cached dep:install.
      expect(lookups).toEqual([['dep:build'], ['dep:install']]);
      expect(runs).toEqual([['dep:build', 'reader:build']]);
    });

    it('should look up a task the up-front pass did not defer', async () => {
      const { lookedUp, hasher } = await runReaderBatch(new Set());

      expect(lookedUp).toEqual(['dep:build', 'reader:build']);
      expect(hasher.hashTasks).toHaveBeenCalledTimes(2);
    });
  });

  describe('cached failures (NX_CACHE_FAILURES)', () => {
    const originalCacheFailures = process.env.NX_CACHE_FAILURES;

    afterEach(() => {
      if (originalCacheFailures === undefined) {
        delete process.env.NX_CACHE_FAILURES;
      } else {
        process.env.NX_CACHE_FAILURES = originalCacheFailures;
      }
    });

    function createTask(id: string): Task {
      const [project, target] = id.split(':');
      return {
        id,
        target: { project, target },
        overrides: {},
        outputs: [],
        projectRoot: project,
        cache: true,
        parallelism: true,
        hash: `${id}-hash`,
      } as Task;
    }

    function createOrchestrator(batchResults: Map<string, any>) {
      const orchestrator: any = Object.create(TaskOrchestrator.prototype);
      orchestrator.cache = {
        getBatch: vi.fn(async () => batchResults),
        copyFilesFromCache: vi.fn(),
      };
      orchestrator.cacheMissedHashes = new Set();
      orchestrator.copiedOutputFiles = new Map();
      orchestrator.shouldCopyOutputsFromCacheBatch = vi.fn(
        async () => new Map()
      );
      orchestrator.options = {
        lifeCycle: { printTaskTerminalOutput: vi.fn() },
      };
      return orchestrator;
    }

    it('should not read failed results from cache by default', async () => {
      const passing = createTask('app:test');
      const failing = createTask('app:lint');
      const orchestrator = createOrchestrator(
        new Map([
          [passing.hash, { code: 0, terminalOutput: 'ok', remote: false }],
          [failing.hash, { code: 1, terminalOutput: 'boom', remote: false }],
        ])
      );
      delete process.env.NX_CACHE_FAILURES;

      const hits = await orchestrator.fetchCacheHits([passing, failing]);

      expect(hits.map((h: any) => h.task.id)).toEqual(['app:test']);
    });

    it('should read failed results from cache when NX_CACHE_FAILURES is enabled', async () => {
      const passing = createTask('app:test');
      const failing = createTask('app:lint');
      const orchestrator = createOrchestrator(
        new Map([
          [passing.hash, { code: 0, terminalOutput: 'ok', remote: false }],
          [failing.hash, { code: 1, terminalOutput: 'boom', remote: false }],
        ])
      );
      process.env.NX_CACHE_FAILURES = 'true';

      const hits = await orchestrator.fetchCacheHits([passing, failing]);

      expect(hits.map((h: any) => h.task.id)).toEqual(['app:test', 'app:lint']);
    });

    it('should report a cached failure as a failure, not a cache hit', async () => {
      const failing = createTask('app:lint');
      const orchestrator = createOrchestrator(new Map());

      const results = await orchestrator.finalizeCacheHits([
        {
          task: failing,
          cachedResult: { code: 1, terminalOutput: 'boom', remote: false },
        },
      ]);

      expect(results).toHaveLength(1);
      expect(results[0].status).toBe('failure');
      expect(results[0].code).toBe(1);
      // The cached failure output is still surfaced to the user.
      expect(
        orchestrator.options.lifeCycle.printTaskTerminalOutput
      ).toHaveBeenCalledWith(failing, 'failure', 'boom');
    });
  });

  describe('outputs tracking', () => {
    const files = [{ path: 'dist/app/main.js', stamp: '1:2' }];

    function createOrchestrator() {
      const orchestrator: any = Object.create(TaskOrchestrator.prototype);
      // Object.create bypasses field initializers.
      orchestrator.tasksWithPersistedOutput = new Set<string>();
      orchestrator.copiedOutputFiles = new Map();
      orchestrator.stopRequested = false;
      orchestrator.cache = {
        put: vi.fn(async () => files),
        copyFilesFromCache: vi.fn(async () => files),
        recordTerminalOutputs: vi.fn(),
      };
      orchestrator.options = {
        lifeCycle: { printTaskTerminalOutput: vi.fn() },
      };
      orchestrator.recordOutputsHashBatch = vi.fn();
      orchestrator.complete = vi.fn();
      orchestrator.scheduleNextTasksAndReleaseThreads = vi.fn();
      return orchestrator;
    }

    const task = {
      id: 'app:build',
      target: { project: 'app', target: 'build' },
      overrides: {},
      outputs: ['dist/app'],
      projectRoot: 'app',
      cache: true,
      parallelism: true,
      hash: 'app-build-hash',
    } as Task;

    it('records outputs after caching them, with the files the cache wrote', async () => {
      const orchestrator = createOrchestrator();

      await orchestrator.postRunSteps(
        [{ task, status: 'success', terminalOutput: 'ok' }],
        true,
        0
      );

      expect(orchestrator.recordOutputsHashBatch).toHaveBeenCalledWith([
        { outputs: task.outputs, hash: task.hash, files },
      ]);
      expect(orchestrator.cache.put.mock.invocationCallOrder[0]).toBeLessThan(
        orchestrator.recordOutputsHashBatch.mock.invocationCallOrder[0]
      );
      expect(orchestrator.copiedOutputFiles.size).toBe(0);
    });

    it('records restored outputs with the files the restore wrote', async () => {
      const orchestrator = createOrchestrator();
      orchestrator.shouldCopyOutputsFromCacheBatch = vi.fn(
        async () => new Map([[task.hash, true]])
      );

      const results = await orchestrator.finalizeCacheHits([
        { task, cachedResult: { code: 0, terminalOutput: '', remote: false } },
      ]);
      await orchestrator.postRunSteps(results, false, 0);

      expect(orchestrator.recordOutputsHashBatch).toHaveBeenCalledWith([
        { outputs: task.outputs, hash: task.hash, files },
      ]);
    });
  });

  describe('cache miss memoization', () => {
    const originalCacheFailures = process.env.NX_CACHE_FAILURES;

    afterEach(() => {
      if (originalCacheFailures === undefined) {
        delete process.env.NX_CACHE_FAILURES;
      } else {
        process.env.NX_CACHE_FAILURES = originalCacheFailures;
      }
    });

    function createTask(id: string): Task {
      const [project, target] = id.split(':');
      return {
        id,
        target: { project, target },
        overrides: {},
        outputs: [],
        projectRoot: project,
        cache: true,
        parallelism: true,
        hash: `${id}-hash`,
      } as Task;
    }

    function createOrchestrator(batchResults: Map<string, any>) {
      const orchestrator: any = Object.create(TaskOrchestrator.prototype);
      orchestrator.cache = {
        getBatch: vi.fn(async () => batchResults),
      };
      orchestrator.cacheMissedHashes = new Set();
      return orchestrator;
    }

    it('should not re-query hashes already confirmed as misses', async () => {
      const task = createTask('app:build');
      const orchestrator = createOrchestrator(new Map());

      expect(await orchestrator.fetchCacheHits([task])).toEqual([]);
      expect(await orchestrator.fetchCacheHits([task])).toEqual([]);

      expect(orchestrator.cache.getBatch).toHaveBeenCalledTimes(1);
    });

    it('should only query hashes not yet confirmed as misses', async () => {
      const hit = createTask('app:test');
      const miss = createTask('app:build');
      const orchestrator = createOrchestrator(
        new Map([[hit.hash, { code: 0, terminalOutput: 'ok', remote: false }]])
      );

      const firstHits = await orchestrator.fetchCacheHits([hit, miss]);
      expect(firstHits.map((h: any) => h.task.id)).toEqual(['app:test']);

      const secondHits = await orchestrator.fetchCacheHits([hit, miss]);
      expect(secondHits.map((h: any) => h.task.id)).toEqual(['app:test']);
      expect(orchestrator.cache.getBatch).toHaveBeenLastCalledWith([hit]);
    });

    it('should memoize cached failures as misses when they are not replayable', async () => {
      const failing = createTask('app:lint');
      const orchestrator = createOrchestrator(
        new Map([
          [failing.hash, { code: 1, terminalOutput: 'boom', remote: false }],
        ])
      );
      delete process.env.NX_CACHE_FAILURES;

      await orchestrator.fetchCacheHits([failing]);
      await orchestrator.fetchCacheHits([failing]);

      expect(orchestrator.cache.getBatch).toHaveBeenCalledTimes(1);
    });

    it('should not memoize replayable cached failures when NX_CACHE_FAILURES is enabled', async () => {
      const failing = createTask('app:lint');
      const orchestrator = createOrchestrator(
        new Map([
          [failing.hash, { code: 1, terminalOutput: 'boom', remote: false }],
        ])
      );
      process.env.NX_CACHE_FAILURES = 'true';

      const hits = await orchestrator.fetchCacheHits([failing]);

      expect(hits.map((h: any) => h.task.id)).toEqual(['app:lint']);
      expect(orchestrator.cacheMissedHashes.has(failing.hash)).toBe(false);
    });

    it('should re-query a task after it is re-hashed to a new hash', async () => {
      const task = createTask('app:build');
      const orchestrator = createOrchestrator(new Map());

      await orchestrator.fetchCacheHits([task]);
      task.hash = 'app:build-rehash';
      await orchestrator.fetchCacheHits([task]);

      expect(orchestrator.cache.getBatch).toHaveBeenCalledTimes(2);
      expect(orchestrator.cache.getBatch).toHaveBeenLastCalledWith([task]);
    });

    it('should skip bulk resolution entirely when every scheduled task is a known miss', async () => {
      const task = createTask('app:build');
      const orchestrator = createOrchestrator(new Map());
      orchestrator.taskGraph = { tasks: { 'app:build': task } };
      orchestrator.tasksSchedule = {
        getAllScheduledTasks: () => ({ scheduledTasks: ['app:build'] }),
      };
      orchestrator.processedTasks = new Map();
      orchestrator.groups = [];
      orchestrator.options = {
        parallel: 3,
        lifeCycle: { scheduleTask: vi.fn() },
      };

      expect(await orchestrator.resolveCachedTasksBulk()).toBe(false);
      expect(orchestrator.cache.getBatch).toHaveBeenCalledTimes(1);

      expect(await orchestrator.resolveCachedTasksBulk()).toBe(false);
      expect(orchestrator.cache.getBatch).toHaveBeenCalledTimes(1);
    });
  });

  describe('terminal output persistence', () => {
    let terminalOutputsDir: string;
    let originalCacheFailures: string | undefined;

    beforeEach(() => {
      terminalOutputsDir = mkdtempSync(join(tmpdir(), 'nx-terminal-outputs-'));
      // These tests assert that a FAILED task is not cached, which is only true
      // while `NX_CACHE_FAILURES` is off - `shouldCacheTaskResult` returns true
      // for any code when it is set. Reading it from the ambient environment
      // makes the outcome depend on whatever else ran first: this suite passes
      // locally and fails in CI, where something sets it. State it here rather
      // than inherit it.
      originalCacheFailures = process.env.NX_CACHE_FAILURES;
      delete process.env.NX_CACHE_FAILURES;
    });

    afterEach(() => {
      rmSync(terminalOutputsDir, { recursive: true, force: true });
      if (originalCacheFailures === undefined) {
        delete process.env.NX_CACHE_FAILURES;
      } else {
        process.env.NX_CACHE_FAILURES = originalCacheFailures;
      }
    });

    function makeTask(id: string, overrides: Partial<Task> = {}): Task {
      const [project, target] = id.split(':');
      return {
        id,
        target: { project, target },
        overrides: {},
        outputs: [],
        projectRoot: project,
        cache: true,
        parallelism: true,
        hash: `${id}-hash`,
        ...overrides,
      } as Task;
    }

    function createOrchestrator() {
      const orchestrator: any = Object.create(TaskOrchestrator.prototype);
      // Object.create bypasses field initializers.
      orchestrator.tasksWithPersistedOutput = new Set<string>();
      orchestrator.copiedOutputFiles = new Map();
      orchestrator.stopRequested = false;
      orchestrator.cache = {
        temporaryOutputPath: (task: Task) =>
          join(terminalOutputsDir, task.hash),
        put: vi.fn(async (task: Task, terminalOutput: string) => {
          // The real cache writes the same file this backstop targets.
          writeFileSync(join(terminalOutputsDir, task.hash), terminalOutput);
        }),
        recordTerminalOutputs: vi.fn(),
      };
      orchestrator.recordOutputsHashBatch = vi.fn();
      orchestrator.complete = vi.fn();
      orchestrator.scheduleNextTasksAndReleaseThreads = vi.fn();
      return orchestrator;
    }

    function readOutput(task: Task): string | null {
      const path = join(terminalOutputsDir, task.hash);
      return existsSync(path) ? readFileSync(path, 'utf-8') : null;
    }

    it('writes the terminal output of an uncacheable task', async () => {
      const orchestrator = createOrchestrator();
      const task = makeTask('app:build', { cache: false });

      await orchestrator.postRunSteps(
        [{ task, status: 'success', terminalOutput: 'batch body' }],
        true,
        0
      );

      expect(readOutput(task)).toBe('batch body');
      expect(orchestrator.cache.put).not.toHaveBeenCalled();
    });

    it('writes the terminal output of a failed cacheable task', async () => {
      const orchestrator = createOrchestrator();
      const task = makeTask('app:test');

      await orchestrator.postRunSteps(
        [{ task, status: 'failure', terminalOutput: 'assertion failed' }],
        true,
        0
      );

      // Failures aren't cached (without NX_CACHE_FAILURES), so the cache would
      // never have written this one.
      expect(orchestrator.cache.put).not.toHaveBeenCalled();
      expect(readOutput(task)).toBe('assertion failed');
    });

    it('writes the terminal output of a stopped task', async () => {
      const orchestrator = createOrchestrator();
      const task = makeTask('app:build');

      await orchestrator.postRunSteps(
        [{ task, status: 'stopped', terminalOutput: 'partial output' }],
        true,
        0
      );

      expect(readOutput(task)).toBe('partial output');
    });

    it('leaves the write to the cache when the task is cached', async () => {
      const orchestrator = createOrchestrator();
      const task = makeTask('app:build');
      const writes: string[] = [];
      orchestrator.cache.put = vi.fn(
        async (t: Task, terminalOutput: string) => {
          writes.push(terminalOutput);
          writeFileSync(join(terminalOutputsDir, t.hash), terminalOutput);
        }
      );

      await orchestrator.postRunSteps(
        [{ task, status: 'success', terminalOutput: 'cached body' }],
        true,
        0
      );

      // Written once, by the cache — not twice.
      expect(writes).toEqual(['cached body']);
      expect(readOutput(task)).toBe('cached body');
      expect(orchestrator.tasksWithPersistedOutput.has(task.id)).toBe(false);
    });

    it('does not rewrite output a runner already persisted', async () => {
      const orchestrator = createOrchestrator();
      const task = makeTask('app:build', { cache: false });
      // The runner wrote the real PTY bytes when the process exited.
      writeFileSync(join(terminalOutputsDir, task.hash), 'from the runner');
      orchestrator.tasksWithPersistedOutput.add(task.id);

      await orchestrator.postRunSteps(
        [{ task, status: 'success', terminalOutput: 'from the result' }],
        true,
        0
      );

      expect(readOutput(task)).toBe('from the runner');
    });

    it('does not rewrite output replayed from the cache', async () => {
      const orchestrator = createOrchestrator();
      const local = makeTask('app:build');
      const remote = makeTask('app:test');

      await orchestrator.postRunSteps(
        [
          { task: local, status: 'local-cache', terminalOutput: 'replayed' },
          { task: remote, status: 'remote-cache', terminalOutput: 'replayed' },
        ],
        false,
        0
      );

      // The replayed output was read from these very files.
      expect(readOutput(local)).toBeNull();
      expect(readOutput(remote)).toBeNull();
    });

    it('writes nothing for a skipped task', async () => {
      const orchestrator = createOrchestrator();
      const task = makeTask('app:build', { cache: false });

      await orchestrator.postRunSteps(
        [{ task, status: 'skipped', terminalOutput: '' }],
        true,
        0
      );

      expect(readOutput(task)).toBeNull();
    });

    it('writes nothing when the result carries no terminal output', async () => {
      const orchestrator = createOrchestrator();
      const task = makeTask('app:build', { cache: false });

      await orchestrator.postRunSteps([{ task, status: 'success' }], true, 0);

      expect(readOutput(task)).toBeNull();
    });

    it('registers an uncacheable output with the cache so the GC can collect it', async () => {
      const orchestrator = createOrchestrator();
      const task = makeTask('app:build', { cache: false });

      await orchestrator.postRunSteps(
        [{ task, status: 'success', terminalOutput: 'batch body' }],
        true,
        0
      );

      expect(orchestrator.cache.recordTerminalOutputs).toHaveBeenCalledWith([
        { hash: task.hash, size: 'batch body'.length },
      ]);
    });

    it('registers output a runner wrote, which the GC cannot see either', async () => {
      const orchestrator = createOrchestrator();
      const task = makeTask('app:build', { cache: false });
      writeFileSync(join(terminalOutputsDir, task.hash), 'from the runner');
      orchestrator.tasksWithPersistedOutput.add(task.id);

      await orchestrator.postRunSteps(
        [{ task, status: 'success', terminalOutput: 'from the runner' }],
        true,
        0
      );

      // Skipping the write must not skip the bookkeeping.
      expect(orchestrator.cache.recordTerminalOutputs).toHaveBeenCalledWith([
        { hash: task.hash, size: 'from the runner'.length },
      ]);
    });

    it('does not register output the cache recorded itself', async () => {
      const orchestrator = createOrchestrator();
      const task = makeTask('app:build');

      await orchestrator.postRunSteps(
        [{ task, status: 'success', terminalOutput: 'cached body' }],
        true,
        0
      );

      expect(orchestrator.cache.put).toHaveBeenCalled();
      expect(orchestrator.cache.recordTerminalOutputs).not.toHaveBeenCalled();
    });

    it('does not register output replayed from the cache', async () => {
      const orchestrator = createOrchestrator();
      const task = makeTask('app:build');

      await orchestrator.postRunSteps(
        [{ task, status: 'local-cache', terminalOutput: 'replayed' }],
        false,
        0
      );

      // That hash is already recorded — it is what the replay read.
      expect(orchestrator.cache.recordTerminalOutputs).not.toHaveBeenCalled();
    });

    it('registers a cacheable task run with --skip-nx-cache', async () => {
      const orchestrator = createOrchestrator();
      const task = makeTask('app:build');

      // shouldCache false is how --skip-nx-cache reaches postRunSteps: the
      // output lands on disk but no artifacts do.
      await orchestrator.postRunSteps(
        [{ task, status: 'success', terminalOutput: 'uncached body' }],
        false,
        0
      );

      expect(readOutput(task)).toBe('uncached body');
      expect(orchestrator.cache.put).not.toHaveBeenCalled();
      expect(orchestrator.cache.recordTerminalOutputs).toHaveBeenCalledWith([
        { hash: task.hash, size: 'uncached body'.length },
      ]);
    });

    it('writes every task of a batch that could not be cached', async () => {
      const orchestrator = createOrchestrator();
      const a = makeTask('a:build', { cache: false });
      const b = makeTask('b:build', { cache: false });

      await orchestrator.postRunSteps(
        [
          { task: a, status: 'success', terminalOutput: 'a body' },
          { task: b, status: 'failure', terminalOutput: 'b body' },
        ],
        true,
        0
      );

      expect(readOutput(a)).toBe('a body');
      expect(readOutput(b)).toBe('b body');
    });
  });

  describe('printGroupedBatchOutput', () => {
    // Restoring by assignment would set the string "undefined" for anything
    // that was unset, which is truthy - leaving isLogGroupingEnabled() true for
    // the rest of the worker. withEnvironmentVariables deletes properly.
    let restoreEnv: () => void;
    beforeEach(() => {
      // Put shouldGroupBatchOutput() into its folding state.
      const saved = {
        GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
        NX_SKIP_LOG_GROUPING: process.env.NX_SKIP_LOG_GROUPING,
        NX_STREAM_OUTPUT: process.env.NX_STREAM_OUTPUT,
      };
      process.env.GITHUB_ACTIONS = 'true';
      delete process.env.NX_SKIP_LOG_GROUPING;
      delete process.env.NX_STREAM_OUTPUT;
      restoreEnv = () => {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = value;
          }
        }
      };
    });

    afterEach(() => restoreEnv());

    function makeTask(id: string): Task {
      const [project, target] = id.split(':');
      return {
        id,
        target: { project, target },
        overrides: { __overrides_unparsed__: [] },
        outputs: [],
        parallelism: true,
      } as Partial<Task> as Task;
    }

    function createOrchestrator(
      args: { verbose?: boolean; outputStyle?: string } = {}
    ) {
      const orchestrator: any = Object.create(TaskOrchestrator.prototype);
      orchestrator.options = {
        lifeCycle: { printTaskTerminalOutput: vi.fn() },
        verbose: args.verbose,
      };
      // Mirrors the real construction: the style is its own constructor
      // argument, sourced from `nxArgs`, while `options` is the merged runner
      // options object. Putting the style in `options` here would let a read of
      // the wrong one pass.
      // Mirrors the two constructor fields: what the user named, and what the
      // run renders with. A fixture that set only one would let a read of the
      // wrong field pass.
      orchestrator.specifiedOutputStyle = args.outputStyle;
      orchestrator.resolvedOutputStyle =
        args.outputStyle ?? 'static-failures-only';
      // Object.create bypasses field initializers.
      orchestrator.batchFoldRenders = new Map();
      return orchestrator;
    }

    function captureStdout(cb: () => void): string {
      const original = process.stdout.write;
      let out = '';
      process.stdout.write = ((chunk: any) => {
        out += chunk;
        return true;
      }) as any;
      try {
        cb();
      } finally {
        process.stdout.write = original;
      }
      return stripVTControlCharacters(out);
    }

    const BATCH = {
      id: '@nx/js:tsc 1',
      executorName: '@nx/js:tsc',
      taskGraph: {},
    };

    /** The batch's captured worker log, which only a full-output run renders. */
    let capturedOutputDir: string;
    beforeEach(() => {
      capturedOutputDir = mkdtempSync(join(tmpdir(), 'nx-batch-output-'));
    });
    afterEach(() => {
      rmSync(capturedOutputDir, { recursive: true, force: true });
    });
    function capturedOutputFile(contents: string): string {
      const path = join(capturedOutputDir, `captured-${contents.length}.log`);
      writeFileSync(path, contents);
      return path;
    }

    it('copies a fold body larger than one read buffer without corrupting it', () => {
      const orchestrator = createOrchestrator({ outputStyle: 'static' });
      const a = makeTask('a:build');
      // Well past the 64 KB read buffer, and distinguishable per line so a
      // reordered or duplicated chunk cannot hash the same.
      const body =
        Array.from({ length: 40000 }, (_, i) =>
          `line ${i}`.padEnd(31, '.')
        ).join('\n') + '\n';

      // A backed-up pipe holds each Buffer it was handed and reads it later.
      // Concatenating on write would copy, and hide the bug being tested.
      const original = process.stdout.write;
      const queued: Buffer[] = [];
      process.stdout.write = ((chunk: any) => {
        queued.push(
          Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
        );
        return true;
      }) as any;
      try {
        orchestrator.printGroupedBatchOutput(
          BATCH,
          [{ task: a, status: 'success', code: 0, terminalOutput: '' }],
          capturedOutputFile(body)
        );
      } finally {
        process.stdout.write = original;
      }

      expect(Buffer.concat(queued).toString()).toContain(body);
    });

    it('renders a batch that reported results from each task, never as a batch fold', async () => {
      const orchestrator = createOrchestrator();
      const a = makeTask('a:build');
      const b = makeTask('b:build');
      const taskResults = [
        { task: a, status: 'success', code: 0, terminalOutput: 'a body' },
        { task: b, status: 'local-cache', code: 0, terminalOutput: 'b body' },
      ];

      const out = await captureStdout(() =>
        orchestrator.printGroupedBatchOutput(BATCH, taskResults, undefined)
      );

      const print = orchestrator.options.lifeCycle.printTaskTerminalOutput;
      expect(print).toHaveBeenCalledTimes(2);
      expect(print).toHaveBeenCalledWith(a, 'success', 'a body');
      expect(print).toHaveBeenCalledWith(b, 'local-cache', 'b body');
      expect(out).not.toContain('batch @nx/js:tsc');
    });

    it('renders a FAILED batch per task when nothing was captured', async () => {
      const orchestrator = createOrchestrator();
      const a = makeTask('a:build');
      const b = makeTask('b:build');
      const taskResults = [
        { task: a, status: 'success', code: 0, terminalOutput: 'a body' },
        { task: b, status: 'failure', code: 1, terminalOutput: 'b failed' },
      ];

      const out = await captureStdout(() =>
        orchestrator.printGroupedBatchOutput(BATCH, taskResults, undefined)
      );

      // With no captured log there is nothing a fold could add, so each task
      // renders itself. This is the no-capture case only - see the test below
      // for what happens when the worker did leave a log behind.
      const print = orchestrator.options.lifeCycle.printTaskTerminalOutput;
      expect(print).toHaveBeenCalledWith(b, 'failure', 'b failed');
      expect(print).toHaveBeenCalledWith(a, 'success', 'a body');
      expect(out).not.toContain('batch @nx/js:tsc');
    });

    it.each([['failure'], ['stopped']])(
      'folds a batch with a %s task on the failures-only default, so a diagnostic no task claimed survives',
      async (badStatus) => {
        const orchestrator = createOrchestrator();
        const a = makeTask('a:build');
        const b = makeTask('b:build');
        const taskResults = [
          { task: a, status: 'success', code: 0, terminalOutput: 'a body' },
          {
            task: b,
            status: badStatus,
            code: 1,
            terminalOutput: 'Error: gradlew batch failed',
          },
        ];

        const out = await captureStdout(() =>
          orchestrator.printGroupedBatchOutput(
            BATCH,
            taskResults,
            capturedOutputFile(
              'FAILURE: Could not determine java version\ncompile error detail'
            )
          )
        );

        // `@nx/maven` and `@nx/gradle` catch their own crash and backfill task
        // results, so the batch resolves and reaches this path. The bytes that
        // explain the failure are the ones they attributed to no task - a
        // config-phase error, an exit-code dump - and they exist only in the
        // captured log. Rendering per task here would delete the only copy.
        expect(out).toContain('FAILURE: Could not determine java version');
        expect(out).toContain('compile error detail');
        expect(out).toContain('batch @nx/js:tsc 1');
        // The fold carries what no task claimed; the per-task blocks carry the
        // attribution, and for some plugins output that is in no other place.
        const print = orchestrator.options.lifeCycle.printTaskTerminalOutput;
        expect(print).toHaveBeenCalledWith(a, 'success', 'a body');
        expect(print).toHaveBeenCalledWith(
          b,
          badStatus,
          'Error: gradlew batch failed'
        );
      }
    );

    it('never folds under --output-style=summary, even when a task failed', async () => {
      const orchestrator = createOrchestrator({ outputStyle: 'summary' });
      const a = makeTask('a:build');
      const b = makeTask('b:build');
      const taskResults = [
        { task: a, status: 'success', code: 0, terminalOutput: 'a body' },
        { task: b, status: 'failure', code: 1, terminalOutput: 'b failed' },
      ];

      const out = await captureStdout(() =>
        orchestrator.printGroupedBatchOutput(
          BATCH,
          taskResults,
          capturedOutputFile('the entire gradle build log')
        )
      );

      // summary addresses logs by path rather than printing them. The fold
      // bypasses the life cycle and writes to `output` directly, so without an
      // explicit check it would dump the whole worker log into exactly the run
      // that asked not to see it.
      expect(out).not.toContain('the entire gradle build log');
      expect(out).not.toContain('batch @nx/js:tsc');
      // The tasks still report themselves - the summary life cycle is what
      // turns that into a path.
      expect(
        orchestrator.options.lifeCycle.printTaskTerminalOutput
      ).toHaveBeenCalledWith(b, 'failure', 'b failed');
    });

    it('still collapses an all-green batch on the default, captured log or not', async () => {
      const orchestrator = createOrchestrator();
      const a = makeTask('a:build');
      const taskResults = [
        { task: a, status: 'success', code: 0, terminalOutput: 'a body' },
      ];

      const out = await captureStdout(() =>
        orchestrator.printGroupedBatchOutput(
          BATCH,
          taskResults,
          capturedOutputFile('noisy build chatter nobody asked for')
        )
      );

      // Folding on failure must not become folding always - the whole point of
      // the default is that a green batch stays quiet.
      expect(out).not.toContain('noisy build chatter nobody asked for');
      expect(out).not.toContain('batch @nx/js:tsc');
      expect(
        orchestrator.options.lifeCycle.printTaskTerminalOutput
      ).toHaveBeenCalledWith(a, 'success', 'a body');
    });

    it.each([
      ['--output-style=static', { outputStyle: 'static' }],
      ['--verbose', { verbose: true }],
    ])(
      'renders the whole batch log as one fold under %s',
      async (_name, args) => {
        const orchestrator = createOrchestrator(args);
        const a = makeTask('a:build');
        const taskResults = [
          { task: a, status: 'success', code: 0, terminalOutput: 'a body' },
        ];

        const out = await captureStdout(() =>
          orchestrator.printGroupedBatchOutput(
            BATCH,
            taskResults,
            capturedOutputFile('runner summary no task claimed')
          )
        );

        // A full-output run wants everything the batch emitted, including the
        // bytes no task attributed to itself.
        expect(out).toContain('runner summary no task claimed');
        expect(out).toContain('batch @nx/js:tsc 1');
        // And the tasks still render themselves. Letting the fold stand in for
        // them drops anything a plugin reports without writing to stdio.
        expect(
          orchestrator.options.lifeCycle.printTaskTerminalOutput
        ).toHaveBeenCalledWith(a, 'success', 'a body');
        // Nothing to redirect to when every task prints its own block.
        expect(out).not.toContain('output in "batch @nx/js:tsc 1" above');
      }
    );

    it('skips tasks that never dispatched', async () => {
      const orchestrator = createOrchestrator();
      const a = makeTask('a:build');
      const taskResults = [
        { task: a, status: 'skipped', code: 1, terminalOutput: '' },
      ];

      await captureStdout(() =>
        orchestrator.printGroupedBatchOutput(BATCH, taskResults, undefined)
      );

      expect(
        orchestrator.options.lifeCycle.printTaskTerminalOutput
      ).not.toHaveBeenCalled();
    });

    it('folds a batch whose worker reached none of its tasks, so the error that stopped it survives', async () => {
      const orchestrator = createOrchestrator();
      const taskResults = ['a:build', 'b:build'].map((id) => ({
        task: makeTask(id),
        status: 'skipped',
        code: 1,
        terminalOutput: '',
      }));

      const out = await captureStdout(() =>
        orchestrator.printGroupedBatchOutput(
          BATCH,
          taskResults,
          capturedOutputFile(
            "FAILURE: A problem occurred configuring project ':shared'."
          )
        )
      );

      // `@nx/gradle` reports every task it never reached as skipped, so no
      // task carries the error that stopped the build
      expect(out).toContain(
        "A problem occurred configuring project ':shared'."
      );
      expect(out).toContain('::group::⏩ > batch @nx/js:tsc 1');
    });
  });

  describe('runBatch failure folds', () => {
    // Restoring by assignment would set the string "undefined" for anything
    // that was unset, which is truthy - leaving isLogGroupingEnabled() true for
    // the rest of the worker. withEnvironmentVariables deletes properly.
    let restoreEnv: () => void;
    beforeEach(() => {
      // Put shouldGroupBatchOutput() into its folding state.
      const saved = {
        GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
        NX_SKIP_LOG_GROUPING: process.env.NX_SKIP_LOG_GROUPING,
        NX_STREAM_OUTPUT: process.env.NX_STREAM_OUTPUT,
      };
      process.env.GITHUB_ACTIONS = 'true';
      delete process.env.NX_SKIP_LOG_GROUPING;
      delete process.env.NX_STREAM_OUTPUT;
      restoreEnv = () => {
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) {
            delete process.env[key];
          } else {
            process.env[key] = value;
          }
        }
      };
    });

    afterEach(() => restoreEnv());

    const EXIT_ERROR = '"@nx/gradle:batch" exited unexpectedly with code: 137';

    let capturedOutputDir: string;
    beforeEach(() => {
      capturedOutputDir = mkdtempSync(join(tmpdir(), 'nx-batch-runbatch-'));
    });
    afterEach(() => {
      rmSync(capturedOutputDir, { recursive: true, force: true });
    });

    function capturedPath(contents: string): string {
      const path = join(capturedOutputDir, 'captured.log');
      writeFileSync(path, contents);
      return path;
    }

    function createOrchestrator(captured: string, stopRequested: boolean) {
      const orchestrator: any = Object.create(TaskOrchestrator.prototype);
      orchestrator.options = {
        lifeCycle: {
          printTaskTerminalOutput: vi.fn(),
          appendTaskOutput: vi.fn(),
          setTaskStatus: vi.fn(),
          batchOutputAvailable: vi.fn(),
        },
      };
      // Object.create bypasses field initializers.
      orchestrator.batchFoldRenders = new Map();
      orchestrator.stopRequested = stopRequested;
      orchestrator.projectGraph = {} as ProjectGraph;
      orchestrator.taskGraph = {
        tasks: {
          'a:build': {
            id: 'a:build',
            target: { project: 'a', target: 'build' },
            overrides: { __overrides_unparsed__: [] },
            outputs: [],
            parallelism: true,
          } as Partial<Task> as Task,
        },
      } as Partial<TaskGraph> as TaskGraph;
      orchestrator.fullTaskGraph = orchestrator.taskGraph;
      // Read through a mutable field so a single orchestrator can render two
      // batches with different bodies - which is what makes the fold-count map
      // key load-bearing in `labels each fold with the batch it came from`.
      orchestrator.capturedForTest = captured;
      // Observable so a test can pin whether the log survived the run: the
      // `finally` skips the discard for a worker whose log was announced, and
      // that guard is the only thing keeping the file on disk for the sweep.
      orchestrator.discardedForTest = vi.fn();
      orchestrator.forkedProcessTaskRunner = {
        forkProcessForBatch: vi.fn().mockResolvedValue({
          onOutput: vi.fn(),
          onTaskResults: vi.fn(),
          getResults: vi.fn().mockRejectedValue(new Error(EXIT_ERROR)),
          getCapturedOutputPath: () =>
            orchestrator.capturedForTest
              ? capturedPath(orchestrator.capturedForTest)
              : undefined,
          flushCapturedOutput: async () => {},
          discardCapturedOutput: orchestrator.discardedForTest,
        }),
      };
      return orchestrator;
    }

    async function captureStdout(cb: () => Promise<unknown>): Promise<string> {
      const original = process.stdout.write;
      let out = '';
      process.stdout.write = ((chunk: any) => {
        out += chunk;
        return true;
      }) as any;
      try {
        await cb();
      } finally {
        process.stdout.write = original;
      }
      return stripVTControlCharacters(out);
    }

    const batch = {
      id: '@nx/gradle:batch 1',
      executorName: '@nx/gradle:batch',
      taskGraph: { tasks: { 'a:build': {} } },
    };

    // Drives the RESULTS path rather than the crash path: the worker reported
    // results, so `getResults` resolves. Without the handoff in `runBatch` the
    // captured file is read by nobody here and unlinked on the way out, and a
    // unit test of the handoff alone still passes.
    it.each([
      [
        'summary',
        'failed',
        { success: false, terminalOutput: 'a failed' },
        'failure',
      ],
      [
        'summary',
        'was never reached',
        { success: false, status: 'skipped', terminalOutput: '' },
        'skipped',
      ],
      [
        'tui',
        'was never reached',
        { success: false, status: 'skipped', terminalOutput: '' },
        'skipped',
      ],
    ])(
      "surfaces a reporting batch's worker log under %s when a task %s",
      async (outputStyle, _, result, status) => {
        const orchestrator = createOrchestrator(
          'gradlew: OutOfMemoryError in the daemon',
          false
        );
        orchestrator.resolvedOutputStyle = outputStyle;
        if (outputStyle === 'tui') {
          orchestrator.tuiEnabled = true;
          delete process.env.GITHUB_ACTIONS;
        }
        orchestrator.taskGraph.tasks['a:build'].hash = 'hash-a';
        orchestrator.forkedProcessTaskRunner.forkProcessForBatch = vi
          .fn()
          .mockResolvedValue({
            onOutput: vi.fn(),
            onTaskResults: vi.fn(),
            getResults: vi.fn().mockResolvedValue({ 'a:build': result }),
            getCapturedOutputPath: () =>
              capturedPath('gradlew: OutOfMemoryError in the daemon'),
            flushCapturedOutput: async () => {},
            discardCapturedOutput: () => {},
          });

        const results: any = await orchestrator.runBatch(batch, {}, 0);

        // Neither style writes the worker's output to the terminal, so the
        // batch process captures it to the file
        expect(
          orchestrator.forkedProcessTaskRunner.forkProcessForBatch.mock
            .calls[0][4]
        ).toBe(false);
        // The log is addressed, not copied: one worker means one log, and it
        // explains the batch rather than any single task.
        expect(
          orchestrator.options.lifeCycle.batchOutputAvailable
        ).toHaveBeenCalledWith(
          batch.id,
          capturedPath('gradlew: OutOfMemoryError in the daemon')
        );
        expect(results[0].status).toEqual(status);
        expect(results[0].terminalOutput).toEqual(result.terminalOutput);
        expect(results[0].terminalOutput).not.toContain('OutOfMemoryError');
      }
    );

    // The fold tests above all run under grouping, where the handoff is a no-op,
    // so none of them notice if the crash path stops calling it. Under summary
    // the results are the only route the captured log has.
    it("carries a crashed batch's log in its results under summary", async () => {
      const orchestrator = createOrchestrator(
        'FAILURE: Could not resolve all dependencies',
        false
      );
      orchestrator.resolvedOutputStyle = 'summary';

      const results: any = await orchestrator.runBatch(batch, {}, 0);

      expect(
        orchestrator.options.lifeCycle.batchOutputAvailable
      ).toHaveBeenCalledWith(
        batch.id,
        capturedPath('FAILURE: Could not resolve all dependencies')
      );
      expect(results[0].status).toEqual('failure');
      // The task's own file holds the exit error; the worker log is addressed.
      expect(results[0].terminalOutput).toContain(EXIT_ERROR);
      expect(results[0].terminalOutput).not.toContain('Could not resolve');
    });

    it('keeps an announced batch log rather than unlinking it', async () => {
      const orchestrator = createOrchestrator(
        'FAILURE: Could not resolve all dependencies',
        false
      );
      orchestrator.resolvedOutputStyle = 'summary';

      await orchestrator.runBatch(batch, {}, 0);

      // Announced, so the file has to outlive the run - the sweep collects it
      // later. Discarding here would unlink the only copy the moment the
      // summary printed its path.
      expect(
        orchestrator.options.lifeCycle.batchOutputAvailable
      ).toHaveBeenCalled();
      expect(orchestrator.discardedForTest).not.toHaveBeenCalled();
    });

    it("discards a green wave's log after an earlier wave's log was announced", async () => {
      const orchestrator = createOrchestrator(
        'FAILURE: Could not resolve all dependencies',
        false
      );
      orchestrator.resolvedOutputStyle = 'summary';
      await orchestrator.runBatch(batch, {}, 0);

      // A batch that reports a strict subset of its tasks re-runs the rest
      // under the same id, in a new worker with its own log.
      const discardSecondWave = vi.fn();
      orchestrator.forkedProcessTaskRunner.forkProcessForBatch = vi
        .fn()
        .mockResolvedValue({
          onOutput: vi.fn(),
          onTaskResults: vi.fn(),
          getResults: vi.fn().mockResolvedValue({
            'a:build': { success: true, terminalOutput: '' },
          }),
          getCapturedOutputPath: () => capturedPath('BUILD SUCCESSFUL'),
          flushCapturedOutput: async () => {},
          discardCapturedOutput: discardSecondWave,
        });
      await orchestrator.runBatch(batch, {}, 0);

      expect(orchestrator.discardedForTest).not.toHaveBeenCalled();
      expect(discardSecondWave).toHaveBeenCalled();
    });

    it('discards a batch log nobody was told about', async () => {
      const orchestrator = createOrchestrator('noisy but harmless', false);
      // A printing style never announces, so nothing will ever read this file.
      orchestrator.resolvedOutputStyle = 'static';

      await orchestrator.runBatch(batch, {}, 0);

      expect(orchestrator.discardedForTest).toHaveBeenCalled();
    });

    it("surfaces a crashed batch's captured log alongside the exit error", async () => {
      const orchestrator = createOrchestrator(
        'FAILURE: Could not resolve all dependencies',
        false
      );

      const out = await captureStdout(() =>
        orchestrator.runBatch(batch, {}, 0)
      );

      expect(out).toContain('batch @nx/gradle:batch 1');
      expect(out).toContain('FAILURE: Could not resolve all dependencies');
      expect(out).toContain(EXIT_ERROR);
    });

    // The fold cannot carry it under summary, so the results are the only route
    // and the finally would otherwise unlink the only copy.
    it("carries a stopped batch's partial log in its results under summary", async () => {
      const orchestrator = createOrchestrator(
        'gradle: still resolving dependencies',
        true
      );
      orchestrator.resolvedOutputStyle = 'summary';

      const results: any = await orchestrator.runBatch(batch, {}, 0);

      // A stopped batch's partial log is the only record of what got through,
      // so it is still addressed - but no task's file is given a copy, which
      // previously left every non-holder holding only a pointer sentence.
      expect(
        orchestrator.options.lifeCycle.batchOutputAvailable
      ).toHaveBeenCalledWith(
        batch.id,
        capturedPath('gradle: still resolving dependencies')
      );
      expect(results[0].status).toEqual('stopped');
      expect(results[0].terminalOutput).toEqual('');
    });

    it("surfaces a stopped batch's captured log, without the exit error", async () => {
      const orchestrator = createOrchestrator(
        'gradle: still resolving dependencies',
        true
      );

      const out = await captureStdout(() =>
        orchestrator.runBatch(batch, {}, 0)
      );

      // The partial log is the only thing that shows where an interrupted
      // batch hung, and grouping means nothing streamed live.
      expect(out).toContain('batch @nx/gradle:batch 1');
      expect(out).toContain('gradle: still resolving dependencies');
      // The exit code just restates the cancellation.
      expect(out).not.toContain(EXIT_ERROR);
    });

    it('disambiguates two folds rendered for the same batch id', async () => {
      // A batch that reports a strict subset of its tasks is re-run under the
      // same id, so one id can render more than one fold.
      const orchestrator = createOrchestrator('first pass', false);

      const out = await captureStdout(async () => {
        await orchestrator.runBatch(batch, {}, 0);
        await orchestrator.runBatch(batch, {}, 0);
      });

      // Anchored on the redirect line, since a bare `batch @nx/gradle:batch 1`
      // is also a prefix of the second fold's label.
      expect(out).toContain('(output in "batch @nx/gradle:batch 1" above)');
      expect(out).toContain('batch @nx/gradle:batch 1:2');
      // Each task's redirect line has to name the fold it belongs to.
      expect(out).toContain('(output in "batch @nx/gradle:batch 1:2" above)');
    });

    it('labels each fold with the batch it came from', async () => {
      const second = { ...batch, id: '@nx/gradle:batch 2' };
      // One orchestrator, so both renders share the fold-count map. Two of them
      // would each start from an empty map and both count as the first render,
      // which passes whatever the map is keyed on - including the executor name
      // this test exists to rule out.
      const orchestrator = createOrchestrator('first crash', false);

      const out = await captureStdout(async () => {
        await orchestrator.runBatch(batch, {}, 0);
        orchestrator.capturedForTest = 'second crash';
        await orchestrator.runBatch(second, {}, 0);
      });

      // The same executor can crash more than once in a run, so the label has to
      // carry the batch's own id rather than a count of folds rendered.
      expect(out).toContain('batch @nx/gradle:batch 1');
      expect(out).toContain('batch @nx/gradle:batch 2');
      expect(out).toContain('first crash');
      expect(out).toContain('second crash');
      expect(out).toContain('(output in "batch @nx/gradle:batch 2" above)');
      // Keyed per executor instead, the second batch would render as a re-run
      // of the first.
      expect(out).not.toContain('batch @nx/gradle:batch 2:2');
    });
  });

  describe('task invocation tracking', () => {
    const task = {
      id: 'app:build',
      target: { project: 'app', target: 'build' },
      overrides: {},
    } as Task;

    function createOrchestrator(tracker: {
      registerTask: () => unknown;
      unregisterTask: () => void;
    }) {
      const orchestrator: any = Object.create(TaskOrchestrator.prototype);
      orchestrator.taskInvocationTracker = tracker;
      orchestrator.registeredInvocations = new Set();
      return orchestrator;
    }

    it('should not unregister an invocation whose registration failed', () => {
      const tracker = {
        registerTask: vi.fn(() => {
          throw new Error('database is locked');
        }),
        unregisterTask: vi.fn(() => {
          throw new Error('database is locked');
        }),
      };
      const orchestrator = createOrchestrator(tracker);

      orchestrator.detectTaskInvocationLoop(task);
      expect(() => orchestrator.releaseTaskInvocation(task)).not.toThrow();
      expect(tracker.unregisterTask).not.toHaveBeenCalled();
    });

    it('should not fail the task when unregistering throws', () => {
      const tracker = {
        registerTask: vi.fn(() => null),
        unregisterTask: vi.fn(() => {
          throw new Error('database is locked');
        }),
      };
      const orchestrator = createOrchestrator(tracker);

      orchestrator.detectTaskInvocationLoop(task);
      expect(() => orchestrator.releaseTaskInvocation(task)).not.toThrow();
      expect(tracker.unregisterTask).toHaveBeenCalledTimes(1);
      expect(orchestrator.registeredInvocations.size).toBe(0);
    });

    it('should complete a task whose database is unavailable from registration through completion', async () => {
      const unavailable = () => {
        throw new Error('database is locked');
      };
      const tracker = {
        registerTask: vi.fn(unavailable),
        unregisterTask: vi.fn(unavailable),
      };
      const orchestrator = createOrchestrator(tracker);
      orchestrator.completedTasks = new Map();
      orchestrator.tuiEnabled = false;
      orchestrator.tasksSchedule = { complete: vi.fn() };
      orchestrator.options = { lifeCycle: { endTasks: vi.fn(async () => {}) } };

      orchestrator.detectTaskInvocationLoop(task);
      await expect(
        orchestrator.completeTasks([{ task, status: 'success' }], 0)
      ).resolves.toBeUndefined();

      expect(orchestrator.completedTasks.get(task.id)).toBe('success');
      expect(tracker.unregisterTask).not.toHaveBeenCalled();
    });

    it('should complete a task that re-invokes itself with different overrides', async () => {
      // `app:build` running `nx run app:build --flag` terminates, so it has to
      // get through. The fake stands in for the native tracker's ancestor rows
      // and only rejects an exact repeat of (task id, overrides hash), which is
      // what the orchestrator must give it. Keyed on the task id alone, the
      // nested invocation would be rejected as a loop.
      const registered: { taskId: string; overridesHash: string }[] = [];
      const tracker = {
        registerTask: vi.fn(
          (_pid: number, taskId: string, overridesHash: string) => {
            const repeat = registered.some(
              (r) => r.taskId === taskId && r.overridesHash === overridesHash
            );
            if (repeat) {
              return [{ pid: 1, taskId }];
            }
            registered.push({ taskId, overridesHash });
            return null;
          }
        ),
        unregisterTask: vi.fn(),
      };
      const withFlag = { ...task, overrides: { flag: true } } as Task;

      const exit = vi
        .spyOn(process, 'exit')
        .mockImplementation((() => {}) as never);
      try {
        for (const invocation of [task, withFlag]) {
          const orchestrator = createOrchestrator(tracker);
          orchestrator.completedTasks = new Map();
          orchestrator.tuiEnabled = false;
          orchestrator.tasksSchedule = { complete: vi.fn() };
          orchestrator.options = {
            lifeCycle: { endTasks: vi.fn(async () => {}) },
          };

          orchestrator.detectTaskInvocationLoop(invocation);
          await orchestrator.completeTasks(
            [{ task: invocation, status: 'success' }],
            0
          );

          expect(orchestrator.completedTasks.get(invocation.id)).toBe(
            'success'
          );
        }

        expect(exit).not.toHaveBeenCalled();
      } finally {
        exit.mockRestore();
      }

      // Two invocations of one task id, told apart by their overrides.
      expect(
        new Set(tracker.registerTask.mock.calls.map((call) => call[2])).size
      ).toBe(2);
    });
  });

  describe('forked executors', () => {
    const forkTask = {
      id: 'app:build',
      target: { project: 'app', target: 'build' },
    } as Task;
    const agentTaskGraph = {
      tasks: { 'app:build': forkTask },
    } as unknown as TaskGraph;
    const fullTaskGraph = {
      tasks: { 'app:build': forkTask, 'lib:build': {} },
    } as unknown as TaskGraph;

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it.each([
      ['forkProcess', 'true'],
      ['forkProcessLegacy', 'false'],
    ])(
      'should hand %s the full task graph, not the subset this process schedules',
      async (forkMethod, nativeCommandRunner) => {
        vi.stubEnv('NX_NATIVE_COMMAND_RUNNER', nativeCommandRunner);
        const orchestrator: any = Object.create(TaskOrchestrator.prototype);
        orchestrator.taskGraph = agentTaskGraph;
        orchestrator.fullTaskGraph = fullTaskGraph;
        orchestrator.forkedProcessTaskRunner = { [forkMethod]: vi.fn() };

        await orchestrator.runTaskInForkedProcess(
          forkTask,
          {},
          false,
          '',
          false
        );

        expect(
          orchestrator.forkedProcessTaskRunner[forkMethod].mock.calls[0][1]
            .taskGraph
        ).toBe(fullTaskGraph);
      }
    );

    it.each([
      [
        'the initiating continuous task of a run-one',
        'app',
        'app:serve',
        false,
      ],
      ['a continuous dependency of a run-one', 'e2e', 'e2e:e2e', true],
      ['a continuous task in a run-many', null, 'app:serve', true],
    ])(
      'should set disablePseudoTerminal for %s with the TUI off',
      async (_, initiatingProject, initiatingTaskId, expected) => {
        vi.stubEnv('NX_NATIVE_COMMAND_RUNNER', 'true');
        const serve = {
          id: 'app:serve',
          target: { project: 'app', target: 'serve' },
          continuous: true,
        } as Task;
        const orchestrator: any = Object.create(TaskOrchestrator.prototype);
        orchestrator.tuiEnabled = false;
        orchestrator.initiatingProject = initiatingProject;
        orchestrator.initiatingTasks = [{ id: initiatingTaskId }];
        orchestrator.fullTaskGraph = fullTaskGraph;
        orchestrator.forkedProcessTaskRunner = { forkProcess: vi.fn() };

        await orchestrator.runTaskInForkedProcess(serve, {}, false, '', true);

        expect(
          orchestrator.forkedProcessTaskRunner.forkProcess.mock.calls[0][1]
            .disablePseudoTerminal
        ).toBe(expected);
      }
    );
  });

  describe('process listener lifecycle', () => {
    it('should remove on dispose() every process listener registered by setupSignalHandlers', async () => {
      const orchestrator: any = Object.create(TaskOrchestrator.prototype);
      orchestrator.signalHandlers = [];
      orchestrator.forkedProcessTaskRunner = {
        cleanup: vi.fn(async () => {}),
        removeProcessEventListeners: vi.fn(),
      };
      const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
      const before = Object.fromEntries(
        signals.map((s) => [s, process.listenerCount(s)])
      );

      orchestrator.setupSignalHandlers();
      for (const s of signals) {
        expect(process.listenerCount(s)).toBe(before[s] + 1);
      }

      await orchestrator.dispose();
      for (const s of signals) {
        expect(process.listenerCount(s)).toBe(before[s]);
      }
      expect(
        orchestrator.forkedProcessTaskRunner.removeProcessEventListeners
      ).toHaveBeenCalled();
    });

    it('should reap child processes before removing the last-resort exit handler', async () => {
      const orchestrator: any = Object.create(TaskOrchestrator.prototype);
      orchestrator.signalHandlers = [];
      const order: string[] = [];
      orchestrator.forkedProcessTaskRunner = {
        // A batch child can outlive its results message, so the exit
        // handler must stay registered until every child is reaped. The
        // push happens after a real async hop so that dropping the await
        // in dispose() flips the recorded order and fails this test.
        cleanup: vi.fn(async () => {
          await new Promise((r) => setImmediate(r));
          order.push('cleanup');
        }),
        removeProcessEventListeners: vi.fn(() => {
          order.push('removeProcessEventListeners');
        }),
      };

      await orchestrator.dispose();

      expect(order).toEqual(['cleanup', 'removeProcessEventListeners']);
    });

    it('should resolve waitForContinuousTaskExit even for an exit that already happened', async () => {
      const orchestrator: any = Object.create(TaskOrchestrator.prototype);
      const exitHandled = Promise.resolve();
      orchestrator.continuousTaskExitHandled = new Map([
        ['proj:serve', exitHandled],
      ]);

      // The creation-time promise is returned as-is; an unknown id (task
      // never started, or already fully handled) resolves immediately
      // rather than hanging disposal.
      expect(orchestrator.waitForContinuousTaskExit('proj:serve')).toBe(
        exitHandled
      );
      await orchestrator.waitForContinuousTaskExit('proj:unknown');
    });
  });

  describe('continuous task exit', () => {
    function createOrchestrator({
      initiating,
      neededBy = [],
    }: {
      initiating: boolean;
      neededBy?: string[];
    }) {
      const serve = {
        id: 'app:serve',
        target: { project: 'app', target: 'serve' },
        overrides: {},
        outputs: [],
        projectRoot: 'app',
        continuous: true,
      } as Task;
      const orchestrator: any = Object.create(TaskOrchestrator.prototype);
      orchestrator.initializingTaskIds = new Set(
        initiating ? ['app:serve'] : ['e2e:e2e']
      );
      orchestrator.taskGraph = {
        continuousDependencies: {
          'app:serve': [],
          'e2e:e2e': [{ id: 'app:serve', waitFor: 'started' }],
        },
      };
      orchestrator.tasksSchedule = {
        getIncompleteTasks: () => neededBy.map((id) => ({ id })),
      };
      orchestrator.stopRequested = false;
      orchestrator.cleanupPromise = null;
      orchestrator.readiness = new Map();
      orchestrator.readinessFailures = new Map();
      orchestrator.completedTasks = new Map();
      orchestrator.runningContinuousTasks = new Map([
        ['app:serve', { groupId: 1 }],
      ]);
      orchestrator.runningTasksService = { removeRunningTask: vi.fn() };
      orchestrator.complete = vi.fn(async (results: any[]) => {
        for (const { task, status } of results) {
          orchestrator.completedTasks.set(task.id, status);
        }
      });
      orchestrator.abortReadiness = vi.fn();
      orchestrator.releaseThreads = vi.fn();
      const exit = (code: number) =>
        orchestrator.handleContinuousTaskExit(code, serve, 1, true);
      const status = () => orchestrator.completedTasks.get('app:serve');
      return { orchestrator, exit, status };
    }

    let consoleError: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    });
    afterEach(() => consoleError.mockRestore());

    it('fails an initiating task that exits non-zero on its own', async () => {
      const { exit, status } = createOrchestrator({ initiating: true });

      await exit(1);

      expect(status()).toBe('failure');
      expect(consoleError).toHaveBeenCalledWith(
        'Task "app:serve" is continuous but exited with code 1'
      );
    });

    it('succeeds when an initiating task exits cleanly', async () => {
      const { exit, status } = createOrchestrator({ initiating: true });

      await exit(0);

      expect(status()).toBe('success');
    });

    it('does not fail an initiating task that exits non-zero once the run is stopping', async () => {
      const { orchestrator, exit, status } = createOrchestrator({
        initiating: true,
      });
      orchestrator.stopRequested = true;

      await exit(1);

      expect(status()).toBe('success');
    });

    it('does not fail a dependency nothing needs any more when it exits non-zero', async () => {
      const { exit, status } = createOrchestrator({ initiating: false });

      await exit(1);

      expect(status()).toBe('success');
    });

    it('fails a dependency that exits while a task still needs it', async () => {
      const { exit, status } = createOrchestrator({
        initiating: false,
        neededBy: ['e2e:e2e'],
      });

      await exit(0);

      expect(status()).toBe('failure');
    });
  });

  describe('continuous task readiness', () => {
    function createTask(id: string, continuous = false): Task {
      const [project, target] = id.split(':');
      return {
        id,
        target: { project, target },
        overrides: {},
        outputs: [],
        projectRoot: project,
        cache: false,
        parallelism: true,
        continuous,
      } as Task;
    }

    function createOrchestrator({
      readyWhen = { logMatches: 'listening' },
      flat = false,
      waitFor = 'ready',
    }: {
      readyWhen?: unknown;
      /** An agent's flat graph: the waiter alone, or the producer alone */
      flat?: boolean | 'producer';
      waitFor?: 'started' | 'ready';
    } = {}) {
      const serve = createTask('app:serve', true);
      const e2e = createTask('e2e:e2e');
      const fullTaskGraph: TaskGraph = {
        tasks: { 'app:serve': serve, 'e2e:e2e': e2e },
        dependencies: { 'app:serve': [], 'e2e:e2e': [] },
        continuousDependencies: {
          'app:serve': [],
          'e2e:e2e': [{ id: 'app:serve', waitFor }],
        },
        roots: ['app:serve', 'e2e:e2e'],
      };
      // An Nx Cloud agent worker runs one discrete task with a flat graph
      const taskGraph: TaskGraph =
        flat === 'producer'
          ? {
              tasks: { 'app:serve': serve },
              dependencies: { 'app:serve': [] },
              continuousDependencies: { 'app:serve': [] },
              roots: ['app:serve'],
            }
          : flat
            ? {
                tasks: { 'e2e:e2e': e2e },
                dependencies: { 'e2e:e2e': [] },
                continuousDependencies: { 'e2e:e2e': [] },
                roots: ['e2e:e2e'],
              }
            : fullTaskGraph;

      const orchestrator: any = Object.create(TaskOrchestrator.prototype);
      orchestrator.projectGraph = {
        nodes: {
          app: {
            name: 'app',
            type: 'app',
            data: {
              root: 'app',
              targets: {
                serve: {
                  continuous: true,
                  ...(readyWhen == null ? {} : { readyWhen }),
                },
              },
            },
          },
        },
      } as unknown as ProjectGraph;
      orchestrator.taskGraph = taskGraph;
      orchestrator.fullTaskGraph = fullTaskGraph;
      orchestrator.readiness = new Map();
      orchestrator.readinessFailures = new Map();
      orchestrator.readinessFailureReasons = new Map();
      orchestrator.readinessProbes = new Set();
      orchestrator.readyUrls = new Map();
      orchestrator.waitingLogged = new Set();
      const outputPath = join(mkdtempSync(join(tmpdir(), 'readiness-')), 'out');
      orchestrator.cache = {
        temporaryOutputPath: () => outputPath,
        recordTerminalOutputs: vi.fn(),
      };
      orchestrator.tasksSchedule = {
        markReady: vi.fn(),
        markReadinessFailed: vi.fn(),
        markReadinessPending: vi.fn(),
      };
      orchestrator.waitingForTasks = [];
      orchestrator.tuiEnabled = true;
      orchestrator.stopRequested = false;
      orchestrator.bailed = false;
      orchestrator.completedTasks = new Map();
      orchestrator.runningContinuousTasks = new Map([
        ['app:serve', { groupId: 1 }],
      ]);
      orchestrator.runningTasksService = {
        getTaskReadiness: vi.fn(() => null),
        setTaskReadiness: vi.fn(),
        addRunningTask: vi.fn(),
        removeRunningTask: vi.fn(),
      };
      orchestrator.options = {
        lifeCycle: {
          setTaskReadiness: vi.fn(),
          appendTaskOutput: vi.fn(),
        },
      };
      // Completion without the skip propagation
      orchestrator.complete = vi.fn(async (results: any[]) => {
        for (const { task, status } of results) {
          orchestrator.completedTasks.set(task.id, status);
        }
      });
      orchestrator.handleDiscreteWorkerFailure = vi.fn();
      orchestrator.preRunSteps = vi.fn();
      orchestrator.processedTasks = new Map([
        ['e2e:e2e', Promise.resolve(process.env)],
      ]);

      const outputListeners: ((chunk: string) => void)[] = [];
      const runningTask = {
        onOutput: (cb: (chunk: string) => void) => outputListeners.push(cb),
        kill: vi.fn(),
      };
      const emit = (chunk: string) =>
        outputListeners.forEach((cb) => cb(chunk));
      const settled = (promise: Promise<unknown>) =>
        Promise.race([
          promise.then(
            () => 'resolved',
            () => 'rejected'
          ),
          new Promise((r) => setTimeout(() => r('pending'), 20)),
        ]);

      return {
        orchestrator,
        serve,
        e2e,
        runningTask,
        emit,
        settled,
        outputPath,
      };
    }

    it('does not wait when the producer declares no readyWhen', async () => {
      const { orchestrator, e2e, settled } = createOrchestrator({
        readyWhen: null,
      });
      await expect(
        settled(orchestrator.waitForReadyDependencies(e2e))
      ).resolves.toBe('resolved');
    });

    it('waits until the probe of a producer this process owns passes', async () => {
      const { orchestrator, serve, e2e, runningTask, emit, settled } =
        createOrchestrator();
      const waiting = orchestrator.waitForReadyDependencies(e2e);
      await expect(settled(waiting)).resolves.toBe('pending');

      orchestrator.startReadinessProbe(
        serve,
        orchestrator.getReadyWhen(serve, {}),
        runningTask
      );
      await expect(settled(waiting)).resolves.toBe('pending');
      emit('server listening');
      await expect(settled(waiting)).resolves.toBe('resolved');
      expect(
        orchestrator.runningTasksService.setTaskReadiness
      ).toHaveBeenCalledWith('app:serve', 1, null);
      expect(
        orchestrator.options.lifeCycle.setTaskReadiness.mock.calls
      ).toEqual([
        ['app:serve', 0],
        ['app:serve', 1],
      ]);
    });

    it('fails the producer when its probe times out and leaves it running', async () => {
      const { orchestrator, serve, e2e, runningTask, outputPath } =
        createOrchestrator({
          readyWhen: { logMatches: 'never', timeout: 20 },
        });
      const waiting = orchestrator.waitForReadyDependencies(e2e);
      orchestrator.startReadinessProbe(
        serve,
        orchestrator.getReadyWhen(serve, {}),
        runningTask
      );
      await expect(waiting).rejects.toThrow('did not become ready within 20ms');
      const message = `Task "app:serve" did not become ready within 20ms (readyWhen: logMatches "never"). If it needs longer, set "timeout": 40 in the target's "readyWhen", as { "...": true, "timeout": 40 } to keep an inferred check. To change the check, set "readyWhen" on the target or in "targetDefaults" in nx.json, or set it to null to turn it off.`;
      expect(orchestrator.complete).toHaveBeenCalledWith(
        [{ task: serve, status: 'failure', terminalOutput: message }],
        1
      );
      expect(
        orchestrator.options.lifeCycle.appendTaskOutput
      ).toHaveBeenCalledWith('app:serve', `\r\n${message}\r\n`, false);
      expect(
        orchestrator.runningTasksService.setTaskReadiness
      ).toHaveBeenCalledWith('app:serve', 2, null);
      expect(runningTask.kill).not.toHaveBeenCalled();

      // The runner's exit handler writes the transcript, then the reason goes in
      writeFileSync(outputPath, 'transcript\n');
      serve.hash = 'serve-hash';
      orchestrator.recordContinuousTerminalOutput(serve);
      expect(readFileSync(outputPath, 'utf8')).toBe(
        `transcript\n\n${message}\n`
      );
    });

    it('fails a producer alone on an agent when the full graph has a waiter', async () => {
      const { orchestrator, serve, runningTask, settled } = createOrchestrator({
        readyWhen: { logMatches: 'never', timeout: 20 },
        flat: 'producer',
      });
      orchestrator.startReadinessProbe(
        serve,
        orchestrator.getReadyWhen(serve, {}),
        runningTask
      );
      await expect(
        settled(orchestrator.readinessOf('app:serve').promise)
      ).resolves.toBe('rejected');
      expect(orchestrator.complete).toHaveBeenCalledWith(
        [expect.objectContaining({ task: serve, status: 'failure' })],
        1
      );
    });

    it('does not report the producer again when it exits during its readiness completion', async () => {
      const { orchestrator, serve, runningTask, settled } = createOrchestrator({
        readyWhen: { logMatches: 'never', timeout: 20 },
      });
      let finishCompletion: () => void;
      orchestrator.complete = vi.fn(async ([{ task, status }]) => {
        await new Promise<void>((r) => (finishCompletion = r));
        orchestrator.completedTasks.set(task.id, status);
      });
      orchestrator.completeContinuousTask = vi.fn();
      orchestrator.startReadinessProbe(
        serve,
        orchestrator.getReadyWhen(serve, {}),
        runningTask
      );
      await vi.waitFor(() => expect(orchestrator.complete).toHaveBeenCalled());
      const exited = orchestrator.handleContinuousTaskExit(1, serve, 1, true);
      await expect(settled(exited)).resolves.toBe('pending');

      finishCompletion();
      await exited;
      expect(orchestrator.completeContinuousTask).not.toHaveBeenCalled();
      expect(
        orchestrator.runningTasksService.removeRunningTask
      ).toHaveBeenCalledWith('app:serve');
    });

    it('leaves a producer nothing waits for alone when its probe times out', async () => {
      const { orchestrator, serve, runningTask, settled } = createOrchestrator({
        readyWhen: { logMatches: 'never', timeout: 20 },
        waitFor: 'started',
      });
      orchestrator.startReadinessProbe(
        serve,
        orchestrator.getReadyWhen(serve, {}),
        runningTask
      );
      await expect(
        settled(orchestrator.readinessOf('app:serve').promise)
      ).resolves.toBe('rejected');
      expect(orchestrator.complete).not.toHaveBeenCalled();
      expect(
        orchestrator.runningTasksService.setTaskReadiness
      ).toHaveBeenCalledWith('app:serve', 2, null);
    });

    it('fails the waiter when the producer fails before it starts', async () => {
      const { orchestrator, serve, e2e } = createOrchestrator();
      const waiting = orchestrator.waitForReadyDependencies(e2e);
      await orchestrator.failTaskBeforeStart(
        serve,
        1,
        new Error('Task "db:up" did not become ready within 1ms.')
      );
      await expect(waiting).rejects.toThrow(
        'Task "app:serve" failed before it became ready.'
      );
    });

    it('re-arms readiness when the producer restarts in this process', async () => {
      const { orchestrator, serve, runningTask, emit, settled } =
        createOrchestrator();
      orchestrator.startReadinessProbe(
        serve,
        orchestrator.getReadyWhen(serve, {}),
        runningTask
      );
      emit('listening');
      await expect(
        settled(orchestrator.readinessOf('app:serve').promise)
      ).resolves.toBe('resolved');

      orchestrator.startReadinessProbe(
        serve,
        orchestrator.getReadyWhen(serve, {}),
        runningTask
      );
      await expect(
        settled(orchestrator.readinessOf('app:serve').promise)
      ).resolves.toBe('pending');
      expect(
        orchestrator.tasksSchedule.markReadinessPending
      ).toHaveBeenCalledTimes(2);
    });

    it.each([{ logMatches: 'listening' }, { port: 0 }])(
      'polls the readiness row of %j when another process owns the producer',
      async (readyWhen) => {
        const { orchestrator, e2e, settled } = createOrchestrator({
          flat: true,
          readyWhen,
        });
        orchestrator.tuiEnabled = false;
        orchestrator.runningTasksService.getTaskReadiness
          .mockReturnValueOnce(0)
          .mockReturnValueOnce(0)
          .mockReturnValue(1);
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
          const waiting = orchestrator.waitForReadyDependencies(e2e);
          await expect(settled(waiting)).resolves.toBe('pending');
          await expect(waiting).resolves.toBeUndefined();
          // Each row state observed is reported once, however often it is read
          expect(
            orchestrator.options.lifeCycle.setTaskReadiness.mock.calls
          ).toEqual([
            ['app:serve', 0],
            ['app:serve', 1],
          ]);

          await orchestrator.waitForReadyDependencies(e2e);
          expect(log).toHaveBeenCalledTimes(1);
          expect(log).toHaveBeenCalledWith(
            'Waiting for "app:serve" to be ready...'
          );
        } finally {
          log.mockRestore();
        }
      }
    );

    it.each([
      ['ready', 1],
      ['absent', null],
    ])(
      'does not report a producer in another process whose row is %s',
      async (_, row) => {
        const { orchestrator, e2e } = createOrchestrator({ flat: true });
        orchestrator.tuiEnabled = false;
        orchestrator.runningTasksService.getTaskReadiness.mockReturnValue(row);
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
          await orchestrator.waitForReadyDependencies(e2e);
          expect(log).not.toHaveBeenCalled();
        } finally {
          log.mockRestore();
        }
      }
    );

    it('fails the waiter when the producer row disappears mid-wait', async () => {
      const { orchestrator, e2e } = createOrchestrator({ flat: true });
      orchestrator.runningTasksService.getTaskReadiness
        .mockReturnValueOnce(0)
        .mockReturnValue(null);
      await expect(orchestrator.waitForReadyDependencies(e2e)).rejects.toThrow(
        'Task "app:serve" exited before it became ready.'
      );
    });

    it('fails the waiter when the run is bailed during a row poll', async () => {
      const { orchestrator, e2e } = createOrchestrator({ flat: true });
      orchestrator.runningTasksService.getTaskReadiness.mockReturnValue(0);
      const waiting = orchestrator.waitForReadyDependencies(e2e);
      orchestrator.bailed = true;
      await expect(waiting).rejects.toThrow(
        'Task "app:serve" was stopped before it became ready.'
      );
    });

    it.each([
      [{ logMatches: 'listening' }, 'ready', 1, 'resolved', []],
      [
        { logMatches: 'listening' },
        'failed',
        2,
        'rejected',
        [
          [
            {
              task: expect.objectContaining({ id: 'app:serve' }),
              status: 'failure',
              terminalOutput:
                'Task "app:serve" failed its readiness check in the process that started it.',
            },
          ],
          1,
        ],
      ],
      [{ port: 0 }, 'ready', 1, 'resolved', []],
    ])(
      'settles waiters on %j from the row when another process runs the producer and it is %s',
      async (readyWhen, _, status, outcome, completion) => {
        const { orchestrator, serve, e2e, settled } = createOrchestrator({
          readyWhen,
        });
        orchestrator.runningTasksService.getRunningTasks = () => ['app:serve'];
        orchestrator.runningTasksService.getTaskReadiness
          .mockReturnValueOnce(0)
          .mockReturnValue(status);
        orchestrator.options.lifeCycle.setTaskStatus = vi.fn();
        orchestrator.runningContinuousTasks = new Map();
        orchestrator.continuousTaskExitHandled = new Map();
        orchestrator.tasksSchedule.markContinuousTaskStarted = vi.fn();
        orchestrator.scheduleNextTasksAndReleaseThreads = vi.fn();
        orchestrator.handleContinuousTaskExit = vi.fn();

        const waiting = orchestrator.waitForReadyDependencies(e2e);
        const runningTask = await orchestrator.startContinuousTask(serve, 1);
        await expect(settled(waiting)).resolves.toBe('pending');
        await expect(
          waiting.then(
            () => 'resolved',
            () => 'rejected'
          )
        ).resolves.toBe(outcome);
        expect(orchestrator.complete.mock.calls).toEqual(
          completion.length ? [completion] : []
        );
        runningTask.kill();
      }
    );

    it('releases the running-task claim when the continuous task cannot be hashed', async () => {
      const { orchestrator, serve } = createOrchestrator();
      // The rows another Nx process would read
      const claims = new Set<string>();
      orchestrator.runningTasksService = {
        getRunningTasks: (ids: string[]) => ids.filter((id) => claims.has(id)),
        addRunningTask: (id: string) => claims.add(id),
        removeRunningTask: (id: string) => claims.delete(id),
        getTaskReadiness: () => null,
        setTaskReadiness: vi.fn(),
      };
      let rejectHashing: (e: Error) => void;
      orchestrator.processedTasks.set(
        'app:serve',
        new Promise((_, reject) => (rejectHashing = reject))
      );

      const starting = orchestrator.startContinuousTask(serve, 1);
      await vi.waitFor(() => expect(claims.has('app:serve')).toBe(true));
      rejectHashing(new Error('hash failed'));
      const handle = await starting.catch((e: Error) => e);

      expect(
        orchestrator.runningTasksService.getRunningTasks(['app:serve'])
      ).toEqual([]);
      await expect(handle.getResults()).resolves.toMatchObject({
        code: 1,
        terminalOutput: 'hash failed',
      });
    });

    it('fails the waiter when the shared producer exits before its first row read', async () => {
      const { orchestrator, serve, e2e } = createOrchestrator();
      orchestrator.runningTasksService.getRunningTasks = () => ['app:serve'];
      orchestrator.options.lifeCycle.setTaskStatus = vi.fn();
      orchestrator.runningContinuousTasks = new Map();
      orchestrator.continuousTaskExitHandled = new Map();
      orchestrator.tasksSchedule.markContinuousTaskStarted = vi.fn();
      orchestrator.scheduleNextTasksAndReleaseThreads = vi.fn();
      orchestrator.handleContinuousTaskExit = vi.fn();

      const waiting = orchestrator.waitForReadyDependencies(e2e);
      const runningTask = await orchestrator.startContinuousTask(serve, 1);
      await expect(waiting).rejects.toThrow(
        'Task "app:serve" exited before it became ready.'
      );
      // Its exit handler completes it
      expect(orchestrator.complete).not.toHaveBeenCalled();
      runningTask.kill();
    });

    it('runs as today when no process owns the producer row', async () => {
      const { orchestrator, e2e, settled } = createOrchestrator({ flat: true });
      await expect(
        settled(orchestrator.waitForReadyDependencies(e2e))
      ).resolves.toBe('resolved');
    });

    it('waits on the row of a producer whose probe reads the env of the process running it', async () => {
      const { orchestrator, e2e, settled } = createOrchestrator({
        flat: true,
        readyWhen: { url: 'http://localhost:{env.NX_READY_WHEN_UNSET}' },
      });
      orchestrator.runningTasksService.getTaskReadiness.mockReturnValue(0);
      const waiting = orchestrator.waitForReadyDependencies(e2e);
      await expect(settled(waiting)).resolves.toBe('pending');
      orchestrator.runningTasksService.getTaskReadiness.mockReturnValue(1);
      await expect(waiting).resolves.toBeUndefined();
    });

    it('resolves the probe of a producer it starts against the env it starts it with', async () => {
      vi.stubEnv('NX_TASK_TARGET_PROJECT', 'ambient');
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      const { orchestrator, serve, e2e, runningTask, emit, settled } =
        createOrchestrator({
          readyWhen: { logMatches: 'ready {env.NX_TASK_TARGET_PROJECT}' },
        });
      orchestrator.runningTasksService.getRunningTasks = () => [];
      orchestrator.processedTasks.set('app:serve', Promise.resolve({}));
      orchestrator.runTask = vi.fn(async () =>
        Object.assign(runningTask, { onExit: vi.fn() })
      );
      orchestrator.options.skipNxCache = false;
      orchestrator.continuousTaskExitHandled = new Map();
      orchestrator.tasksSchedule.markContinuousTaskStarted = vi.fn();
      orchestrator.scheduleNextTasksAndReleaseThreads = vi.fn();

      const waiting = orchestrator.waitForReadyDependencies(e2e);
      await orchestrator.startContinuousTask(serve, 1);
      await expect(settled(waiting)).resolves.toBe('pending');
      emit('ready {env.NX_TASK_TARGET_PROJECT}');
      await expect(settled(waiting)).resolves.toBe('pending');
      emit('ready app');
      await expect(settled(waiting)).resolves.toBe('resolved');
    });

    it('hands a waiter the url a producer another Nx process runs reported', async () => {
      const { orchestrator, serve, e2e } = createOrchestrator({
        readyWhen: { signal: true },
      });
      // Another process owns the producer and has recorded it ready
      orchestrator.runningTasksService.getRunningTasks = () => ['app:serve'];
      orchestrator.runningTasksService.getTaskReadiness.mockReturnValue(1);
      orchestrator.runningTasksService.getTaskReadyUrl = vi.fn(
        () => 'http://localhost:4300/'
      );
      orchestrator.continuousTaskExitHandled = new Map();
      orchestrator.tasksSchedule.markContinuousTaskStarted = vi.fn();
      orchestrator.scheduleNextTasksAndReleaseThreads = vi.fn();
      orchestrator.options.lifeCycle.setTaskStatus = vi.fn();
      onTestFinished(() => {
        // Stop watching the other process without running exit handling
        const shared = orchestrator.runningContinuousTasks.get('app:serve');
        if (shared) shared.runningTask.detached = true;
        orchestrator.runningTasksService.getRunningTasks = () => [];
      });

      const waiting = orchestrator.waitForReadyDependencies(e2e);
      await orchestrator.startContinuousTask(serve, 1);

      await expect(waiting).resolves.toBeUndefined();
      expect(orchestrator.getReadyUrlEnv(e2e)).toEqual({
        NX_READY_URL: 'http://localhost:4300/',
      });
    });

    it('hands the url of a producer outside the task graph to the waiter', async () => {
      const { orchestrator, e2e } = createOrchestrator({
        flat: true,
        readyWhen: { signal: true },
      });
      orchestrator.runningTasksService.getTaskReadiness.mockReturnValue(1);
      orchestrator.runningTasksService.getTaskReadyUrl = vi.fn(
        () => 'http://localhost:4300/'
      );

      await orchestrator.waitForReadyDependencies(e2e);

      expect(orchestrator.getReadyUrlEnv(e2e)).toEqual({
        NX_READY_URL: 'http://localhost:4300/',
      });
    });

    it('hands the url a producer signals to the tasks that waited for it', async () => {
      const { orchestrator, serve, e2e, runningTask, settled } =
        createOrchestrator({ readyWhen: { signal: true } });
      orchestrator.runningTasksService.getRunningTasks = () => [];
      orchestrator.processedTasks.set('app:serve', Promise.resolve({}));
      let producerEnv: NodeJS.ProcessEnv;
      orchestrator.runTask = vi.fn(async (_task, _stream, env) => {
        producerEnv = env;
        return Object.assign(runningTask, { onExit: vi.fn() });
      });
      orchestrator.options.skipNxCache = false;
      orchestrator.continuousTaskExitHandled = new Map();
      orchestrator.tasksSchedule.markContinuousTaskStarted = vi.fn();
      orchestrator.scheduleNextTasksAndReleaseThreads = vi.fn();
      onTestFinished(() => orchestrator.readySignal?.close());

      const waiting = orchestrator.waitForReadyDependencies(e2e);
      await orchestrator.startContinuousTask(serve, 1);
      await expect(settled(waiting)).resolves.toBe('pending');

      const client = new PseudoIPCClient(producerEnv.NX_READY_SIGNAL_SOCKET);
      onTestFinished(() => client.close());
      expect(producerEnv.NX_READY_SIGNAL_TASK).toBe('app:serve');
      client.sendMessageToParent({
        type: 'nx-ready-signal:ready',
        taskId: 'app:serve',
        url: 'http://localhost:4300/',
      });
      await expect(waiting).resolves.toBeUndefined();
      expect(orchestrator.getReadyUrlEnv(e2e)).toEqual({
        NX_READY_URL: 'http://localhost:4300/',
      });
    });

    function addChainedProducer(orchestrator: any, readyWhen: unknown): Task {
      const proxy = createTask('proxy:serve', true);
      orchestrator.projectGraph.nodes.proxy = {
        name: 'proxy',
        type: 'app',
        data: {
          root: 'proxy',
          targets: { serve: { continuous: true, readyWhen } },
        },
      };
      const graph: TaskGraph = orchestrator.fullTaskGraph;
      graph.tasks['proxy:serve'] = proxy;
      graph.dependencies['proxy:serve'] = [];
      graph.continuousDependencies['proxy:serve'] = [
        { id: 'app:serve', waitFor: 'ready' },
      ];
      graph.continuousDependencies['e2e:e2e'] = [
        { id: 'proxy:serve', waitFor: 'ready' },
      ];
      orchestrator.processedTasks.set('proxy:serve', Promise.resolve({}));
      return proxy;
    }

    it('resolves the probe of a producer against the url its own producer reported', async () => {
      const { orchestrator, serve, runningTask, emit, settled } =
        createOrchestrator({ readyWhen: { signal: true } });
      const proxy = addChainedProducer(orchestrator, {
        logMatches: 'proxying {env.NX_READY_URL}',
      });
      orchestrator.runningTasksService.getRunningTasks = () => [];
      orchestrator.processedTasks.set('app:serve', Promise.resolve({}));
      const envs = new Map<string, NodeJS.ProcessEnv>();
      orchestrator.runTask = vi.fn(async (task: Task, _stream, env) => {
        envs.set(task.id, env);
        return task.id === 'proxy:serve'
          ? Object.assign(runningTask, { onExit: vi.fn() })
          : { onOutput: vi.fn(), kill: vi.fn(), onExit: vi.fn() };
      });
      orchestrator.options.skipNxCache = false;
      orchestrator.continuousTaskExitHandled = new Map();
      orchestrator.tasksSchedule.markContinuousTaskStarted = vi.fn();
      orchestrator.scheduleNextTasksAndReleaseThreads = vi.fn();
      onTestFinished(() => orchestrator.readySignal?.close());

      await orchestrator.startContinuousTask(serve, 1);
      const proxyStarted = orchestrator.startContinuousTask(proxy, 1);
      const client = new PseudoIPCClient(
        envs.get('app:serve').NX_READY_SIGNAL_SOCKET
      );
      onTestFinished(() => client.close());
      client.sendMessageToParent({
        type: 'nx-ready-signal:ready',
        taskId: 'app:serve',
        url: 'http://localhost:4300/',
      });
      await proxyStarted;

      expect(orchestrator.handleDiscreteWorkerFailure).not.toHaveBeenCalled();
      emit('proxying http://localhost:4300/');
      await expect(
        settled(orchestrator.readinessOf('proxy:serve').promise)
      ).resolves.toBe('resolved');
    });

    it('waits for its own producer before it fails a probe that only a reported url breaks', async () => {
      const { orchestrator, serve, settled } = createOrchestrator({
        readyWhen: { signal: true },
      });
      const proxy = addChainedProducer(orchestrator, {
        port: '{env.NX_READY_URL ?? 4310}',
      });
      orchestrator.runningTasksService.getRunningTasks = () => [];
      orchestrator.processedTasks.set('app:serve', Promise.resolve({}));
      const envs = new Map<string, NodeJS.ProcessEnv>();
      orchestrator.runTask = vi.fn(async (task: Task, _stream, env) => {
        envs.set(task.id, env);
        return { onOutput: vi.fn(), kill: vi.fn(), onExit: vi.fn() };
      });
      orchestrator.options.skipNxCache = false;
      orchestrator.continuousTaskExitHandled = new Map();
      orchestrator.tasksSchedule.markContinuousTaskStarted = vi.fn();
      orchestrator.scheduleNextTasksAndReleaseThreads = vi.fn();
      onTestFinished(() => orchestrator.readySignal?.close());

      await orchestrator.startContinuousTask(serve, 1);
      const proxyStarted = orchestrator.startContinuousTask(proxy, 1);
      await expect(settled(proxyStarted)).resolves.toBe('pending');
      expect(orchestrator.handleDiscreteWorkerFailure).not.toHaveBeenCalled();

      const client = new PseudoIPCClient(
        envs.get('app:serve').NX_READY_SIGNAL_SOCKET
      );
      onTestFinished(() => client.close());
      client.sendMessageToParent({
        type: 'nx-ready-signal:ready',
        taskId: 'app:serve',
        url: 'http://localhost:4300/',
      });
      await proxyStarted;

      expect(orchestrator.handleDiscreteWorkerFailure).toHaveBeenCalledWith(
        false,
        proxy,
        1,
        expect.objectContaining({
          message:
            'Task "proxy:serve" has an invalid "readyWhen": "port" must be an integer from 0 to 65535, or "auto".',
        })
      );
      expect([...envs.keys()]).toEqual(['app:serve']);
    });

    it.each([
      [
        'an invalid port',
        { logMatches: 'listening' },
        { port: 70000 },
        '"port" must be an integer from 0 to 65535, or "auto"',
      ],
      [
        'a url its own producer cannot report',
        { url: 'http://localhost:4300' },
        { url: '{env.NX_READY_URL}' },
        '"{env.NX_READY_URL}" has no value',
      ],
      [
        'an unset env var, whatever url its own producer reports',
        { signal: true },
        { url: '{env.PROXY_URL}/health' },
        '"{env.PROXY_URL}" has no value',
      ],
    ])(
      'fails a producer with %s before it waits for its own producer',
      async (_, producerReadyWhen, readyWhen, reason) => {
        const { orchestrator, settled } = createOrchestrator({
          readyWhen: producerReadyWhen,
        });
        const proxy = addChainedProducer(orchestrator, readyWhen);
        orchestrator.runningTasksService.getRunningTasks = () => [];
        orchestrator.runTask = vi.fn();

        const starting = orchestrator.startContinuousTask(proxy, 1);

        await expect(settled(starting)).resolves.toBe('resolved');
        expect(orchestrator.handleDiscreteWorkerFailure).toHaveBeenCalledWith(
          false,
          proxy,
          1,
          expect.objectContaining({
            message: `Task "proxy:serve" has an invalid "readyWhen": ${reason}.`,
          })
        );
        expect(orchestrator.runTask).not.toHaveBeenCalled();
      }
    );

    it('fails the waiter when the row is still pending at its own deadline', async () => {
      const { orchestrator, e2e } = createOrchestrator({
        flat: true,
        readyWhen: { url: 'http://localhost:4200', timeout: 300 },
      });
      orchestrator.runningTasksService.getTaskReadiness.mockReturnValue(0);
      await expect(orchestrator.waitForReadyDependencies(e2e)).rejects.toThrow(
        'Task "app:serve" did not become ready within 300ms (readyWhen: url http://localhost:4200).'
      );
    });

    it('does not run a task skipped while it waited', async () => {
      const { orchestrator, e2e } = createOrchestrator();
      const running = orchestrator.runTaskDirectly(true, e2e, 1);
      orchestrator.completedTasks.set('e2e:e2e', 'skipped');
      orchestrator.readinessOf('app:serve').resolve();
      await expect(running).resolves.toMatchObject({
        task: e2e,
        status: 'skipped',
      });
      expect(orchestrator.preRunSteps).not.toHaveBeenCalled();
    });

    it('does not restart the lifecycle of a skipped task whose wait then fails', async () => {
      const { orchestrator, e2e } = createOrchestrator();
      const running = orchestrator.runTaskDirectly(true, e2e, 1);
      orchestrator.completedTasks.set('e2e:e2e', 'skipped');
      orchestrator
        .readinessOf('app:serve')
        .reject(new Error('Task "app:serve" exited before it became ready.'));
      await expect(running).resolves.toMatchObject({
        task: e2e,
        status: 'skipped',
      });
      expect(orchestrator.preRunSteps).not.toHaveBeenCalled();
      expect(orchestrator.handleDiscreteWorkerFailure).not.toHaveBeenCalled();
    });

    it('does not spawn a continuous task skipped while it waited', async () => {
      const { orchestrator, settled } = createOrchestrator();
      const apiServe = createTask('api:serve', true);
      orchestrator.fullTaskGraph.tasks['api:serve'] = apiServe;
      orchestrator.fullTaskGraph.continuousDependencies['api:serve'] = [
        { id: 'app:serve', waitFor: 'ready' },
      ];
      orchestrator.runningTasksService.getRunningTasks = () => [];
      orchestrator.processedTasks.set(
        'api:serve',
        Promise.resolve(process.env)
      );
      orchestrator.runTask = vi.fn();

      const starting = orchestrator.startContinuousTask(apiServe, 1);
      await expect(settled(starting)).resolves.toBe('pending');
      orchestrator.completedTasks.set('api:serve', 'skipped');
      orchestrator.readinessOf('app:serve').resolve();
      await expect(
        starting.then((t: RunningTask) => t.getResults())
      ).resolves.toMatchObject({ code: 1 });
      expect(orchestrator.runTask).not.toHaveBeenCalled();
      expect(orchestrator.preRunSteps).not.toHaveBeenCalled();
      expect(
        orchestrator.runningTasksService.removeRunningTask
      ).toHaveBeenCalledWith('api:serve');
    });

    it('settles local waiters when the readiness row cannot be written', async () => {
      const { orchestrator, serve, e2e, runningTask, emit } =
        createOrchestrator();
      orchestrator.runningTasksService.setTaskReadiness.mockImplementation(
        () => {
          throw new Error('SQLITE_BUSY');
        }
      );
      const waiting = orchestrator.waitForReadyDependencies(e2e);
      orchestrator.startReadinessProbe(
        serve,
        orchestrator.getReadyWhen(serve, {}),
        runningTask
      );
      emit('listening');
      await expect(waiting).resolves.toBeUndefined();
    });

    it.skipIf(process.platform === 'win32')(
      'finishes cleanup only after a running command probe is killed',
      async () => {
        const pidFile = join(mkdtempSync(join(tmpdir(), 'readiness-')), 'pid');
        const { orchestrator, serve, runningTask } = createOrchestrator({
          readyWhen: { command: `echo $$ > "${pidFile}"; sleep 30` },
        });
        orchestrator.startReadinessProbe(
          serve,
          orchestrator.getReadyWhen(serve, { PATH: process.env.PATH }),
          runningTask
        );
        let pid = 0;
        await vi.waitFor(() => {
          pid = Number(readFileSync(pidFile, 'utf8'));
          expect(pid).toBeGreaterThan(0);
        });
        orchestrator.runningContinuousTasks = new Map();
        orchestrator.runningDiscreteTasks = new Map();
        orchestrator.runningRunCommandsTasks = new Map();
        orchestrator.discreteTaskExitHandled = new Map();
        orchestrator.forkedProcessTaskRunner = { cleanup: async () => {} };

        await orchestrator.cleanup();
        expect(() => process.kill(pid, 0)).toThrow('ESRCH');
      }
    );

    it('skips a task from runTaskDirectly when the row says the producer failed elsewhere', async () => {
      const { orchestrator, e2e } = createOrchestrator({
        flat: true,
        readyWhen: { port: '{env.NX_READY_WHEN_UNSET}' },
      });
      orchestrator.runningTasksService.getTaskReadiness.mockReturnValue(2);
      const result = await orchestrator.runTaskDirectly(true, e2e, 1);
      expect(result).toMatchObject({ task: e2e, code: 1, status: 'skipped' });
      expect(orchestrator.complete).toHaveBeenCalledWith(
        [{ task: e2e, status: 'skipped' }],
        1
      );
      expect(orchestrator.preRunSteps).not.toHaveBeenCalled();
      expect(orchestrator.handleDiscreteWorkerFailure).not.toHaveBeenCalled();
    });

    it.each([
      ['pending, then failed', 0, 2, 'skipped', ''],
      ['failed, then gone', 2, null, 'skipped', ''],
      [
        'pending, then gone',
        0,
        null,
        'failure',
        'Task "app:serve" exited before it became ready.',
      ],
      [
        'absent',
        null,
        null,
        'failure',
        'Task "app:serve" has an invalid "readyWhen": "port" must be an integer from 0 to 65535, or "auto".',
      ],
    ])(
      'settles a waiter on a producer with an invalid readyWhen when its row is %s',
      async (_, first, then, status, terminalOutput) => {
        const { orchestrator, e2e } = createOrchestrator({
          flat: true,
          readyWhen: { port: 70000 },
        });
        orchestrator.runningTasksService.getTaskReadiness
          .mockReturnValueOnce(first)
          .mockReturnValue(then);
        await expect(
          orchestrator.runTaskDirectly(true, e2e, 1)
        ).resolves.toMatchObject({ task: e2e, status, terminalOutput });
      }
    );

    describe('dispatch', () => {
      it('keeps the summary output style silent about the wait', () => {
        const { orchestrator } = createOrchestrator();
        orchestrator.tuiEnabled = false;
        orchestrator.resolvedOutputStyle = 'summary';
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
          orchestrator.onReadinessHold('app:serve');
          expect(log).not.toHaveBeenCalled();
        } finally {
          log.mockRestore();
        }
      });

      it('wakes the parked loops once when the producer is ready and not again on a later abort', async () => {
        const { orchestrator, serve, runningTask, emit } = createOrchestrator();
        const { markReady, markReadinessFailed } = orchestrator.tasksSchedule;
        const parked = vi.fn();
        orchestrator.waitingForTasks.push(parked);
        orchestrator.startReadinessProbe(
          serve,
          orchestrator.getReadyWhen(serve, {}),
          runningTask
        );
        expect(parked).not.toHaveBeenCalled();
        expect(markReady).not.toHaveBeenCalled();

        emit('listening');
        await orchestrator.readinessOf('app:serve').promise;
        expect(markReady).toHaveBeenCalledWith('app:serve');
        expect(parked).toHaveBeenCalledTimes(1);
        expect(orchestrator.waitingForTasks).toEqual([]);

        orchestrator.waitingForTasks.push(parked);
        orchestrator.abortReadiness('app:serve', 'exited');
        expect(parked).toHaveBeenCalledTimes(1);
        expect(markReadinessFailed).not.toHaveBeenCalled();
      });

      it('schedules the dependents of a verdict from the continuous loop while the coordinator is busy', async () => {
        const { orchestrator, serve, runningTask, emit } = createOrchestrator();
        const api = createTask('api:serve', true);
        let admitted = false;
        Object.assign(orchestrator.tasksSchedule, {
          hasTasks: () => true,
          nextTask: () => (admitted ? api : null),
          scheduleNextTasks: async () => {
            admitted = true;
          },
        });
        orchestrator.options.parallel = 1;
        orchestrator.continuousTasksStarted = 0;
        orchestrator.initializingTaskIds = new Set();
        orchestrator.processAllScheduledTasks = vi.fn();
        orchestrator.startContinuousTask = vi.fn(async () => runningTask);

        // Parks: nothing is admitted until a pass runs
        const loop = orchestrator.executeContinuousTaskLoop(1);
        await new Promise((r) => setTimeout(r, 0));
        expect(orchestrator.startContinuousTask).not.toHaveBeenCalled();

        orchestrator.startReadinessProbe(
          serve,
          orchestrator.getReadyWhen(serve, {}),
          runningTask
        );
        emit('listening');
        await Promise.race([
          loop,
          new Promise((_, reject) =>
            setTimeout(() => reject(new Error('loop stayed parked')), 200)
          ),
        ]);
        expect(orchestrator.startContinuousTask).toHaveBeenCalledWith(api, 1);
      });

      it('keeps holding the dependents of an exited producer while its completion is pending', async () => {
        const { orchestrator, serve, e2e, runningTask, emit } =
          createOrchestrator();
        orchestrator.tuiEnabled = false;
        orchestrator.reverseTaskDeps = {
          'app:serve': ['e2e:e2e'],
          'e2e:e2e': [],
        };
        orchestrator.registeredInvocations = new Set();
        orchestrator.runningDiscreteTasks = new Map();
        orchestrator.runningContinuousTasks = new Map();
        // The real completion, whose endTasks is where the hold is observed
        delete orchestrator.complete;
        Object.assign(orchestrator.tasksSchedule, {
          complete: vi.fn(),
          getIncompleteTasks: vi.fn(() => []),
        });
        const { markReady, markReadinessFailed } = orchestrator.tasksSchedule;
        let heldDuringCompletion: boolean;
        orchestrator.options.lifeCycle.endTasks = vi.fn(async () => {
          // Output still arriving after the exit would pass the probe
          emit('listening');
          await new Promise((r) => setTimeout(r, 20));
          heldDuringCompletion =
            !markReady.mock.calls.length &&
            !markReadinessFailed.mock.calls.length;
        });
        orchestrator.startReadinessProbe(
          serve,
          orchestrator.getReadyWhen(serve, {}),
          runningTask
        );
        const skippedWhenRejected = orchestrator
          .waitForReadyDependencies(e2e)
          .then(
            () => 'resolved',
            (e: Error) =>
              orchestrator.completedTasks.get('e2e:e2e') + ': ' + e.message
          );

        await orchestrator.completeContinuousTask(serve, 1, false, 'crashed');

        expect(heldDuringCompletion).toBe(true);
        expect(
          orchestrator.runningTasksService.setTaskReadiness
        ).not.toHaveBeenCalledWith('app:serve', 1, null);
        await expect(skippedWhenRejected).resolves.toBe(
          'skipped: Task "app:serve" exited before it became ready.'
        );
        expect(markReadinessFailed).toHaveBeenCalledWith('app:serve');
      });

      it('fails a shared producer with an invalid readyWhen the way an owned one fails', async () => {
        const { orchestrator, serve } = createOrchestrator({
          readyWhen: { port: 70000 },
        });
        orchestrator.runningTasksService.getRunningTasks = () => ['app:serve'];

        const shared = await orchestrator.startContinuousTask(serve, 1);

        await expect(shared.getResults()).resolves.toMatchObject({ code: 1 });
        expect(orchestrator.preRunSteps).toHaveBeenCalledTimes(1);
        expect(orchestrator.handleDiscreteWorkerFailure).toHaveBeenCalledWith(
          false,
          serve,
          1,
          expect.objectContaining({
            message:
              'Task "app:serve" has an invalid "readyWhen": "port" must be an integer from 0 to 65535, or "auto".',
          })
        );
      });

      it('fails a producer before it starts on an error outside its readyWhen even when nothing waits for it', async () => {
        const { orchestrator, serve } = createOrchestrator({
          readyWhen: { port: 4200 },
          waitFor: 'started',
        });
        orchestrator.runningTasksService.getRunningTasks = () => ['app:serve'];
        const error = new Error('Unable to resolve @acme/plugin:serve.');
        vi.mocked(getExecutorForTask).mockImplementationOnce(() => {
          throw error;
        });

        const shared = await orchestrator.startContinuousTask(serve, 1);

        await expect(shared.getResults()).resolves.toMatchObject({ code: 1 });
        expect(orchestrator.handleDiscreteWorkerFailure).toHaveBeenCalledWith(
          false,
          serve,
          1,
          error
        );
      });

      // Returns the native rows, where a claim resets readiness to Pending
      function prepareStart(
        { orchestrator, runningTask }: ReturnType<typeof createOrchestrator>,
        running: string[]
      ) {
        Object.assign(orchestrator, {
          runTask: vi.fn(async () => ({ ...runningTask, onExit: vi.fn() })),
          detectTaskInvocationLoop: vi.fn(),
          scheduleNextTasksAndReleaseThreads: vi.fn(),
          runningContinuousTasks: new Map(),
          continuousTaskExitHandled: new Map(),
        });
        orchestrator.processedTasks.set(
          'app:serve',
          Promise.resolve(process.env)
        );
        orchestrator.tasksSchedule.markContinuousTaskStarted = vi.fn();
        orchestrator.options.lifeCycle.setTaskStatus = vi.fn();
        const readiness = new Map<string, number>(running.map((id) => [id, 0]));
        Object.assign(orchestrator.runningTasksService, {
          getRunningTasks: () => running,
          addRunningTask: (id: string) => readiness.set(id, 0),
          setTaskReadiness: (id: string, status: number) => {
            if (readiness.has(id)) readiness.set(id, status);
          },
        });
        return readiness;
      }

      it.each([
        ['an owned', [], 2],
        ['a shared', ['app:serve'], 0],
      ])(
        'runs %s producer with an invalid readyWhen without a check when nothing waits for it to be ready',
        async (_, running, rowReadiness) => {
          const harness = createOrchestrator({
            readyWhen: { port: 70000 },
            waitFor: 'started',
          });
          const { orchestrator, serve } = harness;
          const readiness = prepareStart(harness, running);
          const log = vi.spyOn(console, 'log').mockImplementation(() => {});
          try {
            const started = await orchestrator.startContinuousTask(serve, 1);

            expect(
              orchestrator.handleDiscreteWorkerFailure
            ).not.toHaveBeenCalled();
            expect(orchestrator.runningContinuousTasks.has('app:serve')).toBe(
              true
            );
            // A waiter in another process polls the owner's row
            expect(readiness.get('app:serve')).toBe(rowReadiness);
            expect(
              orchestrator.options.lifeCycle.appendTaskOutput
            ).toHaveBeenCalledWith(
              'app:serve',
              '\r\nTask "app:serve" has an invalid "readyWhen": "port" must be an integer from 0 to 65535, or "auto". Nothing in this run waits for it to be ready, so it runs without a readiness check.\r\n',
              false
            );
            // The TUI replaces an owned task's terminal in runTask
            if (running.length === 0) {
              expect(
                orchestrator.options.lifeCycle.appendTaskOutput.mock
                  .invocationCallOrder[0]
              ).toBeGreaterThan(
                orchestrator.runTask.mock.invocationCallOrder[0]
              );
            }
            // Detach without running the exit handling of a real producer
            orchestrator.completedTasks.set('app:serve', 'stopped');
            started.kill();
          } finally {
            log.mockRestore();
          }
        }
      );

      it('counts a producer as ready once it starts when the server picks the port', async () => {
        const harness = createOrchestrator({
          readyWhen: { port: '{options.port ?? 4200}' },
        });
        const { orchestrator, serve } = harness;
        serve.overrides = { port: 0 };
        const readiness = prepareStart(harness, []);
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
          const started = await orchestrator.startContinuousTask(serve, 1);

          expect(
            orchestrator.handleDiscreteWorkerFailure
          ).not.toHaveBeenCalled();
          // Releases the waiter in this run
          expect(orchestrator.tasksSchedule.markReady).toHaveBeenCalledWith(
            'app:serve'
          );
          // A waiter in another process polls the row
          expect(readiness.get('app:serve')).toBe(1);
          expect(
            orchestrator.options.lifeCycle.setTaskReadiness.mock.calls
          ).toEqual([['app:serve', 1]]);
          expect(
            orchestrator.options.lifeCycle.appendTaskOutput
          ).not.toHaveBeenCalled();
          // Detach without running the exit handling of a real producer
          orchestrator.completedTasks.set('app:serve', 'stopped');
          started.kill();
        } finally {
          log.mockRestore();
        }
      });

      it('ignores a readiness row that turns ready after a shared producer exited', async () => {
        const { orchestrator, serve } = createOrchestrator({
          readyWhen: { port: 4200 },
        });
        orchestrator.tuiEnabled = false;
        orchestrator.runningContinuousTasks = new Map();
        orchestrator.continuousTaskExitHandled = new Map();
        orchestrator.tasksSchedule.markContinuousTaskStarted = vi.fn();
        orchestrator.scheduleNextTasksAndReleaseThreads = vi.fn();
        orchestrator.runningTasksService.getRunningTasks = () => ['app:serve'];
        orchestrator.runningTasksService.getTaskReadiness.mockReturnValue(0);
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
          const shared = await orchestrator.startContinuousTask(serve, 1);
          const state = orchestrator.readinessOf('app:serve');
          state.abort.abort();
          orchestrator.runningTasksService.getTaskReadiness.mockReturnValue(1);
          await new Promise((r) => setTimeout(r, 300));
          expect(state.settled).toBe(false);
          expect(orchestrator.tasksSchedule.markReady).not.toHaveBeenCalled();

          orchestrator.abortReadiness('app:serve', 'exited');
          await expect(state.promise).rejects.toThrow(
            'Task "app:serve" exited before it became ready.'
          );
          // Detach without running the exit handling of a real producer
          orchestrator.completedTasks.set('app:serve', 'stopped');
          shared.kill();
        } finally {
          log.mockRestore();
        }
      });
    });
  });

  describe('tasks admitted while the coordinator resolves the cache', () => {
    function createTask(id: string, hash?: string): Task {
      const [project, target] = id.split(':');
      return {
        id,
        target: { project, target },
        overrides: {},
        outputs: [],
        projectRoot: project,
        cache: true,
        parallelism: true,
        continuous: false,
        hash,
      } as Task;
    }

    // A continuous loop admits tasks through its own scheduling pass while
    // the coordinator awaits the cache; the schedule is a queue the test feeds
    function createCoordinator(
      tasks: Task[],
      queued: string[],
      hits: string[]
    ) {
      const orchestrator: any = Object.create(TaskOrchestrator.prototype);
      const queue = [...queued];
      const notAdmitted = new Set(
        tasks.map((t) => t.id).filter((id) => !queued.includes(id))
      );
      orchestrator.taskGraph = {
        tasks: Object.fromEntries(tasks.map((t) => [t.id, t])),
        dependencies: Object.fromEntries(tasks.map((t) => [t.id, []])),
        continuousDependencies: Object.fromEntries(
          tasks.map((t) => [t.id, []])
        ),
        roots: tasks.map((t) => t.id),
      };
      orchestrator.fullTaskGraph = orchestrator.taskGraph;
      orchestrator.tasksSchedule = {
        getAllScheduledTasks: () => ({
          scheduledTasks: [...queue],
          scheduledBatches: [],
        }),
        nextBatch: () => null,
        nextTask: (filter: (t: Task) => boolean) => {
          const idx = queue.findIndex((id) =>
            filter(orchestrator.taskGraph.tasks[id])
          );
          if (idx === -1) return null;
          const [id] = queue.splice(idx, 1);
          return orchestrator.taskGraph.tasks[id];
        },
        hasTasks: () => queue.length + notAdmitted.size > 0,
        complete: (ids: string[]) => {
          for (const id of ids) {
            const idx = queue.indexOf(id);
            if (idx !== -1) queue.splice(idx, 1);
            notAdmitted.delete(id);
          }
        },
        scheduleNextTasks: async () => {},
      };
      orchestrator.completedTasks = new Map();
      orchestrator.cacheMissedHashes = new Set();
      orchestrator.processedTasks = new Map();
      orchestrator.pendingDiscreteWorkers = new Set();
      orchestrator.waitingForTasks = [];
      orchestrator.groups = [];
      orchestrator.bailed = false;
      orchestrator.stopRequested = false;
      orchestrator.readinessSettled = false;
      orchestrator.options = {
        parallel: 2,
        lifeCycle: { scheduleTask: vi.fn() },
      };

      let openGate: () => void;
      const gate = new Promise<void>((r) => (openGate = r));
      const queries: string[][] = [];
      orchestrator.cache = {
        getBatch: async (queried: Task[]) => {
          queries.push(queried.map((t) => t.id));
          if (queries.length === 1) await gate;
          return new Map(
            queried
              .filter((t) => hits.includes(t.hash))
              .map((t) => [
                t.hash,
                { code: 0, terminalOutput: '', remote: false },
              ])
          );
        },
      };
      // What processTask does to an unhashed task
      orchestrator.processTask = vi.fn(async (id: string) => {
        const task = orchestrator.taskGraph.tasks[id];
        task.hash ??= `${id}-hash`;
        return process.env;
      });
      orchestrator.preRunSteps = vi.fn();
      orchestrator.finalizeCacheHits = vi.fn(async (cacheHits: any[]) =>
        cacheHits.map(({ task }) => ({ task, code: 0, status: 'local-cache' }))
      );
      const resolved: string[] = [];
      orchestrator.postRunSteps = vi.fn(async (results: any[]) => {
        const ids = results.map((r) => r.task.id);
        resolved.push(...ids);
        orchestrator.tasksSchedule.complete(ids);
      });
      const executed: string[] = [];
      orchestrator.runTaskDirectly = vi.fn(async (_: boolean, task: Task) => {
        executed.push(task.id);
        orchestrator.tasksSchedule.complete([task.id]);
      });
      orchestrator.handleDiscreteWorkerFailure = vi.fn((...args: unknown[]) => {
        throw args[3];
      });

      return {
        orchestrator,
        queries,
        resolved,
        executed,
        admit: (id: string) => {
          notAdmitted.delete(id);
          queue.push(id);
        },
        openGate: () => openGate(),
        queryOpened: async () => {
          for (let i = 0; i < 50 && queries.length === 0; i++) {
            await new Promise((r) => setTimeout(r, 1));
          }
          expect(queries).toHaveLength(1);
        },
      };
    }

    it.each([
      ['hashed by the up-front pass', 'e2e:test-hash'],
      ['not hashed yet', undefined],
    ])(
      'looks up a task admitted during a query before dispatching it (%s)',
      async (_, hash) => {
        const other = createTask('other:build', 'other:build-hash');
        const e2e = createTask('e2e:test', hash);
        const {
          orchestrator,
          queries,
          resolved,
          executed,
          admit,
          openGate,
          queryOpened,
        } = createCoordinator([other, e2e], ['other:build'], ['e2e:test-hash']);

        const loop = orchestrator.executeCoordinatorLoop(true, 2);
        await queryOpened();
        admit('e2e:test');
        orchestrator.processAllScheduledTasks();
        openGate();
        await loop;

        expect(queries).toEqual([['other:build'], ['e2e:test']]);
        expect(resolved).toEqual(['e2e:test']);
        expect(executed).toEqual(['other:build']);
      }
    );
  });

  describe('bail', () => {
    function createTask(id: string): Task {
      const [project, target] = id.split(':');
      return {
        id,
        target: { project, target },
        overrides: {},
        outputs: [],
        projectRoot: project,
        cache: false,
        parallelism: true,
        continuous: false,
        hash: `${id}-hash`,
      } as Task;
    }

    // Each dispatched task runs until the test settles it
    function createCoordinator(ids: string[]) {
      const orchestrator: any = Object.create(TaskOrchestrator.prototype);
      const queue = [...ids];
      orchestrator.taskGraph = {
        tasks: Object.fromEntries(ids.map((id) => [id, createTask(id)])),
        dependencies: Object.fromEntries(ids.map((id) => [id, []])),
        continuousDependencies: Object.fromEntries(ids.map((id) => [id, []])),
        roots: ids,
      };
      orchestrator.fullTaskGraph = orchestrator.taskGraph;
      orchestrator.tasksSchedule = {
        getAllScheduledTasks: () => ({
          scheduledTasks: [...queue],
          scheduledBatches: [],
        }),
        nextBatch: () => null,
        nextTask: () =>
          queue.length > 0 ? orchestrator.taskGraph.tasks[queue.shift()] : null,
        hasTasks: () => queue.length > 0,
        scheduleNextTasks: async () => {},
      };
      orchestrator.completedTasks = new Map();
      orchestrator.processedTasks = new Map();
      orchestrator.pendingDiscreteWorkers = new Set();
      orchestrator.waitingForTasks = [];
      orchestrator.groups = [];
      orchestrator.bailed = false;
      orchestrator.stopRequested = false;
      orchestrator.readinessSettled = false;
      orchestrator.options = {
        parallel: 2,
        lifeCycle: { scheduleTask: vi.fn(), setTaskStatus: vi.fn() },
      };
      orchestrator.processTask = vi.fn(async () => process.env);
      const running = new Map<string, (status: TaskResult['status']) => void>();
      orchestrator.runTaskDirectly = vi.fn(
        (_: boolean, task: Task) =>
          new Promise<void>((resolve) => {
            running.set(task.id, (status) => {
              orchestrator.completedTasks.set(task.id, status);
              // What complete() does under --nx-bail
              if (status === 'failure') {
                orchestrator.bailed = true;
              }
              resolve();
            });
          })
      );
      orchestrator.handleDiscreteWorkerFailure = vi.fn((...args: unknown[]) => {
        throw args[3];
      });
      return { orchestrator, running };
    }

    it.each([
      [
        'skips the tasks it never started',
        false,
        { 'c:build': 'skipped' },
        [['c:build', NativeTaskStatus.Skipped]],
      ],
      ['leaves them without a status when stopped meanwhile', true, {}, []],
    ])(
      'lets a running task finish and %s',
      async (_, stopRequested, unstarted, tuiStatuses) => {
        const { orchestrator, running } = createCoordinator([
          'a:build',
          'b:build',
          'c:build',
        ]);
        orchestrator.tuiEnabled = true;
        let finished = false;
        const loop = orchestrator
          .executeCoordinatorLoop(false, 2)
          .then(() => (finished = true));
        await vi.waitFor(() => expect(running.size).toBe(2));

        running.get('a:build')('failure');
        await new Promise((r) => setTimeout(r));
        expect(finished).toBe(false);
        // Stop during the wait for b:build. Any earlier, the loop-top stop
        // check alone would leave c:build without a status
        orchestrator.stopRequested = stopRequested;
        running.get('b:build')('success');
        await loop;

        expect([...running.keys()]).toEqual(['a:build', 'b:build']);
        expect(Object.fromEntries(orchestrator.completedTasks)).toEqual({
          'a:build': 'failure',
          'b:build': 'success',
          ...unstarted,
        });
        expect(orchestrator.options.lifeCycle.setTaskStatus.mock.calls).toEqual(
          tuiStatuses
        );
      }
    );

    it('starts nothing once a task fails while the coordinator is mid-pass', async () => {
      const { orchestrator, running } = createCoordinator([
        'a:build',
        'b:build',
      ]);
      // A readiness verdict makes the coordinator await a scheduling pass, and
      // a task elsewhere fails during it
      orchestrator.readinessSettled = true;
      orchestrator.tasksSchedule.scheduleNextTasks = async () => {
        orchestrator.bailed = true;
      };

      const loop = orchestrator.executeCoordinatorLoop(false, 2);
      await new Promise((r) => setTimeout(r));
      expect(running.size).toBe(0);
      await loop;

      expect(Object.fromEntries(orchestrator.completedTasks)).toEqual({
        'a:build': 'skipped',
        'b:build': 'skipped',
      });
    });
  });

  describe('discrete task whose run fails', () => {
    async function useRealExecutorSchema() {
      const actualUtils =
        await vi.importActual<typeof import('./utils')>('./utils');
      vi.mocked(getExecutorForTask).mockImplementationOnce(
        actualUtils.getExecutorForTask
      );
    }

    function createOrchestrator() {
      const dir = mkdtempSync(join(tmpdir(), 'nx-start-error-'));
      onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
      const task = {
        id: 'app:build',
        target: { project: 'app', target: 'build' },
        overrides: { __overrides_unparsed__: [] },
        outputs: [],
        projectRoot: 'app',
        cache: false,
        parallelism: true,
      } as Task;
      const build = {
        executor: 'nx:run-commands',
        options: { command: 'echo hi', envFile: join(dir, 'missing.env') },
      };
      const taskGraph: TaskGraph = {
        tasks: { 'app:build': task },
        dependencies: { 'app:build': [] },
        continuousDependencies: { 'app:build': [] },
        roots: ['app:build'],
      };
      const orchestrator: any = Object.create(TaskOrchestrator.prototype);
      orchestrator.projectGraph = {
        nodes: {
          app: {
            name: 'app',
            type: 'lib',
            data: { root: 'app', targets: { build } },
          },
        },
      };
      orchestrator.projects = { app: { root: 'app', targets: { build } } };
      orchestrator.taskGraph = taskGraph;
      orchestrator.fullTaskGraph = taskGraph;
      orchestrator.readyUrls = new Map();
      orchestrator.processedTasks = new Map([
        ['app:build', Promise.resolve(process.env)],
      ]);
      orchestrator.completedTasks = new Map();
      orchestrator.tasksWithPersistedOutput = new Set();
      orchestrator.specifiedOutputStyle = 'static';
      orchestrator.tuiEnabled = false;
      orchestrator.cache = { temporaryOutputPath: () => join(dir, 'out') };
      orchestrator.tasksSchedule = { hasTasks: () => true };
      orchestrator.runningContinuousTasks = new Map();
      orchestrator.runningDiscreteTasks = new Map();
      orchestrator.runningRunCommandsTasks = new Map();
      orchestrator.discreteTaskExitHandled = new Map();
      orchestrator.pendingDiscreteWorkers = new Set();
      orchestrator.groups = [];
      orchestrator.waitingForTasks = [];
      orchestrator.options = {
        lifeCycle: {
          printTaskTerminalOutput: vi.fn(),
          registerRunningTaskWithEmptyParser: vi.fn(),
          appendTaskOutput: vi.fn(),
        },
      };
      orchestrator.preRunSteps = vi.fn();
      return { orchestrator, task };
    }

    it.each([
      {
        name: 'run-commands cannot start its command',
        setup: useRealExecutorSchema,
        error: 'no such file or directory',
        printed: true,
        appended: false,
      },
      {
        name: 'run-commands cannot start in the TUI',
        // The TUI runs a single command in a pseudo terminal
        setup: async (orchestrator: any) => {
          await useRealExecutorSchema();
          orchestrator.tuiEnabled = true;
          const build = orchestrator.projects.app.targets.build;
          build.options = {
            commands: ['echo hi', 'echo there'],
            parallel: false,
            envFile: build.options.envFile,
          };
        },
        error: 'no such file or directory',
        printed: true,
        appended: true,
      },
      {
        name: 'a forked child died with no log',
        // What runTask does for a forked task, whose runner writes the log
        setup: (orchestrator: any) => {
          orchestrator.runTask = vi.fn(async (task: Task) => {
            orchestrator.tasksWithPersistedOutput.add(task.id);
            return {
              getResults: () =>
                Promise.reject(
                  new Error("ENOENT: no such file or directory, open 'out'")
                ),
            };
          });
        },
        error: 'no such file or directory',
        printed: false,
        appended: false,
      },
      {
        name: 'the task cannot be started',
        setup: (orchestrator: any) => {
          orchestrator.projectGraph = { nodes: {} };
        },
        error: 'which does not exist in the project graph',
        printed: true,
        appended: false,
      },
    ])(
      'fails the task once and settles its exit when $name',
      async ({ setup, error, printed, appended }) => {
        const { orchestrator, task } = createOrchestrator();
        let exitPendingDuringPostRunSteps: boolean;
        orchestrator.postRunSteps = vi.fn(async () => {
          exitPendingDuringPostRunSteps =
            orchestrator.discreteTaskExitHandled.has(task.id);
        });
        await setup(orchestrator);

        orchestrator.dispatchDiscreteWorker(true, task, 0);
        await Promise.all(orchestrator.pendingDiscreteWorkers);

        expect(orchestrator.postRunSteps).toHaveBeenCalledWith(
          [
            expect.objectContaining({
              task,
              status: 'failure',
              terminalOutput: expect.stringContaining(error),
            }),
          ],
          true,
          0
        );
        expect(orchestrator.runningDiscreteTasks.size).toBe(0);
        // Cleanup awaits each exit so endTasks runs before the run returns
        expect(exitPendingDuringPostRunSteps).toBe(true);
        expect(orchestrator.discreteTaskExitHandled.size).toBe(0);
        expect(orchestrator.tasksWithPersistedOutput.has(task.id)).toBe(false);
        expect(
          orchestrator.options.lifeCycle.printTaskTerminalOutput.mock.calls
        ).toEqual(
          printed ? [[task, 'failure', expect.stringContaining(error)]] : []
        );
        expect(
          orchestrator.options.lifeCycle.appendTaskOutput.mock.calls
        ).toEqual(
          appended ? [[task.id, expect.stringContaining(error), false]] : []
        );
      }
    );

    it('shows a dropped run-commands option in the TUI task output', async () => {
      const { orchestrator, task } = createOrchestrator();
      await useRealExecutorSchema();
      orchestrator.tuiEnabled = true;
      orchestrator.options.lifeCycle.registerRunningTask = vi.fn();
      const build = orchestrator.projects.app.targets.build;
      build.options = { command: 'echo hi', lintFilePatterns: ['a.ts'] };

      const runningTask = await orchestrator.runTask(
        task,
        false,
        process.env,
        orchestrator.cache.temporaryOutputPath(),
        false
      );
      await runningTask.getResults();

      expect(
        orchestrator.options.lifeCycle.appendTaskOutput.mock.calls
      ).toContainEqual([
        task.id,
        expect.stringContaining('"lintFilePatterns" was not forwarded'),
        false,
      ]);
    });

    it('prints a failure of the post-run steps once', async () => {
      const { orchestrator, task } = createOrchestrator();
      orchestrator.runTask = vi.fn(async () => ({
        getResults: async () => ({ code: 0, terminalOutput: '' }),
      }));
      orchestrator.postRunSteps = vi.fn(async () => {
        throw new Error('cache write failed');
      });

      orchestrator.dispatchDiscreteWorker(true, task, 0);
      await Promise.allSettled(orchestrator.pendingDiscreteWorkers);

      expect(
        orchestrator.options.lifeCycle.printTaskTerminalOutput.mock.calls
      ).toEqual([[task, 'failure', 'cache write failed']]);
    });
  });
});
