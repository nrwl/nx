import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { TempFs } from '../../internal-testing-utils/temp-fs';

// See project-graph-incremental-recomputation.spec.ts.
vi.mock('../../utils/perf-logging', () => ({}));

describe('daemon recomputation through the Rust pipeline', () => {
  let fs: TempFs;

  beforeEach(() => {
    fs = new TempFs('pgir-native');
  });

  afterEach(() => {
    vi.doUnmock('../../project-graph/build-project-graph-native');
    vi.doUnmock('../../project-graph/plugins/get-plugins');
    vi.doUnmock('../../project-graph/nx-deps-cache');
    vi.doUnmock('../../native');
    fs.cleanup();
  });

  it('starts each build from the state the last winning build returned', async () => {
    fs.createFilesSync({
      'nx.json': JSON.stringify({}),
      'package.json': JSON.stringify({ name: 'root' }),
      'libs/foo/project.json': JSON.stringify({ name: 'foo' }),
    });

    vi.resetModules();
    const { setWorkspaceRoot } = await import('../../utils/workspace-root');
    setWorkspaceRoot(fs.tempDir);

    // A real cache handle, so persisting the graph writes it as Nx would.
    const { readNativeFileMapCache } = await import('../../native');
    const cachePath = join(fs.tempDir, 'cache.json');
    writeFileSync(
      cachePath,
      JSON.stringify({
        version: '6.0',
        nxVersion: 'x',
        pathMappings: {},
        nxJsonPlugins: [],
        fileMap: { nonProjectFiles: [], projectFileMap: {} },
      })
    );
    const cache = readNativeFileMapCache(cachePath)!;
    // States are opaque to the daemon; identity is all it may rely on.
    const states = [{ build: 1 }, { build: 2 }];

    const previous: Array<{ state?: unknown; changes?: unknown }> = [];
    vi.doMock('../../project-graph/plugins/get-plugins', async () => ({
      ...(await vi.importActual('../../project-graph/plugins/get-plugins')),
      getPlugins: async () => [],
      getPluginsSeparated: async () => ({
        specifiedPlugins: [],
        defaultPlugins: [],
      }),
    }));
    vi.doMock('../../native', async () => ({
      ...(await vi.importActual('../../native')),
      serializeNativeGraph: () => ({ projectGraph: '{}', sourceMaps: '{}' }),
    }));
    vi.doMock('../../project-graph/nx-deps-cache', async () => ({
      ...(await vi.importActual('../../project-graph/nx-deps-cache')),
      writeNativeCache: async () => {},
    }));
    vi.doMock('../../project-graph/build-project-graph-native', () => ({
      canBuildProjectGraphNatively: () => true,
      buildProjectGraphNative: async (
        _plugins: unknown,
        _nxJson: unknown,
        options: { state?: unknown; changes?: unknown }
      ) => {
        previous.push(options);
        return {
          projectGraph: { nodes: {}, dependencies: {}, externalNodes: {} },
          sourceMaps: {},
          rustReferences: null,
          projectFileMapCache: cache,
          state: states[previous.length - 1],
          output: {},
          errors: [],
        };
      },
    }));

    const { getCachedSerializedProjectGraphPromise, invalidateGraphCache } =
      await import('./project-graph-incremental-recomputation');

    expect((await getCachedSerializedProjectGraphPromise()).error).toBeNull();
    invalidateGraphCache();
    expect((await getCachedSerializedProjectGraphPromise()).error).toBeNull();

    // The first build has no state yet; the second gets the first's.
    expect(previous[0].state).toBeUndefined();
    expect(previous[1].state).toBe(states[0]);
    expect(previous[1].changes).toEqual({ updatedFiles: {}, deletedFiles: [] });
  });
});
