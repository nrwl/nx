import { join } from 'path';
import { TempFs } from '../internal-testing-utils/temp-fs';

const fakeWorker = join(
  __dirname,
  'plugins/isolation/__fixtures__/fake-plugin-worker.js'
);
const swcRegister = require.resolve('@swc-node/register');

// The same plugin answers through the TS pipeline, in process, and through
// the Rust pipeline, from a worker the Rust host runs.
describe('project graph construction parity', () => {
  let fs: TempFs;
  let shutdown: (() => void) | undefined;

  beforeEach(() => {
    fs = new TempFs('native-graph-parity');
  });

  afterEach(() => {
    shutdown?.();
    fs.cleanup();
  });

  const nodes = {
    'apps/app/project.json': {
      projects: {
        'apps/app': {
          name: 'app',
          projectType: 'application',
          implicitDependencies: ['other', '!lib'],
          tags: ['scope:app'],
          metadata: { technologies: ['react'] },
          targets: {
            build: { executor: 'nx:run-commands', options: { command: 'x' } },
            serve: { command: 'serve', dependsOn: ['build'] },
          },
        },
      },
      externalNodes: {
        'npm:react': {
          type: 'npm',
          name: 'npm:react',
          data: { version: '19.0.0', packageName: 'react' },
        },
      },
    },
    'libs/lib/project.json': {
      projects: {
        'libs/lib': {
          name: 'lib',
          tags: ['shared'],
          targets: {
            build: { command: 'tsc', inputs: ['...', '{projectRoot}/x'] },
          },
        },
      },
    },
    'libs/other/project.json': {
      projects: { 'libs/other': { name: 'other' } },
    },
  };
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
  ];
  const metadata = {
    app: { metadata: { technologies: ['fake'], owner: { team: 'a' } } },
  };

  async function setup(nxJson: Record<string, unknown>) {
    fs.createFilesSync({
      'nx.json': JSON.stringify(nxJson),
      'package.json': JSON.stringify({ name: 'root' }),
      'apps/app/project.json': '{}',
      'apps/app/main.ts': 'main',
      'libs/lib/project.json': '{}',
      'libs/lib/index.ts': 'lib',
      'libs/other/project.json': '{}',
    });
    vi.resetModules();
    const { setWorkspaceRoot } = await import('../utils/workspace-root');
    setWorkspaceRoot(fs.tempDir);
  }

  async function viaTs(nxJson: any) {
    const { retrieveProjectConfigurations, retrieveWorkspaceFiles } =
      await import('./utils/retrieve-workspace-files');
    const { buildProjectGraphUsingProjectFileMap } =
      await import('./build-project-graph');
    const { isAggregateProjectGraphError, ProjectConfigurationsError } =
      await import('./error-types');
    const fails = (hook: string) =>
      nxJson.fakeFail && nxJson.fakeFailHooks?.includes(hook)
        ? { name: 'PluginError', message: nxJson.fakeFail }
        : undefined;
    const plugin = {
      name: 'fake-plugin',
      index: 0,
      createNodes: [
        '**/project.json',
        async (files: string[]) =>
          // TS merges metadata arrays in place, so it gets its own copy.
          files.map((file) => [
            'fake-plugin',
            file,
            structuredClone(nxJson.fakeNodes[file]),
          ]),
      ],
      createDependencies: async () => {
        const thrown = fails('createDependencies');
        if (thrown) throw thrown;
        return nxJson.fakeDependencies ?? [];
      },
      createMetadata: async () => nxJson.fakeMetadata ?? {},
    };

    const errors: unknown[] = [];
    let configurations;
    try {
      configurations = await retrieveProjectConfigurations(
        { specifiedPlugins: [plugin as any], defaultPlugins: [] },
        fs.tempDir,
        nxJson
      );
    } catch (e) {
      if (!(e instanceof ProjectConfigurationsError)) throw e;
      errors.push(...e.errors);
      configurations = e.partialProjectConfigurationsResult;
    }
    const { fileMap, rustReferences } = await retrieveWorkspaceFiles(
      fs.tempDir,
      configurations.projectRootMap
    );
    let projectGraph;
    try {
      ({ projectGraph } = await buildProjectGraphUsingProjectFileMap(
        configurations.projects,
        configurations.externalNodes,
        fileMap,
        rustReferences,
        null,
        [plugin as any],
        configurations.sourceMaps
      ));
    } catch (e) {
      if (!isAggregateProjectGraphError(e)) throw e;
      errors.push(...e.errors);
      projectGraph = e.partialProjectGraph;
    }
    return seen(projectGraph, configurations.sourceMaps, errors);
  }

  async function viaRust(nxJson: any) {
    const { NativePluginWorkerHost } = await import('../native');
    const { buildProjectGraphNative } =
      await import('./build-project-graph-native');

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
    shutdown = () => host.shutdown();
    await host.load();
    const plugin = {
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
    };
    const build = await buildProjectGraphNative(
      { specifiedPlugins: [plugin as any], defaultPlugins: [] },
      nxJson
    );
    return seen(build.projectGraph, build.sourceMaps, build.errors);
  }

  // Keys are sorted: the Rust path returns declared fields in struct order.
  function seen(projectGraph: unknown, sourceMaps: unknown, errors: unknown[]) {
    const sorted = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(sorted)
        : value && typeof value === 'object'
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((key) => [key, sorted((value as any)[key])])
            )
          : value;
    return sorted({
      projectGraph,
      sourceMaps,
      errors: errors.map((e: any) => [e.name, e.message]),
    }) as {
      projectGraph: any;
      sourceMaps: unknown;
      errors: Array<[string, string]>;
    };
  }

  it('builds the same graph and source maps', async () => {
    const nxJson = {
      fakeNodes: nodes,
      fakeDependencies: dependencies,
      fakeMetadata: metadata,
      targetDefaults: { build: { cache: true, dependsOn: ['^build'] } },
    };
    await setup(nxJson);

    const ts = await viaTs(nxJson);
    const rust = await viaRust(nxJson);

    expect(rust).toEqual(ts);
    expect(ts.errors).toEqual([]);
    expect(ts.projectGraph.dependencies.app).toEqual(
      expect.arrayContaining([
        { source: 'app', target: 'other', type: 'implicit' },
        { source: 'app', target: 'npm:react', type: 'static' },
      ])
    );
  });

  it('reports the same errors when a plugin throws', async () => {
    const nxJson = {
      fakeNodes: nodes,
      fakeFail: 'no graph today',
      fakeFailHooks: ['createDependencies'],
    };
    await setup(nxJson);

    const ts = await viaTs(nxJson);
    const rust = await viaRust(nxJson);

    expect(rust).toEqual(ts);
    expect(ts.errors).toEqual([
      [
        'ProcessDependenciesError',
        'The "fake-plugin" plugin threw an error while creating dependencies: no graph today',
      ],
    ]);
  });
});
