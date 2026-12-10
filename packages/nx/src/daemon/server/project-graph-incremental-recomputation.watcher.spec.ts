import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { TempFs } from '../../internal-testing-utils/temp-fs';

// Loading the module under test pulls in the daemon's modules, which register
// a process-global PerformanceObserver. That observer outlives
// each test's isolated module registry, so a measure emitted by the last real
// compute would dispatch after teardown and its lazy requires would throw.
vi.mock('../../utils/perf-logging', () => ({}));

// These cases drive a real compute, so they need working plugin-worker
// isolation. Where forked workers cannot start (containers, agent sandboxes)
// every case stalls to the suite timeout; run with NX_ISOLATE_PLUGINS=false.
// The first case additionally needs real watcher event delivery, which a
// container filesystem does not provide, and fails there either way.
describe('getCachedSerializedProjectGraphPromise — watcher race coverage', () => {
  let fs: TempFs;

  beforeEach(() => {
    fs = new TempFs('pgir-race');
  });

  afterEach(() => {
    fs.cleanup();
  });

  // The context skips the cache folder it was built with. A changed
  // `cacheDirectory` rebuilds it before the next request, never inside the
  // change callback that reported it.
  it('rebuilds the workspace context once nx.json moves the cache folder', async () => {
    fs.createFilesSync({
      'nx.json': JSON.stringify({}),
      'package.json': JSON.stringify({ name: 'root' }),
      'tmp/keep.txt': 'k',
      'tmp/nx-cache/h1/code': 'c',
    });

    vi.resetModules();
    const { setWorkspaceRoot } = await import('../../utils/workspace-root');
    setWorkspaceRoot(fs.tempDir);

    const {
      expandFilesInputUsingContext,
      setupWorkspaceContext,
      stopWatchingWorkspaceContext,
    } = await import('../../utils/workspace-context');
    const {
      getCachedSerializedProjectGraphPromise,
      resetIfCacheDirectoryMoved,
      routeAppliedChanges,
    } = await import('./project-graph-incremental-recomputation');
    const readTmp = async () =>
      (await expandFilesInputUsingContext(fs.tempDir, ['tmp/**'], [])).sort();

    setupWorkspaceContext(fs.tempDir, { watch: true });
    try {
      await getCachedSerializedProjectGraphPromise();
      expect(await readTmp()).toEqual(['tmp/keep.txt', 'tmp/nx-cache/h1/code']);

      writeFileSync(
        join(fs.tempDir, 'nx.json'),
        JSON.stringify({ cacheDirectory: 'tmp/nx-cache' })
      );
      routeAppliedChanges({
        seq: 1,
        createdFiles: [],
        updatedFiles: [{ file: 'nx.json', hash: 'changed' }],
        deletedFiles: [],
      });
      resetIfCacheDirectoryMoved();

      expect(await readTmp()).toEqual(['tmp/keep.txt']);
      await getCachedSerializedProjectGraphPromise();
    } finally {
      stopWatchingWorkspaceContext();
    }
  }, 60_000);

  // Reproduces the spread-test flake shape end-to-end: write a new
  // project.json, then poll the graph until the watcher event lands. If the
  // daemon serves a stale cache the project never appears and the poll
  // exhausts — that's the bug. Note this proves eventual delivery, not
  // delivery before the next compute: a regression that merely delays the
  // event passes here.
  //
  // vi.resetModules + fresh imports are required: cache-directory.ts evaluates
  // workspaceDataDirectory as a `const` at module load, so without a
  // fresh module graph the daemon would write its cache into the real
  // workspace under test.
  // Own timeout: the first graph compute alone runs 10-20s, so the default
  // leaves no room for the poll and the test dies by timeout, not assertion.
  it('returns a fresh graph reflecting an in-flight project add', async () => {
    fs.createFilesSync({
      'nx.json': JSON.stringify({}),
      'package.json': JSON.stringify({ name: 'root' }),
    });

    vi.resetModules();
    const { setWorkspaceRoot } = await import('../../utils/workspace-root');
    setWorkspaceRoot(fs.tempDir);

    const {
      setupWorkspaceContext,
      subscribeToWorkspaceChanges,
      stopWatchingWorkspaceContext,
    } = await import('../../utils/workspace-context');
    const { getCachedSerializedProjectGraphPromise, routeAppliedChanges } =
      await import('./project-graph-incremental-recomputation');

    setupWorkspaceContext(fs.tempDir, { watch: true });
    subscribeToWorkspaceChanges(fs.tempDir, (err, batch) => {
      if (err || !batch) return;
      routeAppliedChanges(batch);
    });
    const watcher = { stop: async () => stopWatchingWorkspaceContext() };

    try {
      // First request — graph has no 'foo' project.
      const first = await getCachedSerializedProjectGraphPromise();
      expect(first.projectGraph?.nodes?.foo).toBeUndefined();

      // Add a project on disk and request the graph. The watcher pipeline has
      // to deliver this event; poll instead of demanding it lands before the
      // very next compute, which CPU contention alone can delay. A dropped
      // event never surfaces the project, so the regression still fails here.
      mkdirSync(join(fs.tempDir, 'libs', 'foo'), { recursive: true });
      writeFileSync(
        join(fs.tempDir, 'libs', 'foo', 'project.json'),
        JSON.stringify({ name: 'foo', root: 'libs/foo' })
      );
      let second = await getCachedSerializedProjectGraphPromise();
      const deadline = Date.now() + 10_000;
      while (!second.projectGraph?.nodes?.foo && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        second = await getCachedSerializedProjectGraphPromise();
      }

      // A missed watcher event makes the daemon re-serve the first
      // graph, which has no 'foo'.
      expect(second.projectGraph?.nodes?.foo).toBeDefined();
      expect(second.projectGraph?.nodes?.foo?.data?.root).toBe('libs/foo');
    } finally {
      await watcher.stop();
    }
  }, 60_000);

  // Covers the freshness-gate path inside kickOffRecompute: if nx.json's
  // `plugins` field changes between kickoff and commit, the in-flight
  // IIFE must discard its result (built against the older plugin set)
  // and let a successor recompute against the new disk state. Without
  // the gate, cachedSerializedProjectGraphPromise was last-kickoff-wins
  // and could return a stale graph (see spread.test.ts middle-plugin
  // flake).
  //
  // Mocks getPluginsSeparated only to park the first IIFE between its
  // synchronous hash snapshot and its commit — that gap is the window
  // the bug lives in. The mock controls timing, not logic; the real
  // gate + real currentNxJsonPluginsHash run.
  it('discards stale recompute when nx.json plugins change mid-compute', async () => {
    fs.createFilesSync({
      'nx.json': JSON.stringify({ plugins: ['./tools/plugin-a'] }),
      'package.json': JSON.stringify({ name: 'root' }),
    });

    vi.resetModules();
    const { setWorkspaceRoot } = await import('../../utils/workspace-root');
    setWorkspaceRoot(fs.tempDir);

    // Park the first IIFE between its synchronous hash snapshot and
    // its commit — that gap is the bug window. Real getPluginsSeparated
    // resolves too fast to rewrite nx.json in between, so we gate it
    // here to control timing only.
    let resolveFirstPlugins: () => void;
    const firstPluginsGate = new Promise<void>((resolve) => {
      resolveFirstPlugins = resolve;
    });
    let pluginsCallCount = 0;
    vi.doMock('../../project-graph/plugins/get-plugins', () => ({
      __esModule: true,
      getPlugins: vi.fn(async () => []),
      getPluginsSeparated: vi.fn(async () => {
        pluginsCallCount++;
        if (pluginsCallCount === 1) {
          await firstPluginsGate;
        }
        return { specifiedPlugins: [], defaultPlugins: [] };
      }),
    }));

    const { serverLogger } = await import('../logger');
    const logSpy = vi.spyOn(serverLogger, 'log');

    const {
      scheduleProjectGraphRecomputation,
      getCachedSerializedProjectGraphPromise,
    } = await import('./project-graph-incremental-recomputation');

    // Kick off compute #1 — snapshot captured synchronously here.
    scheduleProjectGraphRecomputation([], ['__trigger.txt'], []);

    // Rewrite nx.json so disk diverges from the snapshot. The IIFE is
    // still parked on firstPluginsGate, so it hasn't yet read plugins.
    writeFileSync(
      join(fs.tempDir, 'nx.json'),
      JSON.stringify({ plugins: ['./tools/plugin-b'] })
    );

    // Let compute #1 proceed. It computes, hits the gate, sees disk
    // hash != snapshot hash, logs the discard, and kicks a successor.
    resolveFirstPlugins!();

    await getCachedSerializedProjectGraphPromise();

    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('Discarding stale recompute result')
    );
    // First IIFE bailed → kicked successor → at least two getPlugins calls.
    expect(pluginsCallCount).toBeGreaterThanOrEqual(2);
  });

  // kickOffRecompute() runs fire-and-forget, so a rejecting prologue used to
  // crash the daemon with an unhandled rejection. A requester's own try/catch
  // hides that, so the only observable distinguishing fixed from broken is
  // whether the orphaned promise rejects unhandled — hence the process listener.
  it('keeps the daemon alive when a recompute plugin load rejects', async () => {
    fs.createFilesSync({
      'nx.json': JSON.stringify({ plugins: ['./tools/plugin-a'] }),
      'package.json': JSON.stringify({ name: 'root' }),
    });

    vi.resetModules();
    const { setWorkspaceRoot } = await import('../../utils/workspace-root');
    setWorkspaceRoot(fs.tempDir);

    const pluginLoadError = new Error('plugin boom');
    let pluginsCallCount = 0;
    vi.doMock('../../project-graph/plugins/get-plugins', () => ({
      __esModule: true,
      getPlugins: vi.fn(async () => []),
      getPluginsSeparated: vi.fn(async () => {
        pluginsCallCount++;
        throw pluginLoadError;
      }),
    }));

    const {
      scheduleProjectGraphRecomputation,
      getCachedSerializedProjectGraphPromise,
    } = await import('./project-graph-incremental-recomputation');

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      // Fire-and-forget kickoff — nobody awaits the stored promise.
      scheduleProjectGraphRecomputation([], ['__trigger.txt'], []);

      // Let the IIFE reject and give Node room to flag an unhandled rejection.
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));

      // An unhandled orphaned rejection crashes the daemon.
      expect(
        unhandled.filter(
          (r) =>
            r === pluginLoadError ||
            (r instanceof Error && r.message.includes('plugin boom'))
        )
      ).toEqual([]);

      // A requester gets an errorResult, not a throw.
      const result = await getCachedSerializedProjectGraphPromise();
      expect(result.projectGraph).toBeNull();
      expect(result.error).toBeDefined();

      // Errored result clears the cache, so the next request retries.
      const callsBeforeRetry = pluginsCallCount;
      await getCachedSerializedProjectGraphPromise();
      expect(pluginsCallCount).toBeGreaterThan(callsBeforeRetry);
    } finally {
      process.removeListener('unhandledRejection', onUnhandled);
    }
  });

  it('serves the newer graph when an older plugin load fails', async () => {
    fs.createFilesSync({
      'nx.json': JSON.stringify({}),
      'libs/foo/project.json': JSON.stringify({ name: 'before' }),
    });

    vi.resetModules();
    const { setWorkspaceRoot } = await import('../../utils/workspace-root');
    setWorkspaceRoot(fs.tempDir);

    let releaseOlderLoad: () => void;
    const heldLoad = new Promise<void>((resolve) => {
      releaseOlderLoad = resolve;
    });
    let olderLoadStarted: () => void;
    const olderLoad = new Promise<void>((resolve) => {
      olderLoadStarted = resolve;
    });
    let holdNextLoad = false;
    let loadError: Error | undefined;
    vi.doMock('../../project-graph/plugins/get-plugins', async () => {
      const actual = await vi.importActual<
        typeof import('../../project-graph/plugins/get-plugins')
      >('../../project-graph/plugins/get-plugins');
      return {
        ...actual,
        getPluginsSeparated: async (
          ...args: Parameters<typeof actual.getPluginsSeparated>
        ) => {
          if (holdNextLoad) {
            holdNextLoad = false;
            olderLoadStarted();
            await heldLoad;
            throw new Error('The older plugin load failed');
          }
          if (loadError) {
            throw loadError;
          }
          return actual.getPluginsSeparated(...args);
        },
      };
    });
    const {
      getCachedSerializedProjectGraphPromise,
      invalidateGraphCache,
      scheduleProjectGraphRecomputation,
    } = await import('./project-graph-incremental-recomputation');

    const before = await getCachedSerializedProjectGraphPromise();
    expect(before.projectGraph.nodes.before).toBeDefined();

    holdNextLoad = true;
    invalidateGraphCache();
    const early = getCachedSerializedProjectGraphPromise();
    try {
      await olderLoad;
      fs.createFileSync(
        'libs/foo/project.json',
        JSON.stringify({ name: 'after' })
      );
      scheduleProjectGraphRecomputation([], ['libs/foo/project.json'], []);
      const after = await getCachedSerializedProjectGraphPromise();
      expect(after.projectGraph.nodes.after).toBeDefined();
      loadError = new Error('The newer graph should still be cached');
    } finally {
      releaseOlderLoad();
    }

    for (const result of [
      await early,
      await getCachedSerializedProjectGraphPromise(),
    ]) {
      expect(result.error).toBeNull();
      expect(result.projectGraph.nodes.after).toBeDefined();
      expect(result.projectGraph.nodes.before).toBeUndefined();
    }
  });
});
