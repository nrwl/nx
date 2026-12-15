import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  buildProjectGraphNative,
  NativePluginWorkerHost,
  readNativeFileMapCache,
  WorkspaceContext,
  writeNativeFileMapCache,
} from '../native';
import type { NativeProjectGraphBuildInput } from './build-project-graph-native';

const fakeWorker = join(
  __dirname,
  'plugins/isolation/__fixtures__/fake-plugin-worker.js'
);
const swcRegister = require.resolve('@swc-node/register');

// The real binding against a fake worker: the Rust assembler reads the files a
// workspace context found and calls hooks through the Rust plugin host.
describe('buildProjectGraphNative binding', () => {
  let dir: string;
  let workers = 0;
  let hosts: NativePluginWorkerHost[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'nx-native-graph-'));
    hosts = [];
    for (const file of ['apps/app/main.ts', 'libs/lib/index.ts']) {
      mkdirSync(join(dir, file, '..'), { recursive: true });
      writeFileSync(join(dir, file), file);
    }
  });

  afterEach(() => {
    hosts.forEach((host) => host.shutdown());
    rmSync(dir, { recursive: true, force: true });
  });

  function plugin(name: string) {
    const host = new NativePluginWorkerHost({
      plugin: name,
      name,
      root: dir,
      pluginPath: fakeWorker,
      shouldRegisterTSTranspiler: false,
      workspaceRoot: dir,
    });
    hosts.push(host);
    const spawn = () => {
      const socketPath = join(dir, `worker-${workers++}.sock`);
      return {
        program: process.execPath,
        args: ['--require', swcRegister, fakeWorker, socketPath],
        socketPath,
        cwd: dir,
        env: {
          PATH: process.env.PATH ?? '',
          SWC_NODE_PROJECT: join(__dirname, '../../tsconfig.lib.json'),
        },
      };
    };
    return {
      host,
      spawn,
      plugin: {
        name,
        hasCreateDependencies: true,
        hasCreateMetadata: true,
        createDependenciesSpawn: spawn(),
        createMetadataSpawn: spawn(),
      },
    };
  }

  function input(
    nxJson: Record<string, unknown>
  ): NativeProjectGraphBuildInput {
    return {
      projectRootMap: {
        'apps/app': {
          name: 'app',
          root: 'apps/app',
          projectType: 'application',
        },
        'libs/lib': { name: 'lib', root: 'libs/lib', projectType: 'library' },
      },
      externalNodes: {},
      nxJson,
      workspaceRoot: dir,
      cacheInputs: {
        nxVersion: '0.0.0',
        packageJsonDeps: {},
        pathMappings: {},
        lockFileHash: 'lock',
        typescriptResolvable: true,
        catalogsHash: 'catalogs',
      },
    };
  }

  async function build(
    nxJson: Record<string, unknown>,
    cache: ReturnType<typeof readNativeFileMapCache> = null
  ) {
    const { host, spawn, plugin: graphPlugin } = plugin('fake-plugin');
    await host.load(spawn());
    // Opens the graph phase, as project configuration does before a build.
    await host.createNodes([], { nxJsonConfiguration: {}, workspaceRoot: dir });
    const files = new WorkspaceContext(
      dir,
      join(dir, '.nx/workspace-data')
    ).getWorkspaceFileReferences({ 'apps/app': 'app', 'libs/lib': 'lib' });
    return buildProjectGraphNative(
      input(nxJson) as any,
      files!.projectFiles,
      files!.globalFiles,
      [host],
      [graphPlugin],
      cache
    );
  }

  it('builds the graph from the hooks a hosted plugin answers', async () => {
    const result = await build({
      fakeDependencies: [
        {
          type: 'static',
          source: 'app',
          target: 'lib',
          sourceFile: 'apps/app/main.ts',
        },
      ],
      fakeMetadata: { app: { metadata: { technologies: ['fake'] } } },
    });

    expect(result.errors).toEqual([]);
    expect(result.projectGraph.dependencies).toEqual({
      app: [{ type: 'static', source: 'app', target: 'lib' }],
      lib: [],
    });
    expect(result.projectGraph.nodes.app).toMatchObject({
      type: 'app',
      data: { metadata: { technologies: ['fake'] }, implicitDependencies: [] },
    });
    expect(result.sourceMapUpdates).toEqual([
      ['app', 'metadata.technologies', 'fake-plugin'],
      ['app', 'metadata.technologies.0', 'fake-plugin'],
    ]);

    const path = join(dir, 'file-map.json');
    writeNativeFileMapCache(result.fileMapCache!, path);
    const written = JSON.parse(readFileSync(path, 'utf-8'));
    expect(written.fileMap.projectFileMap.app).toEqual([
      { file: 'apps/app/main.ts', hash: expect.any(String), deps: ['lib'] },
    ]);
    expect(readNativeFileMapCache(path)).not.toBeNull();
    expect(readNativeFileMapCache(join(dir, 'missing.json'))).toBeNull();
  });

  it('keeps the cached dependencies of files that did not change', async () => {
    const first = await build({
      fakeDependencies: [
        {
          type: 'static',
          source: 'app',
          target: 'lib',
          sourceFile: 'apps/app/main.ts',
        },
      ],
    });

    const second = await build({ fakeDependencies: [] }, first.fileMapCache);

    expect(second.projectGraph.dependencies.app).toEqual([
      { type: 'static', source: 'app', target: 'lib' },
    ]);
  });

  it('reports what a plugin threw and leaves no cache', async () => {
    const result = await build({ fakeFail: 'no graph today' });

    expect(result.fileMapCache).toBeUndefined();
    expect(result.errors).toEqual([
      {
        type: 'processDependencies',
        plugin: 'fake-plugin',
        cause: {
          kind: 'thrown',
          value: { name: 'PluginError', message: 'no graph today' },
        },
      },
      {
        type: 'createMetadata',
        plugin: 'fake-plugin',
        cause: {
          kind: 'thrown',
          value: { name: 'PluginError', message: 'no graph today' },
        },
      },
    ]);
  });

  it('attributes a dependency the graph refuses to its plugin', async () => {
    const result = await build({
      fakeDependencies: [{ type: 'static', source: 'app', target: 'lib' }],
    });

    expect(result.errors).toEqual([
      {
        type: 'processDependencies',
        plugin: 'fake-plugin',
        cause: { kind: 'message', message: 'Source project file is required' },
      },
    ]);
  });
});
