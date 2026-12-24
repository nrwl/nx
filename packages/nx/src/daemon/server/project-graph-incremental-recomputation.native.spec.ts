import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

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
    vi.doUnmock('../../native-bindings');
    // Survives vi.resetModules(), and the next load would log as the daemon.
    global.NX_DAEMON = undefined;
    fs.cleanup();
  });

  it("serves the engine's revisions, committing each once, without loading plugins in JS", async () => {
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
    vi.doMock('../../native-bindings', async () => ({
      ...(await vi.importActual('../../native-bindings')),
      serializeNativeGraph: () => ({ projectGraph: '{}', sourceMaps: '{}' }),
    }));
    vi.doMock('../../project-graph/nx-deps-cache', async () => {
      const actual = await vi.importActual<
        typeof import('../../project-graph/nx-deps-cache')
      >('../../project-graph/nx-deps-cache');
      return {
        ...actual,
        // Leaves the graph file a persisted cache leaves, so a later request
        // does not take it for a deleted cache and reset.
        writeNativeCache: async () => {
          mkdirSync(dirname(actual.nxProjectGraph), { recursive: true });
          writeFileSync(actual.nxProjectGraph, '{}');
        },
      };
    });
    const graph = (name: string) => ({
      nodes: { [name]: { name, type: 'lib', data: { root: name } } },
      dependencies: {},
      externalNodes: {},
    });
    let revision = { revision: 1, projectGraph: graph('a') };
    let onStatus: ((status: unknown) => void) | undefined;
    let generation = 1;
    const invalidate = vi.fn();
    vi.doMock('../../project-graph/native-project-graph-engine', () => ({
      usesNativeProjectGraphEngine: () => true,
      disposeNativeProjectGraphEngine: () => {},
      invalidateNativeProjectGraph: invalidate,
      watchProjectGraphWithEngine: async (
        _path: string,
        status: (status: unknown) => void
      ) => {
        onStatus = status;
        return { projectGraphGeneration: () => generation };
      },
      currentProjectGraphFromEngine: async (
        _context: unknown,
        known?: number
      ) => ({
        revision: revision.revision,
        build:
          known === revision.revision
            ? undefined
            : {
                projectGraph: revision.projectGraph,
                sourceMaps: {},
                output: {},
                rustReferences: null,
                projectFileMapCache: {},
                errors: [],
              },
      }),
    }));

    const {
      getCachedSerializedProjectGraphPromise,
      invalidateGraphCache,
      registerProjectGraphRecomputationListener,
    } = await import('./project-graph-incremental-recomputation');
    const notified: unknown[] = [];
    registerProjectGraphRecomputationListener((projectGraph) =>
      notified.push(projectGraph)
    );

    const first = await getCachedSerializedProjectGraphPromise();
    // A change that leaves the files as they were keeps the revision.
    onStatus!({ status: 'updated', generation: 2 });
    const again = await getCachedSerializedProjectGraphPromise();
    revision = { revision: 2, projectGraph: graph('b') };
    generation = 2;
    onStatus!({ status: 'updated', generation: 3 });
    const second = await getCachedSerializedProjectGraphPromise();
    invalidateGraphCache();

    expect(first.error).toBeNull();
    expect(again).toBe(first);
    expect(second.projectGraph).toEqual(graph('b'));
    expect(notified).toEqual([graph('a'), graph('b')]);
    expect(invalidate).toHaveBeenCalled();
    expect(getPluginsSeparated).not.toHaveBeenCalled();
  });

  it.each([
    { leaves: true, recomputesInTs: true },
    { leaves: false, recomputesInTs: false },
  ])(
    'hands the graph to the TS recompute only when the engine says so ($leaves)',
    async ({ leaves, recomputesInTs }) => {
      fs.createFilesSync({
        'nx.json': JSON.stringify({}),
        'package.json': JSON.stringify({ name: 'root' }),
      });

      vi.resetModules();
      const { setWorkspaceRoot } = await import('../../utils/workspace-root');
      setWorkspaceRoot(fs.tempDir);

      const loadFailure = new Error('the TS recompute loaded plugins');
      const getPluginsSeparated = vi.fn().mockRejectedValue(loadFailure);
      vi.doMock('../../project-graph/plugins/get-plugins', async () => ({
        ...(await vi.importActual('../../project-graph/plugins/get-plugins')),
        getPluginsSeparated,
      }));
      const refused = new Error('worker refused');
      let engine = true;
      const leavesEngineForTs = vi.fn(() => {
        engine = !leaves;
        return leaves;
      });
      vi.doMock('../../project-graph/native-project-graph-engine', () => ({
        usesNativeProjectGraphEngine: () => engine,
        leavesEngineForTs,
        disposeNativeProjectGraphEngine: () => {},
        invalidateNativeProjectGraph: () => {},
        watchProjectGraphWithEngine: async () => ({
          projectGraphGeneration: () => 1,
        }),
        currentProjectGraphFromEngine: async () => {
          throw refused;
        },
      }));

      const { getCachedSerializedProjectGraphPromise } =
        await import('./project-graph-incremental-recomputation');
      const served = await getCachedSerializedProjectGraphPromise();

      expect(leavesEngineForTs).toHaveBeenCalledWith(refused);
      expect(getPluginsSeparated).toHaveBeenCalledTimes(recomputesInTs ? 1 : 0);
      expect(served.error).toBe(recomputesInTs ? loadFailure : refused);
    }
  );
});
