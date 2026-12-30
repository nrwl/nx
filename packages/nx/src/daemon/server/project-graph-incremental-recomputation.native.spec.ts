import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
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
      retryNativeProjectGraph: () => {},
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
        retryNativeProjectGraph: () => {},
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

  const nativeBuild = (root: string) => ({
    projectGraph: {
      nodes: { [root]: { name: root, type: 'lib', data: { root } } },
      dependencies: {},
      externalNodes: {},
    },
    sourceMaps: {},
    output: {},
    rustReferences: null,
    projectFileMapCache: {},
    errors: [],
  });

  // Serves whatever `nextGraph` resolves with; an invalidation bumps the
  // generation, as the engine's does.
  async function daemonWithEngine(
    nextGraph: () => Promise<{ revision: number; build: unknown }>
  ) {
    fs.createFilesSync({
      'nx.json': JSON.stringify({}),
      'package.json': JSON.stringify({ name: 'root' }),
    });
    vi.resetModules();
    const { setWorkspaceRoot } = await import('../../utils/workspace-root');
    setWorkspaceRoot(fs.tempDir);

    let generation = 1;
    const invalidate = vi.fn(() => {
      generation++;
    });
    const retry = vi.fn();
    const changeFiles = () => {
      generation++;
    };
    const dispose = vi.fn();
    const graphFile: { path?: string } = {};
    vi.doMock('../../native-bindings', async () => ({
      ...(await vi.importActual('../../native-bindings')),
      serializeNativeGraph: () => ({ projectGraph: '{}', sourceMaps: '{}' }),
    }));
    vi.doMock('../../project-graph/nx-deps-cache', async () => {
      const actual = await vi.importActual<
        typeof import('../../project-graph/nx-deps-cache')
      >('../../project-graph/nx-deps-cache');
      graphFile.path = actual.nxProjectGraph;
      return {
        ...actual,
        writeNativeCache: async () => {
          mkdirSync(dirname(actual.nxProjectGraph), { recursive: true });
          writeFileSync(actual.nxProjectGraph, '{}');
        },
      };
    });
    vi.doMock('../../project-graph/native-project-graph-engine', () => ({
      usesNativeProjectGraphEngine: () => true,
      leavesEngineForTs: () => false,
      disposeNativeProjectGraphEngine: dispose,
      invalidateNativeProjectGraph: invalidate,
      retryNativeProjectGraph: retry,
      watchProjectGraphWithEngine: async () => ({
        projectGraphGeneration: () => generation,
      }),
      currentProjectGraphFromEngine: nextGraph,
    }));
    const { getCachedSerializedProjectGraphPromise } =
      await import('./project-graph-incremental-recomputation');
    return {
      request: getCachedSerializedProjectGraphPromise,
      invalidate,
      retry,
      changeFiles,
      dispose,
      graphFile,
    };
  }

  it('has the engine retry a failed graph once per request', async () => {
    const { request, retry, invalidate } = await daemonWithEngine(async () => {
      throw new Error('module missing');
    });

    const failed = await request();
    await request();

    expect(failed.error).toBeTruthy();
    expect(retry).toHaveBeenCalledTimes(2);
    // The failure itself starts no rebuild, which could repeat for ever.
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('serves from the new engine when a reset disposes the one a request waits on', async () => {
    let rejectWaiting: (error: Error) => void;
    const answers = [
      async () => ({ revision: 7, build: nativeBuild('a') }),
      () =>
        new Promise<never>((_, reject) => {
          rejectWaiting = reject;
        }),
      async () => ({ revision: 1, build: nativeBuild('b') }),
    ];
    const { request, dispose, graphFile, invalidate } = await daemonWithEngine(
      () => answers.shift()!()
    );
    await request();
    await vi.waitFor(() => expect(existsSync(graphFile.path!)).toBe(true));

    const waiting = request();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    dispose.mockImplementation(() =>
      rejectWaiting(new Error('The project graph engine was disposed'))
    );
    // A deleted graph cache resets the daemon's state.
    rmSync(graphFile.path!);
    const afterReset = await request();
    const waited = await waiting;

    expect(dispose).toHaveBeenCalledTimes(1);
    expect(waited.error).toBeNull();
    expect(waited.projectGraph).toEqual(nativeBuild('b').projectGraph);
    expect(afterReset.projectGraph).toEqual(waited.projectGraph);
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('rebuilds a graph that a dotenv edit under one of its new roots may postdate', async () => {
    let release: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let revision = 0;
    const { request, invalidate } = await daemonWithEngine(async () => {
      await gate;
      return { revision: ++revision, build: nativeBuild('libs/new') };
    });
    const { queuePendingDotEnvEvents, hasPendingDotEnvEvidence } =
      await import('./dotenv-graph-changes');

    const waiting = request();
    queuePendingDotEnvEvents(['libs/new/.env.local'], 0);
    release!();
    const served = await waiting;

    expect(served.error).toBeNull();
    expect(revision).toBe(2);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(hasPendingDotEnvEvidence(0)).toBe(false);
  });

  it('serves no request a revision found to predate a dotenv edit', async () => {
    let release: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const answers = [
      () => gate.then(() => ({ revision: 1, build: nativeBuild('libs/new') })),
      () => gate.then(() => ({ revision: 1, build: nativeBuild('libs/new') })),
    ];
    const { request, invalidate, changeFiles } = await daemonWithEngine(
      () =>
        answers.shift()?.() ??
        Promise.resolve({ revision: 2, build: nativeBuild('libs/fresh') })
    );
    const { queuePendingDotEnvEvents } = await import('./dotenv-graph-changes');

    const first = request();
    await vi.waitFor(() => expect(answers).toHaveLength(1));
    changeFiles();
    const second = request();
    await vi.waitFor(() => expect(answers).toHaveLength(0));
    queuePendingDotEnvEvents(['libs/new/.env.local'], 0);
    release!();

    for (const served of await Promise.all([first, second])) {
      expect(Object.keys(served.projectGraph!.nodes)).toEqual(['libs/fresh']);
    }
    expect(invalidate).toHaveBeenCalledTimes(1);
  });

  it('keeps a graph whose roots own no queued dotenv edit', async () => {
    const { request, invalidate } = await daemonWithEngine(async () => ({
      revision: 1,
      build: nativeBuild('libs/new'),
    }));
    const { queuePendingDotEnvEvents } = await import('./dotenv-graph-changes');
    queuePendingDotEnvEvents(['tmp/other/.env.local'], 0);

    const served = await request();

    expect(served.error).toBeNull();
    expect(invalidate).not.toHaveBeenCalled();
  });
});
