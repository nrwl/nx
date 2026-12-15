import { join } from 'path';
import { TempFs } from '../internal-testing-utils/temp-fs';

const fakeWorker = join(
  __dirname,
  'plugins/isolation/__fixtures__/fake-plugin-worker.js'
);
const swcRegister = require.resolve('@swc-node/register');

// The same plugin answers through the TS assembler, in process, and through
// the Rust assembler, from a worker the Rust host runs.
describe('project graph assembly parity', () => {
  let fs: TempFs;
  let shutdown: (() => void) | undefined;

  beforeEach(() => {
    fs = new TempFs('native-graph-parity');
  });

  afterEach(() => {
    shutdown?.();
    fs.cleanup();
  });

  const dependencies = [
    {
      type: 'static',
      source: 'app',
      target: 'lib',
      sourceFile: 'apps/app/main.ts',
    },
    {
      type: 'static',
      source: 'app',
      target: 'npm:react',
      sourceFile: 'apps/app/main.ts',
    },
    { type: 'implicit', source: 'lib', target: 'other' },
  ];
  const metadata = {
    app: { metadata: { technologies: ['fake'], owner: { team: 'a' } } },
  };

  async function setup(nxJson: Record<string, unknown>) {
    fs.createFilesSync({
      'nx.json': JSON.stringify(nxJson),
      'package.json': JSON.stringify({ name: 'root' }),
      'apps/app/main.ts': 'main',
      'libs/lib/index.ts': 'lib',
      'libs/other/index.ts': 'other',
      'libs/other/package.json': JSON.stringify({ name: 'other' }),
    });
    vi.resetModules();
    const { setWorkspaceRoot } = await import('../utils/workspace-root');
    setWorkspaceRoot(fs.tempDir);
  }

  function inputs() {
    const projects = {
      'apps/app': {
        name: 'app',
        root: 'apps/app',
        projectType: 'application' as const,
        implicitDependencies: ['other', '!lib'],
        metadata: { technologies: ['react'] },
      },
      'libs/lib': { name: 'lib', root: 'libs/lib', tags: ['shared'] },
      'libs/other': { name: 'other', root: 'libs/other' },
    };
    const externalNodes = {
      'npm:react': {
        type: 'npm' as const,
        name: 'npm:react' as const,
        data: { version: '19.0.0', packageName: 'react' },
      },
    };
    const sourceMaps = {
      app: { root: ['apps/app/project.json', 'nx/core/project-json'] },
      lib: {},
      other: {},
    } as any;
    const rootMap = {
      'apps/app': 'app',
      'libs/lib': 'lib',
      'libs/other': 'other',
    };
    return { projects, externalNodes, sourceMaps, rootMap };
  }

  async function viaTs(fail?: string) {
    const { projects, externalNodes, sourceMaps, rootMap } = inputs();
    const { buildProjectGraphUsingProjectFileMap } =
      await import('./build-project-graph');
    const { retrieveWorkspaceFiles } =
      await import('./utils/retrieve-workspace-files');
    const { fileMap, rustReferences } = await retrieveWorkspaceFiles(
      fs.tempDir,
      rootMap
    );
    const thrown = { name: 'PluginError', message: fail };
    const plugin = {
      name: 'fake-plugin',
      createDependencies: async () => {
        if (fail) throw thrown;
        return dependencies;
      },
      createMetadata: async () => {
        if (fail) throw thrown;
        return metadata;
      },
    };
    return settle(
      buildProjectGraphUsingProjectFileMap(
        projects,
        externalNodes,
        fileMap,
        rustReferences,
        null,
        [plugin as any],
        sourceMaps
      ),
      sourceMaps
    );
  }

  async function viaRust() {
    const { projects, externalNodes, sourceMaps, rootMap } = inputs();
    const { NativePluginWorkerHost } = await import('../native');
    const { buildProjectGraphNative } =
      await import('./build-project-graph-native');
    const { getNxWorkspaceFileReferencesFromContext } =
      await import('../utils/workspace-context');

    const host = new NativePluginWorkerHost({
      plugin: 'fake-plugin',
      name: 'fake-plugin',
      root: fs.tempDir,
      pluginPath: fakeWorker,
      shouldRegisterTSTranspiler: false,
      workspaceRoot: fs.tempDir,
    });
    shutdown = () => host.shutdown();
    const socketPath = join(fs.tempDir, 'worker.sock');
    const spawn = {
      program: process.execPath,
      args: ['--require', swcRegister, fakeWorker, socketPath],
      socketPath,
      cwd: fs.tempDir,
      env: {
        PATH: process.env.PATH ?? '',
        SWC_NODE_PROJECT: join(__dirname, '../../tsconfig.lib.json'),
      },
    };
    await host.load(spawn);
    // Opens the graph phase, as project configuration does before a build.
    await host.createNodes([], {
      nxJsonConfiguration: {},
      workspaceRoot: fs.tempDir,
    });
    const plugin = {
      graphPlugin: () => ({
        host,
        plugin: {
          name: 'fake-plugin',
          hasCreateDependencies: true,
          hasCreateMetadata: true,
          createDependenciesSpawn: spawn,
          createMetadataSpawn: spawn,
        },
      }),
    };
    return settle(
      buildProjectGraphNative(
        projects,
        externalNodes,
        await getNxWorkspaceFileReferencesFromContext(fs.tempDir, rootMap),
        null,
        [plugin as any],
        sourceMaps
      ),
      sourceMaps
    );
  }

  async function settle(
    build: Promise<{ projectGraph: unknown }>,
    sourceMaps: unknown
  ) {
    try {
      const { projectGraph } = await build;
      return { projectGraph, sourceMaps };
    } catch (e: any) {
      return {
        projectGraph: e.partialProjectGraph,
        sourceMaps,
        errors: e.errors?.map((error: Error) => [error.name, error.message]),
      };
    }
  }

  it('builds the same graph and source maps', async () => {
    await setup({ fakeDependencies: dependencies, fakeMetadata: metadata });

    const ts = await viaTs();
    const rust = await viaRust();

    expect(rust).toEqual(ts);
    expect(ts.errors).toBeUndefined();
    expect(ts.projectGraph).toMatchObject({
      dependencies: {
        app: expect.arrayContaining([
          { source: 'app', target: 'other', type: 'implicit' },
          { source: 'app', target: 'npm:react', type: 'static' },
        ]),
      },
    });
  });

  it('reports the same errors when a plugin throws', async () => {
    await setup({ fakeFail: 'no graph today' });

    const ts = await viaTs('no graph today');
    const rust = await viaRust();

    expect(rust).toEqual(ts);
    expect(ts.errors).toEqual([
      [
        'ProcessDependenciesError',
        'The "fake-plugin" plugin threw an error while creating dependencies: no graph today',
      ],
      [
        'CreateMetadataError',
        'The "fake-plugin" plugin threw an error while creating metadata: no graph today',
      ],
    ]);
  });
});
