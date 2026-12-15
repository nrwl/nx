import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { TempFs } from '../internal-testing-utils/temp-fs';

const fakeWorker = join(
  __dirname,
  'plugins/isolation/__fixtures__/fake-plugin-worker.js'
);
const swcRegister = require.resolve('@swc-node/register');

// The Rust pipeline through its binding, against a fake worker the Rust
// host runs.
describe('buildProjectGraphNative', () => {
  let fs: TempFs;
  let shutdown: Array<() => void>;

  beforeEach(() => {
    fs = new TempFs('native-graph');
    shutdown = [];
  });

  afterEach(() => {
    shutdown.forEach((stop) => stop());
    fs.cleanup();
  });

  const nodes = {
    'apps/app/project.json': {
      projects: { 'apps/app': { name: 'app', projectType: 'application' } },
    },
    'libs/lib/project.json': {
      projects: { 'libs/lib': { name: 'lib' } },
    },
  };

  async function setup(nxJson: Record<string, unknown>) {
    fs.createFilesSync({
      'nx.json': JSON.stringify(nxJson),
      'package.json': JSON.stringify({ name: 'root' }),
      'apps/app/project.json': '{}',
      'apps/app/main.ts': 'main',
      'libs/lib/project.json': '{}',
      'libs/lib/index.ts': 'lib',
    });
    vi.resetModules();
    const { setWorkspaceRoot } = await import('../utils/workspace-root');
    setWorkspaceRoot(fs.tempDir);
  }

  async function plugin() {
    const { NativePluginWorkerHost } = await import('../native');
    const host = new NativePluginWorkerHost({
      plugin: 'fake-plugin',
      name: 'fake-plugin',
      root: fs.tempDir,
      pluginPath: fakeWorker,
      shouldRegisterTSTranspiler: false,
      workspaceRoot: fs.tempDir,
      worker: {
        program: process.execPath,
        args: ['--require', swcRegister, fakeWorker],
        socketArg: 3,
        cwd: fs.tempDir,
        env: {
          PATH: process.env.PATH ?? '',
          SWC_NODE_PROJECT: join(__dirname, '../../tsconfig.lib.json'),
        },
      },
    });
    shutdown.push(() => host.shutdown());
    await host.load();
    return {
      name: 'fake-plugin',
      index: 0,
      createNodes: ['**/project.json'],
      graphPlugin: () => ({
        host,
        plugin: {
          name: 'fake-plugin',
          index: 0,
          hasCreateDependencies: true,
          hasCreateMetadata: true,
        },
      }),
    } as any;
  }

  async function build(
    nxJson: Record<string, unknown>,
    previous: Parameters<
      typeof import('./build-project-graph-native').buildProjectGraphNative
    >[2] = {}
  ) {
    const { buildProjectGraphNative } =
      await import('./build-project-graph-native');
    return buildProjectGraphNative(
      { specifiedPlugins: [await plugin()], defaultPlugins: [] },
      nxJson as any,
      previous
    );
  }

  it('builds from createNodes up and hands back a state and a cache', async () => {
    const nxJson = {
      fakeNodes: nodes,
      fakeDependencies: [
        {
          type: 'static',
          source: 'app',
          target: 'lib',
          sourceFile: 'apps/app/main.ts',
        },
      ],
    };
    await setup(nxJson);

    const result = await build(nxJson);

    expect(result.errors).toEqual([]);
    expect(Object.keys(result.projectGraph.nodes).sort()).toEqual([
      'app',
      'lib',
    ]);
    expect(result.projectGraph.dependencies.app).toEqual([
      { type: 'static', source: 'app', target: 'lib' },
    ]);
    expect(result.sourceMaps['apps/app'].name).toEqual([
      'apps/app/project.json',
      'fake-plugin',
    ]);
    expect(result.state).not.toBeNull();

    const { writeNativeFileMapCache } = await import('../native');
    const path = join(fs.tempDir, 'file-map.json');
    writeNativeFileMapCache(result.projectFileMapCache!, path);
    expect(
      JSON.parse(readFileSync(path, 'utf-8')).fileMap.projectFileMap.app
    ).toEqual([
      { file: 'apps/app/main.ts', hash: expect.any(String), deps: ['lib'] },
      { file: 'apps/app/project.json', hash: expect.any(String) },
    ]);
  });

  it('writes the graph cache from the graph it serialized', async () => {
    const nxJson = { fakeNodes: nodes, fakeDependencies: [] };
    await setup(nxJson);
    const result = await build(nxJson);
    const { serializeNativeGraph, writeNativeGraphCache } =
      await import('../native');
    const paths = {
      projectGraph: join(fs.tempDir, 'out/project-graph.json'),
      sourceMaps: join(fs.tempDir, 'out/source-maps.json'),
      fileMap: join(fs.tempDir, 'out/file-map.json'),
    };

    await writeNativeGraphCache(
      result.output,
      result.projectFileMapCache,
      paths,
      1234
    );

    const read = (path: string) => JSON.parse(readFileSync(path, 'utf-8'));
    expect(read(paths.projectGraph)).toEqual({
      ...result.projectGraph,
      errors: [],
      computedAt: 1234,
    });
    expect(read(paths.sourceMaps)).toEqual(result.sourceMaps);
    expect(read(paths.fileMap).fileMap.projectFileMap.app).toHaveLength(2);
    const serialized = serializeNativeGraph(result.output);
    expect(JSON.parse(serialized.projectGraph)).toEqual(result.projectGraph);
    expect(JSON.parse(serialized.sourceMaps)).toEqual(result.sourceMaps);
  });

  it('updates from the previous state as a fresh build would', async () => {
    const nxJson = { fakeNodes: nodes };
    await setup(nxJson);
    const first = await build(nxJson);

    writeFileSync(join(fs.tempDir, 'libs/lib/extra.ts'), 'extra');
    const { updateFilesInContext } = await import('../utils/workspace-context');
    updateFilesInContext(fs.tempDir, ['libs/lib/extra.ts'], []);
    const changes = {
      updatedFiles: {
        'libs/lib/extra.ts': (await import('../hasher/file-hasher')).hashFile(
          join(fs.tempDir, 'libs/lib/extra.ts')
        )!,
      },
      deletedFiles: [],
    };

    const incremental = await build(nxJson, {
      state: first.state!,
      changes,
    });
    const fresh = await build(nxJson);

    expect(incremental.projectGraph).toEqual(fresh.projectGraph);
    const { readWorkspaceFileMap } = await import('../native');
    const files = (references: typeof incremental.rustReferences) =>
      readWorkspaceFileMap(references.projectFiles, references.globalFiles);
    expect(files(incremental.rustReferences)).toEqual(
      files(fresh.rustReferences)
    );
    expect(
      files(incremental.rustReferences).projectFileMap.lib.map((f) => f.file)
    ).toContain('libs/lib/extra.ts');
  });

  async function prefetchFor(nxJson: Record<string, unknown>, files: string[]) {
    const { NativeCreateNodesPrefetch } = await import('../native');
    const { CreateNodesHandoff } =
      await import('./plugins/create-nodes-handoff');
    const fake = await plugin();
    // Tags its projects, so the graph shows which call it took.
    const tagged = {
      fakeNodes: {
        'apps/app/project.json': {
          projects: { 'apps/app': { name: 'app', tags: ['prefetched'] } },
        },
        'libs/lib/project.json': nodes['libs/lib/project.json'],
      },
    };
    const handoff = new CreateNodesHandoff();
    handoff.holdPrefetch(
      fake as any,
      files,
      JSON.stringify(nxJson),
      NativeCreateNodesPrefetch.start(
        fake.graphPlugin().host,
        files,
        tagged as any,
        fs.tempDir
      )
    );
    return {
      specifiedPlugins: [fake],
      defaultPlugins: [],
      createNodesHandoff: handoff,
    };
  }

  it('takes the createNodes call a plugin started as it loaded', async () => {
    const nxJson = { fakeNodes: nodes, fakeDependencies: [] };
    await setup(nxJson);
    const { buildProjectGraphNative } =
      await import('./build-project-graph-native');
    const plugins = await prefetchFor(nxJson, [
      'apps/app/project.json',
      'libs/lib/project.json',
    ]);

    const result = await buildProjectGraphNative(plugins as any, nxJson as any);

    expect(result.errors).toEqual([]);
    expect(result.projectGraph.nodes.app.data.tags).toEqual(['prefetched']);
  });

  it('calls the plugin itself when the prefetched files differ', async () => {
    const nxJson = { fakeNodes: nodes, fakeDependencies: [] };
    await setup(nxJson);
    const { buildProjectGraphNative } =
      await import('./build-project-graph-native');
    const plugins = await prefetchFor(nxJson, ['apps/app/project.json']);

    const result = await buildProjectGraphNative(plugins as any, nxJson as any);

    expect(result.errors).toEqual([]);
    expect(result.projectGraph.nodes.app.data.tags).toEqual([]);
  });

  it('restarts a worker that exited between builds', async () => {
    const nxJson = { fakeNodes: nodes, fakeDependencies: [] };
    await setup(nxJson);
    const { buildProjectGraphNative } =
      await import('./build-project-graph-native');
    const fake = await plugin();
    const { host } = fake.graphPlugin();
    const plugins = { specifiedPlugins: [fake], defaultPlugins: [] };
    expect(
      (await buildProjectGraphNative(plugins, nxJson as any)).errors
    ).toEqual([]);

    const exited = host.pid!;
    process.kill(exited);
    await vi.waitFor(() => expect(host.alive).toBe(false));

    const rebuilt = await buildProjectGraphNative(plugins, nxJson as any);
    expect(rebuilt.errors).toEqual([]);
    expect(Object.keys(rebuilt.projectGraph.nodes).sort()).toEqual([
      'app',
      'lib',
    ]);
    expect(host.pid).not.toBe(exited);
  });

  it('reports a plugin whose createNodes fails as TS does', async () => {
    const nxJson = {
      fakeNodes: nodes,
      fakeDependencies: [],
      fakeFail: 'no nodes today',
      fakeFailHooks: ['createNodes'],
    };
    await setup(nxJson);

    const result = await build(nxJson);

    expect(result.state).toBeNull();
    expect(result.errors.map((e: any) => e.name)).toEqual([
      'AggregateCreateNodesError',
    ]);
    // TS tests `pluginIndex` for truthiness, so index 0 names no location.
    expect((result.errors[0] as any).message).toContain(
      'An error occurred while processing files for the fake-plugin plugin.'
    );
  });
});
