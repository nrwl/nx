import { readFileSync } from 'fs';
import { join } from 'path';
import { TempFs } from '../internal-testing-utils/temp-fs';
import { SOCKET_REFUSED_EXIT_CODE } from '../utils/socket-refused-exit-code';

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
    const { WorkspaceContext } = await import('../native-bindings');
    const context = new WorkspaceContext(
      fs.tempDir,
      join(fs.tempDir, '.nx/workspace-data')
    );
    const spawned: string[] = [];
    const pids: number[] = [];
    const resolutions: unknown[] = [];
    const defaultPlugins: string[] = [];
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
        defaultPlugins: [...defaultPlugins],
      }),
      async (resolution) => {
        resolutions.push(resolution);
        if (local && !resolution.projects) return [];
        const options = (name: string) => ({
          plugin: name,
          name,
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
        });
        return [
          { options: options('fake-plugin'), index: 0, isDefault: false },
          ...resolution.defaultPlugins.map((name) => ({
            options: options(name),
            isDefault: true,
          })),
        ];
      },
      async () => ({}),
      undefined,
      undefined,
      ({ name, pid }) => {
        spawned.push(name);
        pids.push(pid);
      }
    );
    dispose.push(() => context.disposeProjectGraph());
    return { context, spawned, pids, resolutions, defaultPlugins };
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
      { plugins: ['fake-plugin'], defaultPlugins: [], projects: null },
      {
        plugins: ['fake-plugin'],
        defaultPlugins: [],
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

  it('reloads its plugins when the default plugins that apply change', async () => {
    const { context, spawned, defaultPlugins } = await engine({
      fakeNodes: {},
      fakeDependencies: [],
    });
    await context.buildProjectGraph(null);
    expect(spawned.splice(0)).toEqual(['fake-plugin']);

    defaultPlugins.push('default-plugin');
    await context.buildProjectGraph(null);
    expect(spawned.splice(0).sort()).toEqual(['default-plugin', 'fake-plugin']);

    defaultPlugins.pop();
    await context.buildProjectGraph(null);
    expect(spawned).toEqual(['fake-plugin']);
  });

  it('runs its plugins in the environment they were last sent', async () => {
    const { context, pids } = await engine({
      fakeEnvTag: 'NX_FAKE_ENV',
      fakeDependencies: [],
    });
    const tags = async () =>
      (await context.buildProjectGraph(null)).projectGraph.nodes.app.data.tags;
    const spawnEnv = (value: string) => ({
      PATH: process.env.PATH ?? '',
      SWC_NODE_PROJECT: join(__dirname, '../../tsconfig.lib.json'),
      NX_FAKE_ENV: value,
    });
    expect(await tags()).toEqual(['unset']);

    const failures = await context.setProjectGraphWorkerEnv(
      { NX_FAKE_ENV: 'sent' },
      spawnEnv('spawned')
    );

    expect(failures).toEqual([]);
    expect(await tags()).toEqual(['sent']);
    expect(pids).toHaveLength(1);

    process.kill(pids[0]);
    await vi.waitFor(() => expect(() => process.kill(pids[0], 0)).toThrow());
    expect(await tags()).toEqual(['spawned']);
    expect(pids).toHaveLength(2);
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
    const { readWorkspaceFileMap } = await import('../native-bindings');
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
    const { readWorkspaceFileMap } = await import('../native-bindings');
    const { projectFiles, globalFiles } = changed.build!.fileReferences;
    expect(
      readWorkspaceFileMap(projectFiles, globalFiles).projectFileMap.app.map(
        (f) => f.file
      )
    ).toContain('apps/app/other.ts');
    expect(statuses[0]).toBe('pending');
    expect(statuses).toContain('updated');
  });

  it('retries a watched graph only when its latest build failed', async () => {
    const nxJson: any = {
      fakeNodes: {},
      fakeDependencies: [],
      fakeFail: 'boom',
      fakeFailHooks: ['createDependencies'],
    };
    const { context } = await engine(nxJson);
    context.watchProjectGraph(null, () => {});
    const failed = await context.projectGraph();
    expect(failed.build!.errors).not.toEqual([]);

    // A rebuild for the fix is due, so the retry adds none.
    delete nxJson.fakeFail;
    context.invalidateProjectGraph();
    const due = context.projectGraphGeneration();
    context.retryProjectGraph();
    expect(context.projectGraphGeneration()).toBe(due);
    const fixed = await context.projectGraph();
    expect(fixed.build!.errors).toEqual([]);

    context.retryProjectGraph();
    expect(context.projectGraphGeneration()).toBe(due);

    nxJson.fakeFail = 'boom';
    context.invalidateProjectGraph();
    const failedAgain = await context.projectGraph();
    context.retryProjectGraph();
    const retried = await context.projectGraph();
    expect(retried.revision).toBeGreaterThan(failedAgain.revision);
  });

  it('retries a watched graph whose plugin did not load', async () => {
    const worker = join(fs.tempDir, 'late-worker.js');
    const { context } = await engine(
      { fakeNodes: {}, fakeDependencies: [] },
      worker
    );
    context.watchProjectGraph(null, () => {});
    await expect(context.projectGraph()).rejects.toThrow(/fake-plugin/);

    fs.createFileSync(
      'late-worker.js',
      `require(${JSON.stringify(fakeWorker)});`
    );
    context.retryProjectGraph();

    expect((await context.projectGraph()).build!.errors).toEqual([]);
  });

  it('rejects with the error reading its inputs threw', async () => {
    fs.createFilesSync({ 'nx.json': '{}' });
    const { WorkspaceContext } = await import('../native-bindings');
    const context = new WorkspaceContext(
      fs.tempDir,
      join(fs.tempDir, '.nx/workspace-data')
    );
    class InputsError extends Error {}
    const thrown = new InputsError('Cannot parse tsconfig.base.json');
    context.configureProjectGraph(
      async () => {
        throw thrown;
      },
      async () => [],
      async () => ({})
    );
    dispose.push(() => context.disposeProjectGraph());

    await expect(context.buildProjectGraph(null)).rejects.toBe(thrown);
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

  it('writes the graph cache from the graph it serialized', async () => {
    const { context } = await engine({
      fakeNodes: {
        'apps/app/project.json': {
          projects: { 'apps/app': { name: 'app' } },
        },
      },
      fakeDependencies: [
        {
          type: 'static',
          source: 'app',
          target: 'lib',
          sourceFile: 'apps/app/main.ts',
        },
      ],
    });
    const build = await context.buildProjectGraph(null);
    const { serializeNativeGraph, writeNativeGraphCache } =
      await import('../native-bindings');
    const paths = {
      projectGraph: join(fs.tempDir, 'out/project-graph.json'),
      sourceMaps: join(fs.tempDir, 'out/source-maps.json'),
      fileMap: join(fs.tempDir, 'out/file-map.json'),
    };

    await writeNativeGraphCache(build.output, build.fileMapCache, paths, 1234);

    const read = (path: string) => JSON.parse(readFileSync(path, 'utf-8'));
    expect(read(paths.projectGraph)).toEqual({
      ...build.projectGraph,
      errors: [],
      computedAt: 1234,
    });
    const { readNativeSourceMaps } = await import('../native-bindings');
    expect(read(paths.sourceMaps)).toEqual(readNativeSourceMaps(build.output));
    expect(read(paths.fileMap).fileMap.projectFileMap.app).toEqual([
      { file: 'apps/app/main.ts', hash: expect.any(String), deps: ['lib'] },
      { file: 'apps/app/project.json', hash: expect.any(String) },
    ]);
    expect(JSON.parse(serializeNativeGraph(build.output).projectGraph)).toEqual(
      build.projectGraph
    );
  });

  describe('a worker that cannot start', () => {
    const env = ['NX_NATIVE_EXPERIMENT', 'SANDBOX_RUNTIME'] as const;
    let saved: Partial<Record<(typeof env)[number], string>>;

    beforeEach(() => {
      saved = Object.fromEntries(env.map((key) => [key, process.env[key]]));
      process.env.NX_NATIVE_EXPERIMENT = 'true';
    });

    afterEach(async () => {
      for (const key of env) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      const { resetIsolationFallbackForTesting } =
        await import('./plugins/get-plugins');
      resetIsolationFallbackForTesting();
    });

    async function failedBuild(exitCode: number) {
      fs.createFileSync('exiting-worker.js', `process.exit(${exitCode});`);
      const { context } = await engine(
        { fakeDependencies: [] },
        join(fs.tempDir, 'exiting-worker.js')
      );
      return context.buildProjectGraph(null).then(
        () => {
          throw new Error('the build succeeded');
        },
        (error: unknown) => error
      );
    }

    it("rejects with the plugin host's code and exit", async () => {
      const { IsolatedPluginClientErrorCode } =
        await import('../native-bindings');

      expect(await failedBuild(SOCKET_REFUSED_EXIT_CODE)).toMatchObject({
        code: IsolatedPluginClientErrorCode.PluginWorkerExitedBeforeConnect,
        exitCode: SOCKET_REFUSED_EXIT_CODE,
      });
    });

    it('moves the build to TS in a sandbox', async () => {
      process.env.SANDBOX_RUNTIME = '1';
      const { leavesEngineForTs, usesNativeProjectGraphEngine } =
        await import('./native-project-graph-engine');
      const { output } = await import('../utils/output');
      const warn = vi.spyOn(output, 'warn').mockImplementation(() => {});

      expect(usesNativeProjectGraphEngine()).toBe(true);
      expect(leavesEngineForTs(await failedBuild(1))).toBe(true);
      expect(usesNativeProjectGraphEngine()).toBe(false);
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('keeps a failure outside a sandbox', async () => {
      delete process.env.SANDBOX_RUNTIME;
      const { leavesEngineForTs, usesNativeProjectGraphEngine } =
        await import('./native-project-graph-engine');

      expect(leavesEngineForTs(await failedBuild(1))).toBe(false);
      expect(usesNativeProjectGraphEngine()).toBe(true);
    });
  });
});
