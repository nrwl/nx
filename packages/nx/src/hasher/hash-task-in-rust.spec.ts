import { join } from 'path';
import type { NxJsonConfiguration } from '../config/nx-json';
import type { ProjectGraph } from '../config/project-graph';
import type { Task, TaskGraph } from '../config/task-graph';
import { TempFs } from '../internal-testing-utils/temp-fs';
import {
  type NxWorkspaceFilesExternals,
  NxTaskHistory,
  TaskDetails,
  type TaskInputInfo,
} from '../native';
import { ProjectGraphBuilder } from '../project-graph/project-graph-builder';
import { retrieveWorkspaceFiles } from '../project-graph/utils/retrieve-workspace-files';
import { createTaskGraph } from '../tasks-runner/create-task-graph';
import { getTaskIOService } from '../tasks-runner/task-io-service';
import { getDbConnection } from '../utils/db-connection';
import { hashTasksThatDoNotDependOnOutputsOfOtherTasks } from './hash-task';
import { InProcessTaskHasher } from './task-hasher';

vi.mock('../tasks-runner/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tasks-runner/utils')>()),
  // The real lookup reads this repo's built `packages/nx/dist` executor schema.
  getCustomHasher: (task: Task) =>
    task.target.target === 'custom' ? () => null : null,
}));
const rustDriver = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../native')>();
  return {
    ...actual,
    hashTasksUpfrontInProcess: (
      ...args: Parameters<typeof actual.hashTasksUpfrontInProcess>
    ) => {
      rustDriver.calls++;
      return actual.hashTasksUpfrontInProcess(...args);
    },
  };
});

type Driver = 'js' | 'rust';
type GraphArgs = {
  targets: string[];
  configuration?: string;
  overrides?: Record<string, unknown>;
};

describe('hashTasksThatDoNotDependOnOutputsOfOtherTasks in Rust', () => {
  const nxJson: NxJsonConfiguration = {
    namedInputs: {
      default: ['{projectRoot}/**/*'],
      production: ['default', '!{projectRoot}/**/*.spec.ts'],
      withOutputs: ['default', { dependentTasksOutputFiles: '**/*.d.ts' }],
    },
  };
  const env: Record<string, string> = {
    NX_LOAD_DOT_ENV_FILES: 'true',
    FROM_PROCESS_ENV: 'process',
    // As if Nx had loaded the root `.env` on start
    IN_ROOT_AND_PROJECT: 'root',
  };
  const savedEnv: Record<string, string | undefined> = {};
  const inputsSeen: TaskInputInfo[] = [];
  let tempFs: TempFs;
  let projectGraph: ProjectGraph;
  let rustReferences: NxWorkspaceFilesExternals;
  let dbs = 0;

  beforeAll(async () => {
    for (const name of [...Object.keys(env), 'NX_NATIVE_EXPERIMENT']) {
      savedEnv[name] = process.env[name];
    }
    Object.assign(process.env, env);
    tempFs = new TempFs('HashTaskInRust');
    await tempFs.createFiles({
      'nx.json': JSON.stringify(nxJson),
      'package.json': JSON.stringify({ name: 'workspace' }),
      '.env': 'FROM_ROOT_ENV=root\nIN_ROOT_AND_PROJECT=root',
      'libs/lib/src/index.ts': 'lib',
      'libs/lib/src/index.spec.ts': 'lib spec',
      'apps/app/src/main.ts': 'app',
      'apps/app/.env': 'FROM_PROJECT_ENV=project\nIN_ROOT_AND_PROJECT=project',
      'apps/app/.env.envy': 'FROM_TARGET_ENV=target',
      'apps/app/.env.e2e': 'FROM_OWNER_ENV=owner',
      'apps/app/.env.production': 'FROM_CONFIGURATION_ENV=configuration',
    });
    const outputsOf = (project: string) => [`{workspaceRoot}/dist/${project}`];
    const builder = new ProjectGraphBuilder();
    builder.addNode({
      name: 'lib',
      type: 'lib',
      data: {
        root: 'libs/lib',
        targets: {
          build: {
            executor: 'nx:run-commands',
            inputs: ['production', { env: 'FROM_PROCESS_ENV' }],
            outputs: outputsOf('lib'),
          },
        },
      },
    });
    builder.addNode({
      name: 'app',
      type: 'app',
      data: {
        root: 'apps/app',
        metadata: { targetGroups: { 'E2E (CI)': ['e2e-ci--a'] } },
        targets: {
          build: {
            executor: 'nx:run-commands',
            dependsOn: ['^build'],
            inputs: ['production', '^production'],
            outputs: outputsOf('app'),
            configurations: { production: {} },
          },
          // Its own inputs read its dependency's outputs
          typecheck: {
            executor: 'nx:run-commands',
            dependsOn: ['^build'],
            inputs: ['default', { dependentTasksOutputFiles: '**/*.d.ts' }],
          },
          // Declares the same input, with nothing to read it from
          lint: {
            executor: 'nx:run-commands',
            inputs: ['default', { dependentTasksOutputFiles: '**/*.d.ts' }],
          },
          // Reads outputs only through its dependency's named input
          test: {
            executor: 'nx:run-commands',
            dependsOn: ['build'],
            inputs: ['default', '^withOutputs'],
          },
          custom: { executor: 'nx:run-commands' },
          envy: {
            executor: 'nx:run-commands',
            inputs: [
              { env: 'FROM_PROCESS_ENV' },
              { env: 'FROM_ROOT_ENV' },
              { env: 'FROM_PROJECT_ENV' },
              { env: 'FROM_TARGET_ENV' },
              { env: 'FROM_CONFIGURATION_ENV' },
              { env: 'IN_ROOT_AND_PROJECT' },
            ],
            configurations: { production: {} },
          },
          'e2e-ci--a': {
            executor: 'nx:run-commands',
            inputs: [{ env: 'FROM_OWNER_ENV' }],
            metadata: { nonAtomizedTarget: 'e2e' },
          },
        },
      },
    });
    builder.addImplicitDependency('app', 'lib');
    projectGraph = builder.getUpdatedProjectGraph();
    rustReferences = (
      await retrieveWorkspaceFiles(tempFs.tempDir, {
        'libs/lib': 'lib',
        'apps/app': 'app',
      })
    ).rustReferences;
    getTaskIOService().subscribeToTaskInputs((info) => inputsSeen.push(info));
  });

  afterAll(() => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    tempFs.cleanup();
  });

  const allTargets = [
    'build',
    'typecheck',
    'lint',
    'test',
    'custom',
    'envy',
    'e2e-ci--a',
  ];

  async function hash(
    driver: Driver,
    { targets, configuration, overrides = {} }: GraphArgs,
    subset?: (taskGraph: TaskGraph) => Task[]
  ) {
    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['app', 'lib'],
      targets,
      configuration,
      overrides
    );
    const db = getDbConnection({
      directory: join(tempFs.tempDir, 'db'),
      dbName: `details-${dbs++}`,
    });
    process.env.NX_NATIVE_EXPERIMENT = String(driver === 'rust');
    const callsBefore = rustDriver.calls;
    inputsSeen.length = 0;
    const deferred = await hashTasksThatDoNotDependOnOutputsOfOtherTasks(
      new InProcessTaskHasher(projectGraph, nxJson, rustReferences, {}),
      projectGraph,
      taskGraph,
      nxJson,
      new TaskDetails(db),
      undefined,
      subset?.(taskGraph)
    );
    expect(rustDriver.calls - callsBefore).toBe(driver === 'rust' ? 1 : 0);

    const tasks = Object.values(taskGraph.tasks);
    const hashed = tasks.filter((task) => task.hash);
    // A run is only timed under the target its hash was recorded with
    const history = new NxTaskHistory(db);
    history.recordTaskRuns(
      hashed.map((task) => ({
        hash: task.hash,
        status: 'success',
        code: 0,
        start: 0,
        end: 1,
      }))
    );
    return {
      deferred: [...deferred].sort(),
      hashes: Object.fromEntries(
        tasks.map((task) => [
          task.id,
          { hash: task.hash, hashDetails: task.hashDetails },
        ])
      ),
      recorded: Object.keys(
        history.getEstimatedTaskTimings(tasks.map((task) => task.target))
      ).sort(),
      inputs: inputsSeen
        .map(({ taskId, inputs }) => ({
          taskId,
          inputs: Object.fromEntries(
            Object.entries(inputs).map(([kind, values]) => [
              kind,
              [...values].sort(),
            ])
          ),
        }))
        .sort((a, b) => a.taskId.localeCompare(b.taskId)),
    };
  }

  async function hashBothWays(
    args: GraphArgs,
    subset?: (taskGraph: TaskGraph) => Task[]
  ) {
    const js = await hash('js', args, subset);
    const rust = await hash('rust', args, subset);
    expect(rust).toEqual(js);
    return rust;
  }

  it('should hash, defer and record the same tasks as the JS driver', async () => {
    const { deferred, hashes, recorded, inputs } = await hashBothWays({
      targets: allTargets,
    });

    expect(deferred).toEqual(['app:custom', 'app:test', 'app:typecheck']);
    const hashed = [
      'app:build',
      'app:e2e-ci--a',
      'app:envy',
      'app:lint',
      'lib:build',
    ];
    expect(recorded).toEqual(hashed);
    expect(inputs.map((i) => i.taskId)).toEqual(hashed);
    for (const id of hashed) {
      expect(hashes[id].hash).toEqual(expect.any(String));
      expect(hashes[id].hashDetails).toEqual({
        command: expect.any(String),
        nodes: expect.any(Object),
        implicitDeps: {},
        runtime: {},
      });
    }
    for (const id of deferred) {
      expect(hashes[id]).toEqual({ hash: undefined, hashDetails: undefined });
    }
  });

  it('should read each task env as the JS driver does', async () => {
    const { hashes } = await hashBothWays({ targets: ['envy', 'e2e-ci--a'] });
    const unset = hashes['app:e2e-ci--a'].hashDetails.nodes[
      'env:NX_CLOUD_ENCRYPTION_KEY'
    ] as string;

    const envy = hashes['app:envy'].hashDetails.nodes;
    for (const name of [
      'FROM_PROCESS_ENV',
      'FROM_ROOT_ENV',
      'FROM_PROJECT_ENV',
      'FROM_TARGET_ENV',
      'IN_ROOT_AND_PROJECT',
    ]) {
      expect(envy[`env:${name}`]).not.toEqual(unset);
    }
    expect(envy['env:FROM_CONFIGURATION_ENV']).toEqual(unset);
    // The project's file wins once the root file's value is unloaded
    expect(envy['env:IN_ROOT_AND_PROJECT']).not.toEqual(
      envy['env:FROM_ROOT_ENV']
    );
    expect(
      hashes['app:e2e-ci--a'].hashDetails.nodes['env:FROM_OWNER_ENV']
    ).not.toEqual(unset);
  });

  it("should load a configuration's env files and hash it into the command", async () => {
    const { hashes } = await hashBothWays({
      targets: ['build', 'envy'],
      configuration: 'production',
    });
    const plain = await hash('rust', { targets: ['build', 'envy'] });

    const envy = hashes['app:envy:production'].hashDetails;
    expect(envy.nodes['env:FROM_CONFIGURATION_ENV']).not.toEqual(
      plain.hashes['app:envy'].hashDetails.nodes['env:FROM_CONFIGURATION_ENV']
    );
    expect(hashes['app:build:production'].hashDetails.command).not.toEqual(
      plain.hashes['app:build'].hashDetails.command
    );
  });

  it('should hash overrides into the command as the JS driver does', async () => {
    const overrides = {
      watch: false,
      nested: { z: 1, a: [2, 'three'] },
      __overrides_unparsed__: ['--watch=false'],
    };
    const { hashes } = await hashBothWays({ targets: allTargets, overrides });
    const plain = await hash('rust', { targets: allTargets });

    expect(hashes['app:build'].hashDetails.nodes).toEqual(
      plain.hashes['app:build'].hashDetails.nodes
    );
    expect(hashes['app:build'].hashDetails.command).not.toEqual(
      plain.hashes['app:build'].hashDetails.command
    );
    expect(hashes['app:build'].hash).not.toEqual(
      plain.hashes['app:build'].hash
    );
  });

  it('should hash only the tasks an agent runs', async () => {
    const { deferred, hashes, recorded } = await hashBothWays(
      { targets: allTargets },
      (taskGraph) => [
        taskGraph.tasks['app:typecheck'],
        taskGraph.tasks['app:build'],
      ]
    );

    expect(deferred).toEqual(['app:typecheck']);
    expect(recorded).toEqual(['app:build']);
    expect(hashes['lib:build'].hash).toBeUndefined();
  });
});
