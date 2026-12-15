import { TempFs } from '../../internal-testing-utils/temp-fs';

// See project-graph-incremental-recomputation.spec.ts.
vi.mock('../../utils/perf-logging', () => ({}));

describe('daemon recomputation through the workspace context engine', () => {
  let fs: TempFs;

  beforeEach(() => {
    fs = new TempFs('pgir-native');
  });

  afterEach(() => {
    vi.doUnmock('../../project-graph/native-project-graph-engine');
    vi.doUnmock('../../project-graph/plugins/get-plugins');
    vi.doUnmock('../../project-graph/nx-deps-cache');
    vi.doUnmock('../../native');
    fs.cleanup();
  });

  it('builds through the engine without loading plugins in JS', async () => {
    fs.createFilesSync({
      'nx.json': JSON.stringify({}),
      'package.json': JSON.stringify({ name: 'root' }),
    });

    vi.resetModules();
    const { setWorkspaceRoot } = await import('../../utils/workspace-root');
    setWorkspaceRoot(fs.tempDir);

    const getPluginsSeparated = vi.fn();
    vi.doMock('../../project-graph/plugins/get-plugins', async () => ({
      ...(await vi.importActual('../../project-graph/plugins/get-plugins')),
      getPluginsSeparated,
    }));
    vi.doMock('../../native', async () => ({
      ...(await vi.importActual('../../native')),
      serializeNativeGraph: () => ({ projectGraph: '{}', sourceMaps: '{}' }),
    }));
    vi.doMock('../../project-graph/nx-deps-cache', async () => ({
      ...(await vi.importActual('../../project-graph/nx-deps-cache')),
      writeNativeCache: async () => {},
    }));
    const projectGraph = { nodes: {}, dependencies: {}, externalNodes: {} };
    const builds: Array<string | null> = [];
    vi.doMock('../../project-graph/native-project-graph-engine', () => ({
      usesNativeProjectGraphEngine: () => true,
      resetNativeProjectGraphEngine: () => {},
      disposeNativeProjectGraphEngine: () => {},
      buildProjectGraphWithEngine: async (fileMapCachePath: string | null) => {
        builds.push(fileMapCachePath);
        return {
          projectGraph,
          sourceMaps: {},
          output: {},
          rustReferences: null,
          projectFileMapCache: {},
          state: null,
          errors: [],
          capabilities: [],
        };
      },
    }));

    const { getCachedSerializedProjectGraphPromise, invalidateGraphCache } =
      await import('./project-graph-incremental-recomputation');
    const { nxFileMap } = await import('../../project-graph/nx-deps-cache');

    const first = await getCachedSerializedProjectGraphPromise();
    invalidateGraphCache();
    await getCachedSerializedProjectGraphPromise();

    expect(first.error).toBeNull();
    expect(first.projectGraph).toBe(projectGraph);
    // The engine keeps its last build; the daemon passes only where the
    // cache on disk is, for the engine's first build.
    expect(builds).toEqual([nxFileMap, nxFileMap]);
    expect(getPluginsSeparated).not.toHaveBeenCalled();
  });
});
