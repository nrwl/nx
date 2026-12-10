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

  function spawn(args = [fakeWorker]): PluginWorkerSpawn {
    const socketPath = join(dir, `worker-${workers++}.sock`);
    return {
      program: process.execPath,
      args: [...args, socketPath],
      socketPath,
      cwd: dir,
      env: { PATH: process.env.PATH ?? '' },
    };
  }

  it('loads a plugin and passes contexts and results through as values', async () => {
    const native = host();
    const loaded = await native.load(spawn());
    expect(loaded).toMatchObject({
      name: 'fake-plugin',
      createNodesPattern: '**/project.json',
      hasCreateMetadata: true,
    });

    const context = {
      workspaceRoot: dir,
      nxJsonConfiguration: { namedInputs: { default: ['{projectRoot}/**/*'] } },
      unicode: 'café ☕',
      numbers: [0, -1.5, 1e21],
      nothing: null,
    };
    const payload = await native.createNodes(['a/project.json'], context);
    expect(payload).toEqual({
      success: true,
      result: { configFiles: ['a/project.json'], context },
    });
  });

  it("resolves a plugin's thrown error as a failed payload", async () => {
    const native = host();
    await native.load(spawn());

    const payload = await native.postTasksExecution({ fail: 'boom' } as any);
    expect(payload).toEqual({
      success: false,
      error: { name: 'PluginError', message: 'boom' },
    });
  });

  it("forwards the worker's logs and output", async () => {
    const logs: PluginWorkerLog[] = [];
    const output: string[] = [];
    const native = host(
      (log) => logs.push(log),
      (o) => output.push(`${o.stream}:${o.chunk.toString()}`)
    );
    await native.load(spawn());
    await native.preTasksExecution({ log: 'careful' } as any);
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

  it('restarts a stopped worker with the spawn it is given', async () => {
    const native = host();
    await native.load(spawn());
    const first = native.pid;
    native.shutdown();
    expect(native.alive).toBe(false);

    await native.preTasksExecution({}, spawn());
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
          if (context.fail) throw new Error('dependencies failed');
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
    const failure = await plugin.createDependencies!({
      fail: true,
    } as any).catch((e) => e);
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
  }, 60_000);
});
