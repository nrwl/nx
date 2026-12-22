import { stripVTControlCharacters } from 'util';
import {
  getRunner,
  invokeTasksRunner,
  runTasksForCommand,
  selectTasksForProjects,
  setEnvVarsBasedOnArgs,
} from './run-command';
import type { NxArgs } from '../utils/command-line-utils';
import type { Task } from '../config/task-graph';
import type { TasksRunner } from './tasks-runner';
import * as taskHasher from '../hasher/create-task-hasher';
import * as hashing from '../hasher/hash-task';
import * as store from '../ultracache/store';
import * as taskUtils from './utils';
import { TempFs } from '../internal-testing-utils/temp-fs';
import {
  closeDbConnection,
  connectToNxDb,
  UltracacheConfigurationStore,
} from '../native';
// getRunner loads the runner with a bare require, so compare against the
// instance from the same channel rather than the vite-imported copy.
const {
  nxCloudTasksRunnerShell,
} = require('../nx-cloud/nx-cloud-tasks-runner-shell');
import { withEnvironmentVariables } from '../internal-testing-utils/with-environment';
import { resolveInstalledPackage } from '../utils/installation-directory';

vi.mock('../utils/installation-directory', async (importActual) => {
  const actual =
    await importActual<typeof import('../utils/installation-directory')>();
  return {
    ...actual,
    resolveInstalledPackage: vi.fn(actual.resolveInstalledPackage),
  };
});

describe('getRunner', () => {
  it('uses default runner when no tasksRunnerOptions are present', () => {
    // getRunner loads the runner with a bare require, so fetch the expected
    // instance through the same channel rather than mocking the module.
    const expected = require('./default-tasks-runner').default;

    const { tasksRunner } = withEnvironmentVariables(
      {
        NX_CLOUD_ACCESS_TOKEN: undefined,
      },
      () => getRunner({}, {})
    );

    expect(tasksRunner).toEqual(expected);
  });

  it('uses nx-cloud when no tasksRunnerOptions are present and accessToken is specified', () => {
    const { tasksRunner, runnerOptions } = getRunner(
      {},
      {
        nxCloudAccessToken: 'XXXX-XXX-XXXX',
        nxCloudUrl: 'https://my-nx-cloud.app',
      }
    );

    expect(tasksRunner).toEqual(nxCloudTasksRunnerShell);
    expect(runnerOptions).toMatchInlineSnapshot(`
      {
        "accessToken": "XXXX-XXX-XXXX",
        "url": "https://my-nx-cloud.app",
      }
    `);
  });

  it('uses cloud runner when tasksRunnerOptions are not present and nxCloudId is specified', () => {
    const { tasksRunner, runnerOptions } = getRunner(
      {},
      {
        nxCloudId: 'XXXX-XXX',
        nxCloudUrl: 'https://my-nx-cloud.app',
      }
    );

    expect(tasksRunner).toEqual(nxCloudTasksRunnerShell);
    expect(runnerOptions).toMatchInlineSnapshot(`
      {
        "nxCloudId": "XXXX-XXX",
        "url": "https://my-nx-cloud.app",
      }
    `);
  });

  it('looks up the legacy nx-cloud package only inside the workspace and nx installation', () => {
    const { tasksRunner } = getRunner({}, { nxCloudId: 'XXXX-XXX' });

    expect(resolveInstalledPackage).toHaveBeenCalledWith('nx-cloud', [
      __dirname,
    ]);
    expect(tasksRunner).toEqual(nxCloudTasksRunnerShell);
  });

  it('uses cloud runner when tasksRunnerOptions are not present and accessToken is set in env', () => {
    const { tasksRunner } = withEnvironmentVariables(
      {
        NX_CLOUD_ACCESS_TOKEN: 'xxx-xx-xxx',
      },
      () => getRunner({}, {})
    );
    expect(tasksRunner).toEqual(nxCloudTasksRunnerShell);
  });

  it('uses cloud runner when tasksRunnerOptions are not present and authToken is set in env', () => {
    const { tasksRunner } = withEnvironmentVariables(
      {
        NX_CLOUD_AUTH_TOKEN: 'xxx-xx-xxx',
      },
      () => getRunner({}, {})
    );
    expect(tasksRunner).toEqual(nxCloudTasksRunnerShell);
  });

  it('does not use cloud runner when NX_NO_CLOUD=true, even if a cloud token is set in env', () => {
    const { tasksRunner } = withEnvironmentVariables(
      {
        NX_CLOUD_AUTH_TOKEN: 'xxx-xx-xxx',
        NX_NO_CLOUD: 'true',
      },
      () => getRunner({}, {})
    );
    expect(tasksRunner).not.toEqual(nxCloudTasksRunnerShell);
  });

  it('reads options from base properties if no runner options provided', () => {
    const { runnerOptions } = getRunner(
      {},
      {
        cacheDirectory: '.nx/cache',
        parallel: 3,
        useDaemonProcess: false,
        targetDefaults: {
          build: {
            cache: true,
          },
        },
      }
    );

    expect(runnerOptions).toMatchInlineSnapshot(`
      {
        "cacheDirectory": ".nx/cache",
        "parallel": 3,
        "useDaemonProcess": false,
      }
    `);
  });
});

describe('setEnvVarsBasedOnArgs', () => {
  /**
   * Streamed output interleaves between tasks, so it cannot be wrapped in the
   * collapsible log groups that CI relies on. These cover which of the two wins.
   */
  function resolveStreaming(
    env: Record<string, string | undefined>,
    nxArgs: Partial<NxArgs> = {}
  ) {
    return withEnvironmentVariables(
      {
        GITHUB_ACTIONS: undefined,
        NX_BATCH_MODE: undefined,
        NX_PREFIX_OUTPUT: undefined,
        NX_SKIP_LOG_GROUPING: undefined,
        NX_STREAM_OUTPUT: undefined,
        NX_TUI: undefined,
        ...env,
      },
      () => {
        setEnvVarsBasedOnArgs(nxArgs as NxArgs, false);
        return process.env.NX_STREAM_OUTPUT === 'true';
      }
    );
  }

  it('streams in batch mode when log grouping does not apply', () => {
    expect(resolveStreaming({ NX_BATCH_MODE: 'true' })).toBe(true);
  });

  it('does not stream in batch mode on GitHub Actions, so output can be grouped', () => {
    expect(
      resolveStreaming({ NX_BATCH_MODE: 'true', GITHUB_ACTIONS: 'true' })
    ).toBe(false);
  });

  it('does not stream for --batch on GitHub Actions', () => {
    expect(resolveStreaming({ GITHUB_ACTIONS: 'true' }, { batch: true })).toBe(
      false
    );
  });

  it('streams in batch mode on GitHub Actions when grouping is skipped', () => {
    expect(
      resolveStreaming({
        NX_BATCH_MODE: 'true',
        GITHUB_ACTIONS: 'true',
        NX_SKIP_LOG_GROUPING: 'true',
      })
    ).toBe(true);
  });

  it('streams when the user explicitly asks for it, even on GitHub Actions', () => {
    expect(
      resolveStreaming(
        { NX_BATCH_MODE: 'true', GITHUB_ACTIONS: 'true' },
        { specifiedOutputStyle: 'stream' }
      )
    ).toBe(true);
  });

  it('streams for stream-without-prefixes on GitHub Actions', () => {
    expect(
      resolveStreaming(
        { GITHUB_ACTIONS: 'true' },
        { specifiedOutputStyle: 'stream-without-prefixes' }
      )
    ).toBe(true);
  });

  it('streams when the TUI is active regardless of grouping', () => {
    expect(resolveStreaming({ GITHUB_ACTIONS: 'true', NX_TUI: 'true' })).toBe(
      true
    );
  });
});

describe('selectTasksForProjects', () => {
  const node = (name: string, targets: Record<string, any>) => ({
    name,
    type: 'lib' as const,
    data: { root: `libs/${name}`, targets },
  });
  const run = (dependsOn?: string[]) => ({
    executor: 'nx:run-commands',
    ...(dependsOn ? { dependsOn } : {}),
  });
  const projectGraph = {
    nodes: {
      app: node('app', { build: run(['^build']), test: run() }),
      lib: node('lib', { build: run(), test: run() }),
    },
    dependencies: {
      app: [{ source: 'app', target: 'lib', type: 'static' }],
      lib: [],
    },
  } as any;

  // The projects' own tasks initiate; what they pull in only runs for them.
  it("initiates the named projects' tasks of the targets, not their dependencies", () => {
    const selection = selectTasksForProjects(
      projectGraph,
      ['app'],
      { targets: ['build', 'test'] } as NxArgs,
      {},
      {},
      false
    );
    expect(Object.keys(selection.taskGraph.tasks).sort()).toEqual([
      'app:build',
      'app:test',
      'lib:build',
    ]);
    expect(selection.initiatingTaskIds.sort()).toEqual([
      'app:build',
      'app:test',
    ]);
    expect(selection.taskIds).toBeUndefined();
  });

  it.each([
    { recorded: undefined, override: undefined, deferred: false },
    { recorded: false, override: undefined, deferred: false },
    { recorded: true, override: undefined, deferred: true },
    { recorded: true, override: false, deferred: false },
    { recorded: false, override: true, deferred: true },
  ])(
    'uses the recording for deferral and sends only target settings to the runner (%o)',
    async ({ recorded, override, deferred }) => {
      const fs = new TempFs('run-ultracache');
      const db = connectToNxDb(fs.tempDir, 'ultracache');
      // The runner shell loads through Node require, outside the Vitest module graph.
      const shell =
        require.cache[
          require.resolve('../nx-cloud/nx-cloud-tasks-runner-shell')
        ]!;
      const original = shell.exports;
      const runner = vi.fn<TasksRunner>(async () => ({}));
      shell.exports = { nxCloudTasksRunnerShell: runner };
      try {
        const graph = structuredClone(projectGraph);
        if (override !== undefined) {
          graph.nodes.app.data.targets.build.ultracache = {
            includeUnstableFiles: override,
          };
        }
        graph.nodes.lib.data.targets.build.outputs = [
          '{workspaceRoot}/dist/lib',
        ];
        const nxArgs = { targets: ['build'] };
        const { taskGraph } = selectTasksForProjects(
          graph,
          ['app'],
          nxArgs,
          {},
          {},
          false
        );
        const commit = 'a'.repeat(40);
        const load = vi
          .spyOn(store, 'loadUltracacheConfigurationsForRun')
          .mockResolvedValue(
            recorded !== undefined
              ? {
                  status: 'cached',
                  configurations: new UltracacheConfigurationStore(
                    db
                  ).importEntries(commit, {
                    'app:build': {
                      commit,
                      inputs: ['dist/lib/index.js'],
                      includeUnstableFiles: recorded,
                    },
                  }),
                }
              : {
                  status: 'skipped',
                  reason: 'no-configurations',
                  message: 'first run',
                }
          );
        vi.spyOn(hashing, 'getTaskDetails').mockReturnValue(null);
        vi.spyOn(taskUtils, 'getCustomHasher').mockReturnValue(null);
        const hashTasksUpfront = vi.fn(async (tasks: Task[]) =>
          Object.fromEntries(
            tasks.map((task) => [task.id, { value: 'hash', details: {} }])
          )
        );
        vi.spyOn(taskHasher, 'createTaskHasher').mockReturnValue({
          hashTasksUpfront,
        } as any);

        await invokeTasksRunner({
          tasks: Object.values(taskGraph.tasks),
          projectGraph: graph,
          taskGraph,
          lifeCycle: {},
          nxJson: { nxCloudId: 'id' },
          nxArgs,
          initiatingProject: 'app',
          initiatingTasks: [taskGraph.tasks['app:build']],
        });

        expect(load).toHaveBeenCalledTimes(1);
        expect(
          hashTasksUpfront.mock.calls[0][0].map((task) => task.id)
        ).toEqual(deferred ? ['lib:build'] : ['app:build', 'lib:build']);
        const [tasks, , context] = runner.mock.calls[0];
        expect(context?.hashingDeferredTaskIds).toEqual(
          new Set(deferred ? ['app:build'] : [])
        );
        for (const task of tasks) {
          expect(task.ultracache).toEqual(
            task.id === 'app:build' && override !== undefined
              ? { includeUnstableFiles: override }
              : undefined
          );
          expect(context?.taskGraph?.tasks[task.id]).toBe(task);
        }
      } finally {
        shell.exports = original;
        vi.restoreAllMocks();
        closeDbConnection(db);
        fs.cleanup();
      }
    }
  );
});

describe('runTasksForCommand', () => {
  // `nx affected -t ci` runs the split tasks without `ci` or the `e2e-ci` it
  // groups, and only `e2e-ci` says they need Nx Cloud.
  it('refuses to run split tasks without Nx Cloud when their nx:noop parent is not in the graph', async () => {
    const task = (target: string) =>
      ({
        id: `e2e:${target}`,
        target: { project: 'e2e', target },
        overrides: {},
        outputs: [],
      }) as unknown as Task;
    const split = task('e2e-ci--a');
    const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
      throw new Error('exited');
    });
    vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      await withEnvironmentVariables({ NX_NO_CLOUD: 'true' }, () =>
        expect(
          runTasksForCommand(
            {
              taskGraph: {
                roots: [split.id],
                tasks: { [split.id]: split },
                dependencies: { [split.id]: [] },
                continuousDependencies: { [split.id]: [] },
              },
              initiatingTaskIds: [split.id],
              requestedTasks: [task('ci')],
              replacedNoops: [task('ci'), task('e2e-ci')],
            },
            {
              nodes: {
                e2e: {
                  name: 'e2e',
                  type: 'e2e',
                  data: {
                    root: 'e2e',
                    targets: {
                      ci: {},
                      'e2e-ci': { metadata: { nonAtomizedTarget: 'e2e' } },
                      'e2e-ci--a': {},
                    },
                  },
                },
              },
              dependencies: {},
            },
            { nxJson: {} },
            { targets: ['ci'], skipSync: true } as NxArgs,
            {},
            null,
            {},
            { excludeTaskDependencies: false, loadDotEnvFiles: false }
          )
        ).rejects.toThrow('exited')
      );
      expect(exit).toHaveBeenCalledWith(1);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('names what was asked for when only its dependencies run', async () => {
    const task = (project: string, target: string) =>
      ({
        id: `${project}:${target}`,
        target: { project, target },
        overrides: {},
        outputs: [],
      }) as unknown as Task;
    const split = task('web', 'e2e-ci--a');
    const shell =
      require.cache[
        require.resolve('../nx-cloud/nx-cloud-tasks-runner-shell')
      ]!;
    const original = shell.exports;
    shell.exports = {
      nxCloudTasksRunnerShell: async (_tasks, { lifeCycle }) => {
        await lifeCycle.startCommand();
        return {};
      },
    };
    vi.spyOn(store, 'loadUltracacheConfigurationsForRun').mockResolvedValue({
      status: 'skipped',
      reason: 'no-configurations',
      message: 'first run',
    });
    vi.spyOn(hashing, 'getTaskDetails').mockReturnValue(null);
    vi.spyOn(taskUtils, 'getCustomHasher').mockReturnValue(null);
    vi.spyOn(taskHasher, 'createTaskHasher').mockReturnValue({
      hashTasksUpfront: async () => ({
        [split.id]: { value: 'hash', details: {} },
      }),
    } as any);
    const written: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
      written.push(String(chunk));
      return true;
    });
    try {
      await withEnvironmentVariables(
        { NX_TUI: 'false', NX_NO_CLOUD: 'false', CI: 'true' },
        () =>
          runTasksForCommand(
            {
              taskGraph: {
                roots: [split.id],
                tasks: { [split.id]: split },
                dependencies: { [split.id]: [] },
                continuousDependencies: { [split.id]: [] },
              },
              initiatingTaskIds: [split.id],
              requestedTasks: [task('ci', 'all')],
            },
            {
              nodes: {
                web: {
                  name: 'web',
                  type: 'app',
                  data: { root: 'web', targets: { 'e2e-ci--a': {} } },
                },
              },
              dependencies: {},
            },
            { nxJson: { nxCloudId: 'id' } },
            {
              targets: ['lint', 'all'],
              skipSync: true,
              specifiedOutputStyle: 'static',
              resolvedOutputStyle: 'static',
            } as unknown as NxArgs,
            {},
            null,
            {},
            { excludeTaskDependencies: false, loadDotEnvFiles: false }
          )
      );
    } finally {
      shell.exports = original;
      vi.restoreAllMocks();
    }
    expect(stripVTControlCharacters(written.join(''))).toContain(
      'Running target all for project ci and 1 task it depends on'
    );
  });
});
