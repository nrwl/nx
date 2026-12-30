import { join } from 'path';
import { TempFs } from '../internal-testing-utils/temp-fs';

const fakeWorker = join(
  __dirname,
  'plugins/isolation/__fixtures__/fake-plugin-worker.js'
);
const swcRegister = require.resolve('@swc-node/register');

// The same plugin answers through the TS pipeline, in process, and through
// the workspace context's engine, from a worker the Rust host runs. Nx's
// default plugins run on both sides: in TS, and as the engine's Rust core
// plugins.
describe('project graph construction parity', () => {
  let fs: TempFs;
  let shutdown: (() => void) | undefined;

  beforeEach(() => {
    fs = new TempFs('native-graph-parity');
  });

  afterEach(() => {
    shutdown?.();
    shutdown = undefined;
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
      'package.json': JSON.stringify({
        name: 'root',
        workspaces: ['packages/*'],
      }),
      'apps/app/project.json': '{}',
      'apps/app/main.ts': 'main',
      'libs/lib/project.json': '{}',
      'libs/lib/index.ts': 'lib',
      'libs/other/project.json': '{}',
      'packages/pkg/package.json': JSON.stringify({
        name: 'pkg',
        scripts: { test: 'vitest' },
      }),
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
        async (files: string[]) => {
          const thrown = fails('createNodes');
          if (thrown) throw thrown;
          // TS merges metadata arrays in place, so it gets its own copy.
          return files.map((file) => [
            'fake-plugin',
            file,
            structuredClone(nxJson.fakeNodes[file]),
          ]);
        },
      ],
      createDependencies: async () => {
        const thrown = fails('createDependencies');
        if (thrown) throw thrown;
        return nxJson.fakeDependencies ?? [];
      },
      createMetadata: async () => nxJson.fakeMetadata ?? {},
    };

    const { LoadedNxPlugin } = await import('./plugins/loaded-nx-plugin');
    const PackageJsonPlugin = await import('../plugins/package-json');
    const { ProjectJsonProjectsPlugin } =
      await import('../plugins/project-json/build-nodes/project-json');
    const defaultPlugins = [
      new LoadedNxPlugin(PackageJsonPlugin, 'nx/core/package-json'),
      new LoadedNxPlugin(ProjectJsonProjectsPlugin, 'nx/core/project-json'),
    ];

    const errors: unknown[] = [];
    let configurations;
    try {
      configurations = await retrieveProjectConfigurations(
        { specifiedPlugins: [plugin as any], defaultPlugins },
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
        [plugin as any, ...defaultPlugins],
        configurations.sourceMaps
      ));
    } catch (e) {
      if (!isAggregateProjectGraphError(e)) throw e;
      errors.push(...e.errors);
      projectGraph = e.partialProjectGraph;
    }
    return seen(projectGraph, configurations.sourceMaps, errors);
  }

  async function viaEngine(nxJson: any) {
    const { WorkspaceContext } = await import('../native-bindings');
    const {
      readNativeGraphInput,
      resolveContinuousExecutors,
      toNativeGraphBuild,
    } = await import('./build-project-graph-native');

    const context = new WorkspaceContext(
      fs.tempDir,
      join(fs.tempDir, '.nx/workspace-data')
    );
    context.configureProjectGraph(
      () => readNativeGraphInput(nxJson),
      async () => [
        {
          options: {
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
          },
          index: 0,
          isDefault: false,
        },
      ],
      resolveContinuousExecutors
    );
    shutdown = () => context.disposeProjectGraph();
    const build = toNativeGraphBuild(await context.buildProjectGraph(null));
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
    const rust = await viaEngine(nxJson);

    expect(rust).toEqual(ts);
    expect(ts.errors).toEqual([]);
    expect(Object.keys(ts.projectGraph.nodes).sort()).toEqual([
      'app',
      'lib',
      'other',
      'pkg',
    ]);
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
    const rust = await viaEngine(nxJson);

    expect(rust).toEqual(ts);
    expect(ts.errors).toEqual([
      [
        'ProcessDependenciesError',
        'The "fake-plugin" plugin threw an error while creating dependencies: no graph today',
      ],
    ]);
  });

  it('reports the same errors when createNodes throws', async () => {
    const nxJson = {
      fakeNodes: nodes,
      fakeDependencies: [],
      fakeFail: 'no nodes today',
      fakeFailHooks: ['createNodes'],
    };
    await setup(nxJson);

    const ts = await viaTs(nxJson);
    const rust = await viaEngine(nxJson);

    expect(rust).toEqual(ts);
    expect(ts.errors.map(([name]) => name)).toEqual([
      'AggregateCreateNodesError',
    ]);
  });

  const appWith = (targets: Record<string, unknown>, app = {}) => ({
    ...nodes,
    'apps/app/project.json': {
      projects: { 'apps/app': { name: 'app', targets, ...app } },
    },
  });

  it('merges a readyWhen spread over the check of each layer', async () => {
    const nxJson = {
      fakeDependencies: [],
      fakeNodes: appWith({
        serve: {
          command: 'serve',
          continuous: true,
          readyWhen: { '...': true, port: 4200 },
        },
        preview: { command: 'preview', continuous: true },
        build: { command: 'build' },
      }),
      targetDefaults: {
        serve: { readyWhen: { '...': true, timeout: 5000 } },
        preview: { readyWhen: { '...': true, timeout: 5000 } },
        build: { readyWhen: { '...': true, timeout: 5000 } },
      },
    };
    await setup(nxJson);

    const ts = await viaTs(nxJson);
    const rust = await viaEngine(nxJson);

    expect(rust).toEqual(ts);
    expect(ts.errors).toEqual([]);
    const { targets } = ts.projectGraph.nodes.app.data;
    expect(targets.serve.readyWhen).toEqual({ port: 4200, timeout: 5000 });
    expect(targets.build.readyWhen).toEqual({ timeout: 5000 });
  });

  it('keeps what surrounds a value of the wrong type', async () => {
    const nxJson = {
      defaultBase: 1,
      fakeDependencies: [],
      fakeNodes: appWith(
        {
          build: {
            command: 'build',
            cache: 'true',
            inputs: ['default', { foo: 1 }],
            outputs: null,
            metadata: { description: 5, technologies: ['ts'] },
          },
          test: { command: 'test', dependsOn: ['build'] },
        },
        { projectType: 'lib', sourceRoot: null, tags: ['scope:app'] }
      ),
      targetDefaults: {
        build: { cache: true, metadata: { technologies: ['js'] } },
        test: { parallelism: null, inputs: 'default' },
      },
    };
    await setup(nxJson);

    const ts = await viaTs(nxJson);
    const rust = await viaEngine(nxJson);

    expect(rust).toEqual(ts);
    expect(ts.errors).toEqual([]);
    expect(ts.projectGraph.nodes.app.data).toMatchObject({
      projectType: 'lib',
      tags: ['scope:app'],
      targets: { test: { dependsOn: ['build'] } },
    });
  });

  it.each<{
    name: string;
    build: unknown;
    default?: Record<string, unknown>;
  }>([
    { name: 'an array command', build: { command: ['echo', 'hi'] } },
    {
      name: 'an array command in a default',
      build: { command: 'x' },
      default: { command: ['echo', 'hi'] },
    },
    {
      name: 'an array command beside an executor',
      build: { command: ['echo'], executor: 'nx:noop' },
    },
    { name: 'a number executor', build: { executor: 5 } },
    {
      name: 'a number executor in a default',
      build: { command: 'x' },
      default: { executor: 5, cache: true },
    },
    {
      name: 'a null executor in a default',
      build: { executor: 'nx:run-commands', options: { command: 'x' } },
      default: { executor: null, cache: true },
    },
    {
      name: 'a null executor beside a command in a default',
      build: { command: 'x' },
      default: { executor: null, command: 'y', cache: true },
    },
    {
      name: 'a null command in a default',
      build: { command: 'x' },
      default: { command: null, cache: true },
    },
    {
      name: 'a null executor in a target',
      build: { executor: null, dependsOn: ['a'] },
      default: { executor: 'nx:noop' },
    },
    {
      name: 'string configurations',
      build: { command: 'x', configurations: 'prod' },
    },
    {
      name: 'string configurations in a default',
      build: { command: 'x', configurations: { dev: {} } },
      default: { configurations: 'prod' },
    },
    {
      name: 'array configurations',
      build: { command: 'x', configurations: [{ a: 1 }] },
    },
    {
      name: 'true configurations',
      build: { command: 'x', configurations: true },
    },
    {
      name: 'true configurations over a default with some',
      build: { command: 'x', configurations: true },
      default: { configurations: { dev: {} } },
    },
    {
      name: 'empty configurations',
      build: { command: 'x', configurations: '' },
      default: { configurations: { dev: {} } },
    },
    {
      name: 'null metadata under a default that spreads',
      build: { command: 'x', metadata: null },
      default: { metadata: { description: 'd' }, '...': true },
    },
    {
      name: 'array metadata over a default',
      build: { command: 'x', metadata: ['a'] },
      default: { metadata: { description: 'd' } },
    },
    { name: 'an array target', build: ['x'] },
  ])('agrees with TS on $name', async ({ build, default: targetDefault }) => {
    const nxJson = {
      fakeDependencies: [],
      fakeNodes: appWith({ build, other: { command: 'other' } }),
      targetDefaults: targetDefault ? { build: targetDefault } : {},
    };
    await setup(nxJson);

    const ts = await viaTs(nxJson);
    const rust = await viaEngine(nxJson);

    expect(rust).toEqual(ts);
  });

  it("applies defaults to a plugin's target whose command is an array", async () => {
    const command = ['echo', 'hi'];
    const nxJson = {
      fakeDependencies: [],
      fakeNodes: appWith({
        build: { command, outputs: ['dist'] },
        test: {
          executor: 'nx:run-commands',
          options: { command },
          outputs: ['coverage'],
        },
      }),
      targetDefaults: { build: { cache: true }, test: { cache: true } },
    };
    await setup(nxJson);

    const ts = await viaTs(nxJson);
    const rust = await viaEngine(nxJson);

    expect(rust).toEqual(ts);
    expect(ts.projectGraph.nodes.app.data.targets).toMatchObject({
      build: { cache: true, outputs: ['dist'] },
      test: { cache: true, outputs: ['coverage'] },
    });
  });

  const runArray = {
    executor: 'nx:run-commands',
    options: { command: ['echo', 'hi'] },
  };
  const runScript = {
    executor: 'nx:run-script',
    options: { script: ['echo', 'hi'] },
  };
  it.each([
    {
      name: 'a default',
      build: runArray,
      default: { ...runArray, cache: true },
    },
    {
      name: 'each of two defaults',
      build: runArray,
      default: [
        { ...runArray, cache: true },
        { ...runArray, parallelism: false },
      ],
    },
    {
      name: 'a default between two that do not',
      build: runArray,
      default: [
        { cache: true },
        { ...runArray, inputs: ['a'] },
        { parallelism: false },
      ],
    },
    {
      name: 'no default, though one adds commands,',
      build: runArray,
      default: [{ options: { commands: ['a'] } }, { cache: true }],
    },
    {
      name: 'a default, as a script',
      build: runScript,
      default: { ...runScript, cache: true },
    },
    {
      name: 'project.json',
      build: runArray,
      default: [{ cache: true }, { parallelism: false }],
      own: runArray,
    },
  ])(
    "agrees with TS when $name repeats a plugin's array command",
    async ({ build, default: targetDefault, own }) => {
      const nxJson = {
        fakeDependencies: [],
        fakeNodes: appWith({ build: { ...build, outputs: ['dist'] } }),
        targetDefaults: { build: targetDefault },
      };
      await setup(nxJson);
      if (own) {
        fs.createFileSync(
          'apps/app/project.json',
          JSON.stringify({ targets: { build: own } })
        );
      }

      const ts = await viaTs(nxJson);
      const rust = await viaEngine(nxJson);

      expect(rust).toEqual(ts);
    }
  );

  it('reports the same configuration errors for invalid settings', async () => {
    const nxJson = {
      fakeDependencies: [],
      fakeNodes: appWith({
        serve: {
          command: 'serve',
          continuous: true,
          readyWhen: { url: 'http://localhost', port: 70000, timeout: 0 },
        },
        start: {
          command: 'start',
          continuous: true,
          readyWhen: { signal: false, interval: 5 },
        },
        build: {
          command: 'build',
          ultracache: { mode: 'disabled', ignoreReads: ['a', 7] },
        },
        test: { command: 'test', ultracache: false },
      }),
    };
    await setup(nxJson);

    const ts = await viaTs(nxJson);
    const rust = await viaEngine(nxJson);

    expect(rust).toEqual(ts);
    const messages = ts.errors.map(([, message]) => message).join('\n');
    expect(messages).toContain('has an invalid "readyWhen"');
    expect(messages).toContain('"ultracache.mode"');
  });
});
