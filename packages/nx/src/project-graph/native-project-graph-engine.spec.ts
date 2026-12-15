import { join } from 'path';
import { TempFs } from '../internal-testing-utils/temp-fs';

const fakeWorker = join(
  __dirname,
  'plugins/isolation/__fixtures__/fake-plugin-worker.js'
);
const swcRegister = require.resolve('@swc-node/register');

// The workspace context's graph engine through its binding: Rust starts the
// hosts JS resolves, runs the core plugins itself, and builds the graph.
describe('WorkspaceContext graph engine', () => {
  let fs: TempFs;
  let dispose: Array<() => void>;

  beforeEach(() => {
    fs = new TempFs('graph-engine');
    dispose = [];
  });

  afterEach(() => {
    dispose.forEach((stop) => stop());
    fs.cleanup();
  });

  async function engine(
    nxJson: Record<string, unknown>,
    workerScript = fakeWorker
  ) {
    fs.createFilesSync({
      'nx.json': JSON.stringify(nxJson),
      'package.json': JSON.stringify({ name: 'root' }),
      'apps/app/project.json': JSON.stringify({ name: 'app' }),
      'apps/app/main.ts': 'main',
      'libs/lib/project.json': JSON.stringify({ name: 'lib' }),
    });
    const { WorkspaceContext } = await import('../native');
    const context = new WorkspaceContext(
      fs.tempDir,
      join(fs.tempDir, '.nx/workspace-data')
    );
    const spawned: string[] = [];
    const resolutions: unknown[] = [];
    context.configureProjectGraph(
      async () => ({
        nxJson: nxJson as any,
        workspaceRoot: fs.tempDir,
        packageJson: {
          positivePatterns: [],
          negativePatterns: [],
          inferAllPackageJsons: false,
          runCommandPrefix: 'npm run ',
          runCommandSuffix: '',
          nxJsResolvable: false,
        },
        cacheInputs: {
          nxVersion: '0.0.0',
          packageJsonDeps: {},
          pathMappings: {},
          lockFileHash: '',
          typescriptResolvable: false,
          catalogsHash: '',
        },
      }),
      async (resolution) => {
        resolutions.push(resolution);
        return [
          {
            options: {
              plugin: 'fake-plugin',
              name: 'fake-plugin',
              root: fs.tempDir,
              pluginPath: workerScript,
              shouldRegisterTSTranspiler: false,
              workspaceRoot: fs.tempDir,
              worker: {
                program: process.execPath,
                args: ['--require', swcRegister, workerScript],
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
        ];
      },
      async () => ({}),
      undefined,
      undefined,
      ({ name }) => spawned.push(name)
    );
    dispose.push(() => context.disposeProjectGraph());
    return { context, spawned, resolutions };
  }

  it('builds with the plugins it resolved and the core plugins', async () => {
    const { context, spawned, resolutions } = await engine({
      fakeNodes: {
        'apps/app/project.json': {
          projects: { 'apps/app': { name: 'app', tags: ['fake'] } },
        },
      },
      fakeDependencies: [],
    });
    let ready: unknown[] = [];

    const build = await context.buildProjectGraph(
      null,
      (plugins) => (ready = plugins)
    );

    expect(build.errors).toEqual([]);
    expect(build.configurationErrors).toEqual([]);
    expect(Object.keys(build.projectGraph.nodes).sort()).toEqual([
      'app',
      'lib',
    ]);
    // The fake plugin's tags merge over the project.json core plugin's node.
    expect(build.projectGraph.nodes.app.data.tags).toEqual(['fake']);
    expect(spawned).toEqual(['fake-plugin']);
    expect(resolutions).toEqual([
      {
        plugins: [],
        projects: expect.objectContaining({
          'apps/app': expect.objectContaining({ name: 'app' }),
          'libs/lib': expect.objectContaining({ name: 'lib' }),
        }),
      },
    ]);
    expect(ready).toEqual([
      expect.objectContaining({
        name: 'fake-plugin',
        createNodesPattern: '**/project.json',
        hasCreateDependencies: true,
        hasPreTasksExecution: true,
      }),
      expect.objectContaining({ name: 'nx/core/package-json' }),
      expect.objectContaining({ name: 'nx/core/project-json' }),
    ]);
  });

  it('keeps the plugins it loaded between builds', async () => {
    const { context, spawned } = await engine({ fakeDependencies: [] });

    await context.buildProjectGraph(null);
    await context.buildProjectGraph(null);

    expect(spawned).toEqual(['fake-plugin']);
  });

  it('fails the build when a plugin does not load', async () => {
    const { context } = await engine(
      { fakeDependencies: [] },
      join(fs.tempDir, 'missing-worker.js')
    );

    await expect(context.buildProjectGraph(null)).rejects.toThrow(
      /fake-plugin/
    );
  });
});
