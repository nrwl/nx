import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { TempFs } from '../../internal-testing-utils/temp-fs';

// See project-graph-incremental-recomputation.spec.ts.
vi.mock('../../utils/perf-logging', () => ({}));

describe('daemon recomputation with the Rust assembler', () => {
  let fs: TempFs;

  beforeEach(() => {
    fs = new TempFs('pgir-native');
  });

  afterEach(() => {
    vi.doUnmock('../../project-graph/build-project-graph-native');
    vi.doUnmock('../../project-graph/plugins/get-plugins');
    fs.cleanup();
  });

  it('hands each build the file map cache the last winning build returned', async () => {
    fs.createFilesSync({
      'nx.json': JSON.stringify({}),
      'package.json': JSON.stringify({ name: 'root' }),
      'libs/foo/project.json': JSON.stringify({ name: 'foo' }),
    });

    vi.resetModules();
    const { setWorkspaceRoot } = await import('../../utils/workspace-root');
    setWorkspaceRoot(fs.tempDir);

    // Real handles, so persisting the graph writes them as it would in Nx.
    const { readNativeFileMapCache } = await import('../../native');
    const handle = (name: string) => {
      const path = join(fs.tempDir, `${name}.json`);
      writeFileSync(
        path,
        JSON.stringify({
          version: '6.0',
          nxVersion: name,
          pathMappings: {},
          nxJsonPlugins: [],
          fileMap: { nonProjectFiles: [], projectFileMap: {} },
        })
      );
      return readNativeFileMapCache(path)!;
    };
    const caches = [handle('first'), handle('second')];

    const previousCaches: unknown[] = [];
    vi.doMock('../../project-graph/plugins/get-plugins', async () => ({
      ...(await vi.importActual('../../project-graph/plugins/get-plugins')),
      getPlugins: async () => [],
      getPluginsSeparated: async () => ({
        specifiedPlugins: [],
        defaultPlugins: [],
      }),
    }));
    vi.doMock('../../project-graph/build-project-graph-native', () => ({
      canBuildProjectGraphNatively: () => true,
      buildProjectGraphNative: async (
        _projects: unknown,
        _externalNodes: unknown,
        _files: unknown,
        previousCache: unknown
      ) => {
        previousCaches.push(previousCache);
        return {
          projectGraph: { nodes: {}, dependencies: {}, externalNodes: {} },
          projectFileMapCache: caches[previousCaches.length - 1],
        };
      },
    }));

    const { getCachedSerializedProjectGraphPromise, invalidateGraphCache } =
      await import('./project-graph-incremental-recomputation');

    expect((await getCachedSerializedProjectGraphPromise()).error).toBeNull();
    invalidateGraphCache();
    expect((await getCachedSerializedProjectGraphPromise()).error).toBeNull();

    // The first build finds no persisted cache in the fresh workspace. The
    // second gets the handle itself, not a re-read of the persisted copy.
    expect(previousCaches[0]).toBeNull();
    expect(previousCaches[1]).toBe(caches[0]);
  });
});
