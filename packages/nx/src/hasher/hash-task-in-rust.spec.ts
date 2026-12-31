import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createServer, type Server, type Socket } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import type { NxJsonConfiguration } from '../config/nx-json';
import type { ProjectGraph } from '../config/project-graph';
import type { Task, TaskGraph } from '../config/task-graph';
import { NativeDaemonClient } from '../daemon/client/native-client';
import { expandTaskEnvs } from '../daemon/message-types/task-envs';
import { serializeWithFallback } from '../daemon/socket-utils';
import { TempFs } from '../internal-testing-utils/temp-fs';
import {
  daemonEnabled,
  forgetDaemonEnablement,
  type NxWorkspaceFilesExternals,
  NxTaskHistory,
  TaskDetails,
  type TaskInputInfo,
} from '../native';
import { ProjectGraphBuilder } from '../project-graph/project-graph-builder';
import { retrieveWorkspaceFiles } from '../project-graph/utils/retrieve-workspace-files';
import { createTaskGraph } from '../tasks-runner/create-task-graph';
import { getTaskIOService } from '../tasks-runner/task-io-service';
import {
  consumeMessagesFromSocket,
  messageFormat,
  parseMessage,
  writeMessage,
} from '../utils/consume-messages-from-socket';
import { getDbConnection } from '../utils/db-connection';
import { nxVersion } from '../utils/versions';
import {
  hashTasksThatDoNotDependOnOutputsOfOtherTasks,
  upfrontHashesOf,
} from './hash-task';
import {
  createGlobalTaskHasher,
  DaemonBasedTaskHasher,
  InProcessTaskHasher,
} from './task-hasher';

vi.mock('../tasks-runner/utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../tasks-runner/utils')>()),
  // The real lookup reads this repo's built `packages/nx/dist` executor schema.
  getCustomHasher: (task: Task) =>
    task.target.target === 'custom' ? () => null : null,
}));
const rustDriver = vi.hoisted(() => ({ 'in-process': 0, daemon: 0 }));
const binding = vi.hoisted(() => ({ isWasm: false }));
vi.mock('../native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../native')>();
  return {
    ...actual,
    get IS_WASM() {
      return binding.isWasm;
    },
    hashTasksUpfront: (...args: Parameters<typeof actual.hashTasksUpfront>) => {
      // JS hands over the daemon's task graph only for the daemon's hasher
      rustDriver[args[1].daemonTaskGraph ? 'daemon' : 'in-process']++;
      return actual.hashTasksUpfront(...args);
    },
  };
});

type Driver = 'js' | 'rust';
/** Where the hasher runs: in this process, or in a daemon the test fakes */
type Hashing = 'in-process' | 'daemon';
const hashings: Hashing[] = ['in-process', 'daemon'];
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
  let subscribedToInputs = false;
  let tempFs: TempFs;
  let projectGraph: ProjectGraph;
  let rustReferences: NxWorkspaceFilesExternals;
  let dbs = 0;
  let daemonDir: string;
  let daemon: Server;
  let daemonSockets: Socket[];
  let daemonClient: NativeDaemonClient;
  let daemonRequests: any[];
  /** What the daemon answers instead of hashing */
  let daemonReply: unknown;

  // Hashes as `handleHashTasksUpfront` does, on a real socket
  async function startDaemon() {
    daemonDir = mkdtempSync(join(tmpdir(), 'nx-upfront-'));
    const socketPath = join(daemonDir, 's', 'd.sock');
    mkdirSync(join(daemonDir, 'data', 'd'), { recursive: true });
    mkdirSync(join(daemonDir, 's'));
    chmodSync(join(daemonDir, 's'), 0o700);
    process.env.NX_WORKSPACE_DATA_DIRECTORY = join(daemonDir, 'data');
    writeFileSync(
      join(daemonDir, 'data', 'd', 'server-process.json'),
      JSON.stringify({
        processId: process.pid,
        socketPath,
        nxVersion,
        nativeExperiment: true,
      })
    );
    daemonSockets = [];
    daemonRequests = [];
    daemon = createServer((socket) => {
      daemonSockets.push(socket);
      socket.on(
        'data',
        consumeMessagesFromSocket(async (message) => {
          const request = parseMessage<any>(message);
          daemonRequests.push(request);
          const reply =
            daemonReply ??
            (await new InProcessTaskHasher(
              projectGraph,
              nxJson,
              rustReferences,
              request.runnerOptions
            ).hashTasksUpfront(
              request.tasks,
              request.taskGraph,
              expandTaskEnvs(request.taskEnvs),
              request.cwd,
              request.collectInputs
            ));
          writeMessage(
            socket,
            serializeWithFallback(reply, messageFormat(message))
          );
        })
      );
    });
    await new Promise<void>((resolve) => daemon.listen(socketPath, resolve));
    // The client reads the experiment's mode when it is made
    process.env.NX_NATIVE_EXPERIMENT = 'true';
    daemonClient = new NativeDaemonClient();
    daemonClient.nativeBinding();
  }

  beforeAll(async () => {
    for (const name of [
      ...Object.keys(env),
      'NX_DAEMON',
      'NX_NATIVE_EXPERIMENT',
      'NX_WORKSPACE_DATA_DIRECTORY',
    ]) {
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
      'apps/app/.env.lint': 'FROM_LINT_ENV=$LINT_VALUE',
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
    // Set once the files are read in this process. The drivers send every env, so it stays put.
    process.env.NX_DAEMON = 'true';
    await startDaemon();
  });

  beforeEach(() => {
    daemonReply = undefined;
  });

  afterAll(async () => {
    daemonClient.reset();
    daemonSockets.forEach((socket) => socket.destroy());
    await new Promise((resolve) => daemon.close(resolve));
    rmSync(daemonDir, { recursive: true, force: true });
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

  // The variable that picks the driver is in every env the drivers send
  function withoutDriverSwitch(envs: Record<string, NodeJS.ProcessEnv>) {
    return Object.fromEntries(
      Object.entries(envs).map(([taskId, env]) => [
        taskId,
        { ...env, NX_NATIVE_EXPERIMENT: undefined },
      ])
    );
  }

  /**
   * What `createTaskHasher` returns: for the Rust driver, the hasher over the
   * one Rust builds from the daemon decision and the workspace files it read
   */
  function hasherFor(driver: Driver, hashing: Hashing) {
    const runnerOptions = hashing === 'daemon' ? { parallel: 3 } : {};
    if (driver === 'rust') {
      // With NX_DAEMON on, only a version mismatch turns the daemon off
      forgetDaemonEnablement();
      daemonEnabled(tempFs.tempDir, () => ({
        versionMismatch: hashing !== 'daemon',
        useDaemonProcess: undefined,
      }));
      return createGlobalTaskHasher(
        daemonClient,
        projectGraph,
        nxJson,
        runnerOptions
      );
    }
    return hashing === 'daemon'
      ? new DaemonBasedTaskHasher(daemonClient, runnerOptions)
      : new InProcessTaskHasher(
          projectGraph,
          nxJson,
          rustReferences,
          runnerOptions
        );
  }

  async function hash(
    driver: Driver,
    hashing: Hashing,
    { targets, configuration, overrides = {} }: GraphArgs,
    subset?: (taskGraph: TaskGraph) => Task[],
    skipHashDetails?: boolean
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
    const callsBefore = { ...rustDriver };
    inputsSeen.length = 0;
    daemonRequests.length = 0;
    const deferred = await hashTasksThatDoNotDependOnOutputsOfOtherTasks(
      hasherFor(driver, hashing),
      projectGraph,
      taskGraph,
      nxJson,
      new TaskDetails(db),
      undefined,
      subset?.(taskGraph),
      skipHashDetails
    );
    const other = hashing === 'daemon' ? 'in-process' : 'daemon';
    expect(rustDriver[hashing] - callsBefore[hashing]).toBe(
      driver === 'rust' ? 1 : 0
    );
    expect(rustDriver[other]).toBe(callsBefore[other]);

    const tasks = Object.values(taskGraph.tasks);
    const hashed = tasks.filter((task) => task.hash);
    // Only the Rust driver leaves the native orchestrator what it hashed
    const upfront = upfrontHashesOf(deferred);
    expect(!!upfront?.handle).toBe(driver === 'rust');
    if (upfront) {
      expect(
        Object.fromEntries(
          Object.entries(upfront.hashes).map(([id, hash]) => [id, hash.value])
        )
      ).toEqual(Object.fromEntries(hashed.map((task) => [task.id, task.hash])));
    }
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
      requests: daemonRequests.map(
        ({ type, runnerOptions, tasks, taskGraph, taskEnvs, ...rest }) => ({
          type,
          runnerOptions,
          tasks,
          taskGraph,
          envs: withoutDriverSwitch(expandTaskEnvs(taskEnvs)),
          cwd: rest.cwd,
          collectInputs: rest.collectInputs,
        })
      ),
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

  /** The hash a driver set on each task */
  const hashValues = ({ hashes }: Awaited<ReturnType<typeof hash>>) =>
    Object.entries(hashes).map(([id, { hash }]) => [id, hash]);

  // A subscription to task inputs cannot be dropped, so this runs before the first
  describe.each(hashings)(
    '%s hasher, when nothing reads the hash details',
    (hashing) => {
      it('should leave them in Rust', async () => {
        const args = { targets: allTargets };
        const js = await hash('js', hashing, args);
        const rust = await hash('rust', hashing, args, undefined, true);

        expect(hashValues(rust)).toEqual(hashValues(js));
        expect(rust.deferred).toEqual(js.deferred);
        expect(rust.recorded).toEqual(js.recorded);
        expect(js.hashes['app:build'].hashDetails).toBeDefined();
        for (const { hashDetails } of Object.values(rust.hashes)) {
          expect(hashDetails).toBeUndefined();
        }
      });
    }
  );

  describe.each(hashings)('%s hasher', (hashing) => {
    beforeAll(() => {
      if (!subscribedToInputs) {
        subscribedToInputs = true;
        getTaskIOService().subscribeToTaskInputs((info) =>
          inputsSeen.push(info)
        );
      }
    });

    async function hashBothWays(
      args: GraphArgs,
      subset?: (taskGraph: TaskGraph) => Task[]
    ) {
      const js = await hash('js', hashing, args, subset);
      const rust = await hash('rust', hashing, args, subset);
      expect(rust).toEqual(js);
      expect(rust.requests).toHaveLength(hashing === 'daemon' ? 1 : 0);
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
      const plain = await hash('rust', hashing, { targets: ['build', 'envy'] });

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
      const plain = await hash('rust', hashing, { targets: allTargets });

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

    it('should still report inputs when nothing reads the hash details', async () => {
      const args = { targets: allTargets };
      const js = await hash('js', hashing, args);
      const rust = await hash('rust', hashing, args, undefined, true);

      expect(rust.inputs).toEqual(js.inputs);
      expect(rust.inputs).not.toEqual([]);
      expect(hashValues(rust)).toEqual(hashValues(js));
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

    // Not compared with the JS driver, which expands this value forever
    it('should leave only the task whose env cannot be built to hash at run time', async () => {
      const args = { targets: allTargets };
      const plain = await hash('rust', hashing, args);
      expect(plain.hashes['app:lint'].hash).toEqual(expect.any(String));

      process.env.LINT_VALUE = '$&';
      const rust = await hash('rust', hashing, args).finally(
        () => delete process.env.LINT_VALUE
      );

      expect(rust.deferred).toEqual([...plain.deferred, 'app:lint'].sort());
      expect(Object.fromEntries(hashValues(rust))).toEqual({
        ...Object.fromEntries(hashValues(plain)),
        'app:lint': undefined,
      });
    });
  });

  it('should hash with the JS driver on WASM, which has no native orchestrator', async () => {
    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['app'],
      ['build'],
      undefined,
      {}
    );
    const callsBefore = { ...rustDriver };
    process.env.NX_NATIVE_EXPERIMENT = 'true';
    binding.isWasm = true;

    const deferred = await hashTasksThatDoNotDependOnOutputsOfOtherTasks(
      new InProcessTaskHasher(projectGraph, nxJson, rustReferences, {}),
      projectGraph,
      taskGraph,
      nxJson,
      null
    ).finally(() => (binding.isWasm = false));

    expect(rustDriver).toEqual(callsBefore);
    expect(upfrontHashesOf(deferred)).toBeUndefined();
    expect(Object.values(taskGraph.tasks).some((task) => task.hash)).toBe(true);
  });

  it('should hash with the JS driver for a hasher that is no longer the global one', async () => {
    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['app'],
      ['build'],
      undefined,
      {}
    );
    process.env.NX_NATIVE_EXPERIMENT = 'true';
    const earlier = hasherFor('rust', 'in-process');
    hasherFor('rust', 'in-process');
    const callsBefore = { ...rustDriver };

    const deferred = await hashTasksThatDoNotDependOnOutputsOfOtherTasks(
      earlier,
      projectGraph,
      taskGraph,
      nxJson,
      null
    );

    expect(rustDriver).toEqual(callsBefore);
    expect(upfrontHashesOf(deferred)).toBeUndefined();
    expect(Object.values(taskGraph.tasks).some((task) => task.hash)).toBe(true);
  });

  it('should still hash in Rust after a hasher is made that Rust did not build', async () => {
    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['app'],
      ['build'],
      undefined,
      {}
    );
    process.env.NX_NATIVE_EXPERIMENT = 'true';
    const global = hasherFor('rust', 'in-process');
    new InProcessTaskHasher(projectGraph, nxJson, rustReferences, {});
    const callsBefore = { ...rustDriver };

    await hashTasksThatDoNotDependOnOutputsOfOtherTasks(
      global,
      projectGraph,
      taskGraph,
      nxJson,
      null
    );

    expect(rustDriver).toEqual({
      ...callsBefore,
      'in-process': callsBefore['in-process'] + 1,
    });
  });

  it('should build no global task hasher before the daemon decision is made', () => {
    forgetDaemonEnablement();

    expect(() =>
      createGlobalTaskHasher(daemonClient, projectGraph, nxJson, {})
    ).toThrow(
      'The daemon decision is not made, so the global task hasher cannot be built'
    );
  });

  it("should fail with the daemon's error as the JS driver does", async () => {
    daemonReply = { error: { name: 'SomeError', message: 'boom' } };
    const failure = (driver: Driver) =>
      hash(driver, 'daemon', { targets: ['build'] }).catch((e) => e);

    const js = await failure('js');

    expect(js).toEqual({ name: 'SomeError', message: 'boom' });
    expect(await failure('rust')).toEqual(js);
  });
});
