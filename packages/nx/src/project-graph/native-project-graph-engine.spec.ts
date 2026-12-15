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
    workerScript = fakeWorker,
    writeFiles = true,
    // Resolves the plugin only once the core plugins' projects are known, as
    // JS does for a plugin in the workspace.
    local = false
  ) {
    if (writeFiles)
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
          typescriptResolvable: false,
          catalogsHash: '',
        },
        lockFiles: ['package-lock.json'],
      }),
      async (resolution) => {
        resolutions.push(resolution);
        if (local && !resolution.projects) return [];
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
    const { context, spawned, resolutions } = await engine(
      {
        plugins: ['fake-plugin'],
        fakeNodes: {
          'apps/app/project.json': {
            projects: { 'apps/app': { name: 'app', tags: ['fake'] } },
          },
        },
        fakeDependencies: [],
      },
      fakeWorker,
      true,
      true
    );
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
    // A plugin JS cannot resolve without projects waits for the core plugins.
    expect(resolutions).toEqual([
      { plugins: ['fake-plugin'], projects: null },
      {
        plugins: ['fake-plugin'],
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

  it('updates from its last build as a fresh build would', async () => {
    const nxJson = { fakeNodes: {}, fakeDependencies: [] };
    const { context } = await engine(nxJson);
    await context.buildProjectGraph(null);

    // Projects keep their roots, so the build updates the last one's files.
    fs.createFileSync('apps/app/other.ts', 'other');
    fs.removeFileSync('apps/app/main.ts');
    context.incrementalUpdate(['apps/app/other.ts'], ['apps/app/main.ts']);
    const updated = await context.buildProjectGraph(null);
    const { context: other } = await engine(nxJson, fakeWorker, false);
    const fresh = await other.buildProjectGraph(null);

    expect(updated.projectGraph).toEqual(fresh.projectGraph);
    expect(Object.keys(updated.projectGraph.nodes).sort()).toEqual([
      'app',
      'lib',
    ]);
    const { readWorkspaceFileMap } = await import('../native');
    const files = (build: typeof updated) =>
      readWorkspaceFileMap(
        build.fileReferences.projectFiles,
        build.fileReferences.globalFiles
      );
    expect(files(updated)).toEqual(files(fresh));
    expect(files(updated).projectFileMap.app.map((f) => f.file)).toEqual([
      'apps/app/other.ts',
      'apps/app/project.json',
    ]);
  });

  it('rebuilds a watched graph when its files change', async () => {
    const { context } = await engine({ fakeNodes: {}, fakeDependencies: [] });
    const statuses: string[] = [];
    context.watchProjectGraph(null, ({ status }) => statuses.push(status));

    const first = await context.projectGraph();
    fs.createFileSync('apps/app/other.ts', 'other');
    context.incrementalUpdate(['apps/app/other.ts'], []);
    const changed = await context.projectGraph();
    fs.createFileSync('libs/extra/project.json', JSON.stringify({ name: 'x' }));
    context.incrementalUpdate(['libs/extra/project.json'], []);
    const added = await context.projectGraph();
    context.invalidateProjectGraph();
    const forced = await context.projectGraph();

    expect(changed.revision).toBeGreaterThan(first.revision);
    expect(Object.keys(added.build!.projectGraph.nodes)).toContain('x');
    expect(forced.revision).toBeGreaterThan(added.revision);
    const known = await context.projectGraph(forced.revision);
    expect(known.revision).toBe(forced.revision);
    expect(known.build).toBeUndefined();
    const { readWorkspaceFileMap } = await import('../native');
    const { projectFiles, globalFiles } = changed.build!.fileReferences;
    expect(
      readWorkspaceFileMap(projectFiles, globalFiles).projectFileMap.app.map(
        (f) => f.file
      )
    ).toContain('apps/app/other.ts');
    expect(statuses[0]).toBe('pending');
    expect(statuses).toContain('updated');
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
