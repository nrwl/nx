import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  NativePluginWorkerHost,
  PluginHostErrorCode,
  type PluginWorkerLog,
  type PluginWorkerOutput,
} from '../../../native';
import type { IsolatedNxPlugin } from './isolated-nx-plugin';
import { IsolatedPlugin, type PluginWorkerSpawn } from './isolated-plugin';
import { NativeIsolatedPlugin } from './native-isolated-plugin';

const fakeWorker = join(__dirname, '__fixtures__', 'fake-plugin-worker.js');
const swcRegister = require.resolve('@swc-node/register');

// The real binding against a fake worker: values cross napi in both
// directions and only the socket carries JSON.
describe('native plugin worker host binding', () => {
  let dir: string;
  let workers = 0;
  let hosts: NativePluginWorkerHost[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nx-native-plugin-host-'));
    hosts = [];
  });

  afterEach(() => {
    hosts.forEach((host) => host.shutdown());
    rmSync(dir, { recursive: true, force: true });
  });

  function host(
    onLog?: (log: PluginWorkerLog) => void,
    onOutput?: (output: PluginWorkerOutput) => void
  ) {
    const created = new NativePluginWorkerHost(
      {
        plugin: { plugin: 'fake-plugin', options: { a: 1 } },
        name: 'fake-plugin',
        root: dir,
        pluginPath: fakeWorker,
        shouldRegisterTSTranspiler: false,
        workspaceRoot: dir,
      },
      onLog,
      onOutput
    );
    hosts.push(created);
    return created;
  }

  function spawn(
    args = ['--require', swcRegister, fakeWorker]
  ): PluginWorkerSpawn {
    const socketPath = join(dir, `worker-${workers++}.sock`);
    return {
      program: process.execPath,
      args: [...args, socketPath],
      socketPath,
      cwd: dir,
      env: {
        PATH: process.env.PATH ?? '',
        SWC_NODE_PROJECT: join(__dirname, '../../../../tsconfig.lib.json'),
      },
    };
  }

  const nxJsonConfiguration = {
    namedInputs: { default: ['{projectRoot}/**/*'] },
    // Undeclared keys survive the typed conversion.
    custom: { unicode: 'café ☕', numbers: [0, -1.5, 1e21], nothing: null },
  };

  function preTasksContext(...argv: string[]) {
    return { id: 'run', workspaceRoot: dir, nxJsonConfiguration, argv };
  }

  it('passes typed contexts and results through as values', async () => {
    const native = host();
    const loaded = await native.load(spawn());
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
    const native = host();
    await native.load(spawn());

    await expect(
      native.preTasksExecution(preTasksContext('--fail=boom'))
    ).rejects.toEqual({ name: 'PluginError', message: 'boom' });
  });

  it("forwards the worker's logs and output", async () => {
    const logs: PluginWorkerLog[] = [];
    const output: string[] = [];
    const native = host(
      (log) => logs.push(log),
      (o) => output.push(`${o.stream}:${o.chunk.toString()}`)
    );
    await native.load(spawn());
    await native.preTasksExecution(preTasksContext('--log=careful'));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(logs).toEqual([{ level: 'warn', message: 'careful' }]);
    expect(output).toEqual(['stdout:fake worker ready\n']);
  });

  it('reports a worker that exits before connecting', async () => {
    const native = host();
    const error = await native
      .load(spawn(['-e', 'process.exit(78)']))
      .catch((e) => e);

    expect(error).toBeInstanceOf(Error);
    expect(error.code).toBe(
      PluginHostErrorCode.PluginWorkerExitedBeforeConnect
    );
    expect(error.exitCode).toBe(78);
    expect(error.message).toBe(
      'Plugin worker for "fake-plugin" exited (exit code 78) before the connection was established.'
    );
  });

  it('asks for a spawn to restart a stopped worker, and restarts with it', async () => {
    const native = host();
    await native.load(spawn());
    const first = native.pid;
    native.shutdown();
    expect(native.alive).toBe(false);

    const refused = await native
      .preTasksExecution(preTasksContext())
      .catch((e) => e);
    expect(refused.code).toBe(PluginHostErrorCode.PluginWorkerNeedsSpawn);

    await native.preTasksExecution(preTasksContext(), spawn());
    expect(native.alive).toBe(true);
    expect(native.pid).not.toBe(first);
  });
});

// One plugin through both hosts and the real plugin-worker.ts: callers see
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
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  beforeEach(() => {
    plugins = [];
  });

  afterEach(() => plugins.forEach((plugin) => plugin.dispose()));

  async function load(
    host: typeof IsolatedPlugin | typeof NativeIsolatedPlugin
  ) {
    const plugin = await host.load(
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

  it('answers as the TS host does', async () => {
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
});
