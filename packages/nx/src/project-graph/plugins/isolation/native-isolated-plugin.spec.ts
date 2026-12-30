import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  NativeIsolatedPluginClient,
  IsolatedPluginClientErrorCode,
  type EmitLog,
  type PluginWorkerOutput,
} from '../../../native-bindings';
import type {
  NxJsonConfiguration,
  PluginConfiguration,
} from '../../../config/nx-json';
import type { ProjectGraph } from '../../../config/project-graph';
import type { IsolatedNxPlugin } from './isolated-nx-plugin';
import { IsolatedPlugin } from './isolated-plugin';
import { NativeIsolatedPlugin } from './native-isolated-plugin';

const fakeWorker = join(__dirname, '__fixtures__', 'fake-plugin-worker.js');
const swcRegister = require.resolve('@swc-node/register');

// The real binding against a fake worker: values cross napi in both
// directions, and MessagePack crosses the socket.
describe('native isolated plugin client binding', () => {
  let dir: string;
  let clients: NativeIsolatedPluginClient[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nx-native-plugin-client-'));
    clients = [];
  });

  afterEach(() => {
    clients.forEach((client) => client.shutdown());
    rmSync(dir, { recursive: true, force: true });
  });

  function client(
    onLog?: (log: EmitLog) => void,
    onOutput?: (output: PluginWorkerOutput) => void,
    args = ['--require', swcRegister, fakeWorker]
  ) {
    const created = new NativeIsolatedPluginClient(
      {
        plugin: { plugin: 'fake-plugin', options: { a: 1 } },
        name: 'fake-plugin',
        root: dir,
        pluginPath: fakeWorker,
        shouldRegisterTSTranspiler: false,
        workspaceRoot: dir,
        worker: {
          program: process.execPath,
          args,
          socketArg: args.length,
          cwd: dir,
          env: {
            PATH: process.env.PATH ?? '',
            SWC_NODE_PROJECT: join(__dirname, '../../../../tsconfig.lib.json'),
          },
        },
      },
      onLog,
      onOutput
    );
    clients.push(created);
    return created;
  }

  const nxJsonConfiguration = {
    namedInputs: { default: ['{projectRoot}/**/*'] },
    // Keys the TS type does not declare reach the plugin.
    custom: { unicode: 'café ☕', numbers: [0, -1.5, 1e21], nothing: null },
  };

  function preTasksContext(...argv: string[]) {
    return { id: 'run', workspaceRoot: dir, nxJsonConfiguration, argv };
  }

  it('passes typed contexts and results through as values', async () => {
    const native = client();
    const loaded = await native.load();
    expect(loaded).toMatchObject({
      name: 'fake-plugin',
      createNodesPattern: '**/project.json',
      hasCreateMetadata: true,
    });

    const context = { nxJsonConfiguration, workspaceRoot: dir };
    expect(await native.createNodes(['a/project.json'], context)).toEqual([
      [
        'fake-plugin',
        'a/project.json',
        {
          projects: {
            'a/project.json': {
              name: 'a/project.json',
              metadata: { context },
            },
          },
        },
      ],
    ]);
    expect(await native.preTasksExecution(preTasksContext())).toEqual({
      FAKE: '1',
    });
  });

  it("rejects with the error value a plugin's hook threw", async () => {
    const native = client();
    await native.load();

    await expect(
      native.preTasksExecution(preTasksContext('--fail=boom'))
    ).rejects.toEqual({ name: 'PluginError', message: 'boom' });
  });

  it("forwards the worker's logs and output", async () => {
    const logs: EmitLog[] = [];
    const output: string[] = [];
    const native = client(
      (log) => logs.push(log),
      (o) => output.push(`${o.stream}:${o.chunk.toString()}`)
    );
    await native.load();
    await native.preTasksExecution(preTasksContext('--log=careful'));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(logs).toEqual([{ level: 'warn', message: 'careful' }]);
    expect(output).toEqual(['stdout:fake worker ready\n']);
  });

  it('reports a worker that exits before connecting', async () => {
    const native = client(undefined, undefined, ['-e', 'process.exit(78)']);
    const error = await native.load().catch((e) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe(
      IsolatedPluginClientErrorCode.PluginWorkerExitedBeforeConnect
    );
    expect(error.exitCode).toBe(78);
    expect(error.message).toBe(
      'Plugin worker for "fake-plugin" exited (exit code 78) before the connection was established.'
    );
  });

  it('restarts a stopped worker on the next call', async () => {
    const native = client();
    await native.load();
    const first = native.pid;
    native.shutdown();
    expect(native.alive).toBe(false);

    await native.preTasksExecution(preTasksContext());
    expect(native.alive).toBe(true);
    expect(native.pid).not.toBe(first);
  });
});

// One plugin through both clients and the real plugin-worker.ts: callers see
// the same values and the same errors.
describe('NativeIsolatedPlugin', () => {
  let root: string;
  let plugins: IsolatedNxPlugin[];

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'nx-native-isolated-plugin-'));
    writeFileSync(
      join(root, 'plugin.js'),
      `
      const { dirname } = require('path');
      module.exports = {
        name: 'parity-plugin',
        createNodes: ['**/project.json', (files, options) =>
          files.map((file) => [file, { projects: { [dirname(file)]: { name: dirname(file), tags: [options.tag] } } }])],
        createDependencies: (options, context) => {
          if (context.projects.fail) throw new Error('dependencies failed');
          return [{ source: 'a', target: 'b', type: 'static' }];
        },
        preTasksExecution: () => { process.env.PARITY = '1'; },
      };
      `
    );
    writeFileSync(
      join(root, 'post-tasks-plugin.js'),
      `
      const { writeFileSync } = require('fs');
      module.exports = {
        name: 'post-tasks-plugin',
        postTasksExecution: (options, context) => {
          writeFileSync(options.out, process.env.NX_PARITY_LATE ?? 'unset');
          writeFileSync(
            options.out + '.codes',
            JSON.stringify(Object.values(context.taskResults).map((r) => r.code))
          );
        },
      };
      `
    );
    writeFileSync(
      join(root, 'config-plugin.js'),
      `
      module.exports = {
        name: 'config-plugin',
        createNodes: ['**/project.json', (files, options, { nxJsonConfiguration }) =>
          files.map((file) => [file, { projects: { a: {
            targets: options.targets,
            metadata: { nxJsonConfiguration },
          } } }])],
      };
      `
    );
    writeFileSync(
      join(root, 'odd-results-plugin.js'),
      `
      module.exports = {
        name: 'odd-results-plugin',
        createNodes: ['**/project.json', () => [[null, { projects: {} }]]],
        createDependencies: () => '',
        createMetadata: (graph, { answer }) => answer,
        postTasksExecution: () => 5,
      };
      `
    );
    writeFileSync(
      join(root, 'odd-load-plugin.js'),
      `
      module.exports = {
        name: 5n,
        createNodes: [false, () => []],
        createMetadata: () => JSON.parse('{ "__proto__": { "metadata": {} } }'),
        postTasksExecution: () => ({ success: false }),
      };
      `
    );
    writeFileSync(
      join(root, 'bigint-name-crash-plugin.js'),
      `
      module.exports = {
        name: 5n,
        createMetadata: () => process.exit(3),
      };
      `
    );
    writeFileSync(
      join(root, 'loose-plugin.js'),
      `
      module.exports = {
        name: 'loose-plugin',
        createNodes: ['**/project.json', (files) =>
          files.map((file) => [file, { projects: null, extra: 1 }])],
        createDependencies: (options, { fileMap }) => [
          { source: 'a', target: 'b', type: 'custom' },
          { target: 'b', source: 'a' },
          { source: 'a', type: 'dynamic', target: 'b' },
          { source: 'a', target: 'b', type: 'static', sourceFile: null, extra: fileMap.projectFileMap },
        ],
        createMetadata: (graph) => ({ a: { metadata: { graph } } }),
        preTasksExecution: () => {
          process.env.LOOSE_NUMBER = 4200;
          process.env.LOOSE_BOOLEAN = true;
          process.env.LOOSE_NULL = null;
        },
      };
      `
    );
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  beforeEach(() => {
    plugins = [];
  });

  afterEach(() => plugins.forEach((plugin) => plugin.dispose()));

  async function load(
    implementation: typeof IsolatedPlugin | typeof NativeIsolatedPlugin
  ) {
    const plugin = await implementation.load(
      { plugin: './plugin.js', options: { tag: 't' } },
      root,
      0
    );
    plugins.push(plugin);
    return plugin;
  }

  async function exercise(plugin: IsolatedNxPlugin) {
    const nodes = await plugin.createNodes![1](['a/project.json'], {
      nxJsonConfiguration: {},
      workspaceRoot: root,
    });
    const dependencies = await plugin.createDependencies!({
      externalNodes: {},
      projects: {},
      nxJsonConfiguration: {},
      fileMap: { projectFileMap: {}, nonProjectFiles: [] },
      filesToProcess: { projectFileMap: {}, nonProjectFiles: [] },
      workspaceRoot: root,
    });
    // A graph session is open again, so the throw comes from the plugin.
    await plugin.createNodes![1]([], {
      nxJsonConfiguration: {},
      workspaceRoot: root,
    });
    const failure = await plugin.createDependencies!({
      externalNodes: {},
      projects: { fail: { root: 'fail' } },
      nxJsonConfiguration: {},
      fileMap: { projectFileMap: {}, nonProjectFiles: [] },
      filesToProcess: { projectFileMap: {}, nonProjectFiles: [] },
      workspaceRoot: root,
    }).catch((e) => e);
    const mutations = await plugin.preTasksExecution!({
      id: 'run',
      workspaceRoot: root,
      nxJsonConfiguration: {},
      argv: [],
    });
    return {
      name: plugin.name,
      capabilities: plugin.capabilities(),
      nodes,
      dependencies,
      failure: { message: failure.message, isError: failure instanceof Error },
      mutations,
    };
  }

  it('answers as the TS client does', async () => {
    const ts = await exercise(await load(IsolatedPlugin));
    const native = await exercise(await load(NativeIsolatedPlugin));

    expect(native).toEqual(ts);
    expect(native.nodes).toEqual([
      [
        'parity-plugin',
        'a/project.json',
        { projects: { a: { name: 'a', tags: ['t'] } } },
      ],
    ]);
    expect(native.mutations).toEqual({ PARITY: '1' });
    expect(native.failure.message).toBe('dependencies failed');
  }, 60_000);

  it('passes config on as it was written', async () => {
    const targets = {
      overridesInherited: { '...': true, cache: false },
      defersToInherited: { cache: false, '...': true },
      ultracache: { ultracache: { '...': true, mode: 'off' } },
      moreTime: { readyWhen: { '...': true, timeout: 1200000 } },
      port: { readyWhen: { '...': true, port: 4200 } },
      inputs: { inputs: [{ fileset: '{projectRoot}/a', note: 1 }] },
    };
    const nxJsonConfiguration = {
      targetDefaults: { serve: { readyWhen: { '...': true, timeout: 5 } } },
      maxCacheSize: 0,
    } as unknown as NxJsonConfiguration;

    const [ts, native] = await Promise.all(
      [IsolatedPlugin, NativeIsolatedPlugin].map(async (implementation) => {
        const plugin = await implementation.load(
          { plugin: './config-plugin.js', options: { targets } },
          root,
          0
        );
        plugins.push(plugin);
        // `toEqual` ignores key order, which decides how a spread merges.
        return JSON.stringify(
          await plugin.createNodes![1](['a/project.json'], {
            nxJsonConfiguration,
            workspaceRoot: root,
          })
        );
      })
    );

    expect(native).toBe(ts);
    expect(JSON.parse(native)[0][2].projects.a).toEqual({
      targets,
      metadata: { nxJsonConfiguration },
    });
  }, 60_000);

  it('passes on values outside their declared types', async () => {
    const fileMap = {
      projectFileMap: {
        a: [{ file: 'a.ts', hash: '1', deps: ['b', ['npm:x', 'custom']] }],
      },
      nonProjectFiles: [],
    };
    const graph = {
      nodes: {
        a: { name: 'a', extra: 1, type: 'custom', data: { root: 'a' } },
      },
      dependencies: {
        a: [{ target: 'b', extra: 1, source: 'a', type: 'static' }],
      },
      extra: 1,
    } as unknown as ProjectGraph;
    const context = { nxJsonConfiguration: {}, workspaceRoot: root };

    const [ts, native] = await Promise.all(
      [IsolatedPlugin, NativeIsolatedPlugin].map(async (implementation) => {
        const plugin = await implementation.load(
          { plugin: './loose-plugin.js' },
          root,
          0
        );
        plugins.push(plugin);
        const nodes = await plugin.createNodes![1](['a/project.json'], context);
        const dependencies = await plugin.createDependencies!({
          ...context,
          externalNodes: {},
          projects: {},
          fileMap,
          filesToProcess: fileMap,
        });
        const metadata = await plugin.createMetadata!(graph, context);
        const mutations = await plugin.preTasksExecution!({
          ...context,
          id: 'run',
          argv: [],
        });
        return JSON.stringify(
          { nodes, dependencies, metadata, mutations },
          null,
          2
        );
      })
    );

    expect(native).toBe(ts);
    const answers = JSON.parse(native);
    expect(answers.dependencies[0].type).toBe('custom');
    expect(answers.dependencies[3].extra).toEqual(fileMap.projectFileMap);
    expect(answers.metadata.a.metadata.graph).toEqual(graph);
    expect(answers.mutations).toEqual({
      LOOSE_NUMBER: 4200,
      LOOSE_BOOLEAN: true,
      LOOSE_NULL: null,
    });
  }, 60_000);

  // A plugin with nothing to add returns `enabled && {...}` or `[]`.
  it('passes on a whole result outside its declared type', async () => {
    const metadata = [false, [], '', 0];
    const context = { nxJsonConfiguration: {}, workspaceRoot: root };

    const [ts, native] = await Promise.all(
      [IsolatedPlugin, NativeIsolatedPlugin].map((implementation) =>
        Promise.all(
          metadata.map(async (answer) => {
            const plugin = await implementation.load(
              { plugin: './odd-results-plugin.js', options: { answer } },
              root,
              0
            );
            plugins.push(plugin);
            return [
              await plugin.createNodes![1](['a/project.json'], context),
              await plugin.createDependencies!({
                ...context,
                externalNodes: {},
                projects: {},
                fileMap: { projectFileMap: {}, nonProjectFiles: [] },
                filesToProcess: { projectFileMap: {}, nonProjectFiles: [] },
              }),
              await plugin.createMetadata!(
                { nodes: {}, dependencies: {} },
                context
              ),
              await plugin.postTasksExecution!({
                ...context,
                id: 'run',
                argv: [],
                taskResults: {},
                startTime: 0,
                endTime: 1,
              }),
            ];
          })
        )
      )
    );

    expect(native).toEqual(ts);
    expect(native).toEqual(
      metadata.map((answer) => [
        [['odd-results-plugin', null, { projects: {} }]],
        '',
        answer,
        undefined,
      ])
    );
  }, 60_000);

  // `createNodes: [enabled && '**/x', fn]` is how a plugin turns itself off.
  it('loads a plugin whose name, pattern or file filters are off their types', async () => {
    const context = { nxJsonConfiguration: {}, workspaceRoot: root };
    const [ts, native] = await Promise.all(
      [IsolatedPlugin, NativeIsolatedPlugin].map(async (implementation) => {
        const plugin = await implementation.load(
          {
            plugin: './odd-load-plugin.js',
            include: 'a/*',
            exclude: [1],
          } as unknown as PluginConfiguration,
          root,
          0
        );
        plugins.push(plugin);
        const { name, include, exclude, createNodes } = plugin;
        const metadata = await plugin.createMetadata!(
          { nodes: {}, dependencies: {} },
          context
        );
        const answer = await plugin.postTasksExecution!({
          ...context,
          id: 'run',
          argv: [],
          taskResults: {},
          startTime: 0,
          endTime: 1,
        });
        return {
          name,
          include,
          exclude,
          createNodes,
          metadata: Object.entries(metadata),
          answer,
        };
      })
    );

    expect(native).toEqual(ts);
    expect(native).toEqual({
      name: '5',
      include: 'a/*',
      exclude: [1],
      createNodes: undefined,
      metadata: [['__proto__', { metadata: {} }]],
      answer: undefined,
    });
  }, 60_000);

  it('names a plugin whose name is not a string when its worker dies', async () => {
    const [ts, native] = await Promise.all(
      [IsolatedPlugin, NativeIsolatedPlugin].map(async (implementation) => {
        const plugin = await implementation.load(
          { plugin: './bigint-name-crash-plugin.js' },
          root,
          0
        );
        plugins.push(plugin);
        const failure = await plugin.createMetadata!(
          { nodes: {}, dependencies: {} },
          { nxJsonConfiguration: {}, workspaceRoot: root }
        ).catch((e) => e);
        return failure.message;
      })
    );

    expect(native).toBe(ts);
    expect(native).toBe('Plugin worker "5" exited unexpectedly (exit code 3).');
  }, 60_000);

  it.each(['the call', 'setWorkerEnv'])(
    'restarts a worker that stops unseen with the environment as of %s',
    async (source) => {
      const out = join(root, 'unseen.out');
      const plugin = await NativeIsolatedPlugin.load(
        { plugin: './post-tasks-plugin.js', options: { out } },
        root,
        0
      );
      plugins.push(plugin);
      const client = (
        plugin as unknown as { client: NativeIsolatedPluginClient }
      ).client;
      const context = {
        id: 'run',
        workspaceRoot: root,
        nxJsonConfiguration: {},
        taskResults: {},
        argv: [],
        startTime: 0,
        endTime: 1,
      };
      process.env.NX_PARITY_LATE = '1';
      try {
        if (source === 'the call') {
          // JS can see a worker as alive just after it stopped.
          vi.spyOn(client, 'alive', 'get').mockReturnValue(true);
          await plugin.postTasksExecution!(context);
        } else {
          await plugin.setWorkerEnv({ NX_PARITY_LATE: '1' });
          await client.postTasksExecution(context);
        }
        expect(readFileSync(out, 'utf8')).toBe('1');
      } finally {
        delete process.env.NX_PARITY_LATE;
      }
    },
    60_000
  );

  it('passes on the exit code of a task that crashed on Windows', async () => {
    const out = join(root, 'crash.out');
    const plugin = await NativeIsolatedPlugin.load(
      { plugin: './post-tasks-plugin.js', options: { out } },
      root,
      0
    );
    plugins.push(plugin);

    await plugin.postTasksExecution!({
      id: 'run',
      workspaceRoot: root,
      nxJsonConfiguration: {},
      taskResults: {
        'a:build': {
          task: {
            id: 'a:build',
            target: { project: 'a', target: 'build' },
            overrides: {},
            outputs: [],
            cache: false,
          },
          status: 'failure',
          code: 0xc0000005,
        },
      },
      argv: [],
      startTime: 0,
      endTime: 1,
    });

    expect(readFileSync(`${out}.codes`, 'utf8')).toBe('[3221225477]');
  }, 60_000);

  // Without the daemon, preTasksExecution's env lands in process.env after a
  // postTasksExecution-only worker has already stopped.
  it.each([
    { implementation: IsolatedPlugin },
    { implementation: NativeIsolatedPlugin },
  ])(
    '$implementation.name restarts a worker with the environment as it is now',
    async ({ implementation }) => {
      const out = join(root, `${implementation.name}.out`);
      const plugin = await implementation.load(
        { plugin: './post-tasks-plugin.js', options: { out } },
        root,
        0
      );
      plugins.push(plugin);
      process.env.NX_PARITY_LATE = '1';
      try {
        await plugin.postTasksExecution!({
          id: 'run',
          workspaceRoot: root,
          nxJsonConfiguration: {},
          taskResults: {},
          argv: [],
          startTime: 0,
          endTime: 1,
        });
      } finally {
        delete process.env.NX_PARITY_LATE;
      }
      expect(readFileSync(out, 'utf8')).toBe('1');
    },
    60_000
  );
});
