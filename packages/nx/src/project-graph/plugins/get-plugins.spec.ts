import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { Mock } from 'vitest';
import { createSerializableError } from '../../utils/serializable-error';
import { reasonToError } from './get-plugins';

// Off by default so loadingMethod() routes to loadNxPlugin, which we mock.
const isolation = vi.hoisted(() => ({ enabled: false }));
vi.mock('./isolation/enabled', () => ({
  isIsolationEnabled: () => isolation.enabled,
}));
vi.mock('./isolation', () => ({
  loadIsolatedNxPlugin: vi.fn(),
  disposeIsolatedPlugins: vi.fn(),
  wantPlugins: vi.fn(),
}));
const angularJson = vi.hoisted(() => ({ exists: false }));
vi.mock('../../adapter/angular-json', () => ({
  shouldMergeAngularProjects: () => angularJson.exists,
}));
vi.mock('./in-process-loader', () => ({
  loadNxPlugin: vi.fn(),
}));
// Resolution of local plugins relies on a cached workspace snapshot;
// loadSpecifiedNxPlugins must drop it on every reload. Mocked so the test can
// assert that wiring without touching the real filesystem-backed resolver.
vi.mock('./resolve-plugin', () => ({
  resetResolvePluginCache: vi.fn(),
}));

describe('reasonToError', () => {
  it('should return the same Error instance when given a real Error', () => {
    const error = new Error('real error');
    const result = reasonToError(error);
    expect(result).toBe(error);
  });

  it('should extract message from a serialized error object', () => {
    const original = new Error('Cannot find module @repro/my-plugin/plugin');
    const serialized = createSerializableError(original);

    // Serialized errors are plain objects, not Error instances
    expect(serialized).not.toBeInstanceOf(Error);

    const result = reasonToError(serialized);
    expect(result).toBeInstanceOf(Error);
    expect(result.message).toBe('Cannot find module @repro/my-plugin/plugin');
    expect(result.stack).toBe(original.stack);
  });

  it('should handle a plain object with only a message property', () => {
    const result = reasonToError({ message: 'something went wrong' });
    expect(result).toBeInstanceOf(Error);
    expect(result.message).toBe('something went wrong');
  });

  it('should fall back to String() for non-object reasons', () => {
    expect(reasonToError('string reason').message).toBe('string reason');
    expect(reasonToError(42).message).toBe('42');
    expect(reasonToError(null).message).toBe('null');
    expect(reasonToError(undefined).message).toBe('undefined');
  });
});

describe('getPluginsSeparated', () => {
  let getPluginsSeparated: typeof import('./get-plugins').getPluginsSeparated;
  let getPluginsIfLoadedOrLoading: typeof import('./get-plugins').getPluginsIfLoadedOrLoading;
  let loadNxPlugin: Mock;
  let wantPlugins: Mock;
  // Resolver for each deferred specified-plugin load, keyed by plugin name.
  let pendingPluginLoads: Map<string, (plugin: unknown) => void>;

  beforeEach(async () => {
    // Fresh module state per test — getPluginsSeparated caches at module
    // level, so a stale cache would mask the behavior under test.
    vi.resetModules();
    pendingPluginLoads = new Map();
    angularJson.exists = false;

    ({ wantPlugins } = (await import('./isolation')) as any);
    wantPlugins.mockClear();

    ({ loadNxPlugin } = await import('./in-process-loader'));
    // Unlike jest, resetModules does not re-run vi.mock factories, so the
    // mock fns persist across tests — clear their recorded calls.
    loadNxPlugin.mockClear();
    (
      (await import('./resolve-plugin')).resetResolvePluginCache as Mock
    ).mockClear();
    loadNxPlugin.mockImplementation((plugin: unknown) => {
      const name = typeof plugin === 'string' ? plugin : (plugin as any).plugin;
      // Default plugins load from absolute paths — resolve them immediately.
      // Only the `test-*` specified plugins are deferred, so a test controls
      // which load finishes first.
      if (!name.startsWith('test-')) {
        return Promise.resolve({ name });
      }
      return new Promise((resolve) => {
        pendingPluginLoads.set(name, resolve);
      });
    });

    ({ getPluginsSeparated, getPluginsIfLoadedOrLoading } =
      await import('./get-plugins'));
  });

  function finishLoading(pluginName: string) {
    const resolve = pendingPluginLoads.get(pluginName);
    if (!resolve) {
      throw new Error(`No pending load for plugin "${pluginName}"`);
    }
    resolve({ name: pluginName });
  }

  function failLoading(pluginName: string) {
    const resolve = pendingPluginLoads.get(pluginName);
    if (!resolve) {
      throw new Error(`No pending load for plugin "${pluginName}"`);
    }
    resolve(Promise.reject(new Error(`${pluginName} blew up`)) as never);
  }

  function wantedBy(loader: string): string[][] {
    return wantPlugins.mock.calls
      .filter(([which]) => which === loader)
      .map(([, loads]) => loads.map(({ plugin }) => plugin));
  }

  it.each([false, true])(
    'isolates only the js plugin among the default plugins, with angular.json: %s',
    async (hasAngularJson) => {
      const { loadIsolatedNxPlugin } = await import('./isolation');
      const loadIsolated = loadIsolatedNxPlugin as Mock;
      loadIsolated.mockClear();
      loadIsolated.mockImplementation(async (plugin) => ({ name: plugin }));
      angularJson.exists = hasAngularJson;
      isolation.enabled = true;
      try {
        await getPluginsSeparated({ plugins: ['test-a'] });
      } finally {
        isolation.enabled = false;
      }

      const names = (load: Mock) =>
        load.mock.calls.map(([plugin]) =>
          plugin.replaceAll('\\', '/').replace(/^.*\/src\//, '')
        );
      expect(names(loadIsolated)).toEqual(['plugins/js', 'test-a']);
      expect(names(loadNxPlugin)).toEqual([
        ...(hasAngularJson ? ['adapter/angular-json'] : []),
        'plugins/package-json',
        'plugins/project-json/build-nodes/project-json',
      ]);
      expect(wantedBy('default')).toEqual([[loadIsolated.mock.calls[0][0]]]);
    }
  );

  it('says which plugins it wants before each load of the specified set', async () => {
    const superseded = getPluginsSeparated({ plugins: ['test-a'] });
    await new Promise((resolve) => setImmediate(resolve));
    expect(wantedBy('specified')).toEqual([['test-a']]);

    // nx.json changes while test-a is still loading.
    const current = getPluginsSeparated({ plugins: ['test-b'] });

    expect(wantedBy('specified')).toEqual([['test-a'], ['test-b']]);

    finishLoading('test-a');
    finishLoading('test-b');
    await Promise.all([superseded, current]);
  });

  it("does not retract another load's plugins when a superseded load fails", async () => {
    const superseded = getPluginsSeparated({ plugins: ['test-a'] });
    await new Promise((resolve) => setImmediate(resolve));

    // nx.json changes, so test-b's load is the one that counts now.
    const current = getPluginsSeparated({ plugins: ['test-b'] });
    await new Promise((resolve) => setImmediate(resolve));

    failLoading('test-a');
    await expect(superseded).rejects.toThrow();

    expect(wantedBy('specified')).toEqual([['test-a'], ['test-b']]);

    finishLoading('test-b');
    await current;
  });

  it('does not re-declare for two concurrent callers sharing a load', async () => {
    const first = getPluginsSeparated({ plugins: ['test-a'] });
    const second = getPluginsSeparated({ plugins: ['test-a'] });

    finishLoading('test-a');
    await Promise.all([first, second]);

    expect(wantedBy('specified')).toEqual([['test-a']]);
  });

  it('does not poison the cache when an older recompute finishes after a newer one', async () => {
    // Two recomputes race — as happens when a daemon restart fires an
    // initial recompute and a watcher recompute together — each snapshotting
    // a different nx.json plugin set.
    const olderCall = getPluginsSeparated({ plugins: ['test-a'] });
    const newerCall = getPluginsSeparated({ plugins: ['test-b'] });

    // The newer recompute (test-b) finishes first and commits the cache.
    finishLoading('test-b');
    const newerResult = await newerCall;
    expect(newerResult.specifiedPlugins.map((p) => p.name)).toEqual(['test-b']);

    // The older recompute (test-a) finishes last. It must NOT overwrite the
    // cache the newer recompute committed.
    finishLoading('test-a');
    await olderCall;

    // A later recompute reading the newer nx.json must get the newer plugin
    // set — not the stale set the older recompute loaded.
    const afterRace = await getPluginsSeparated({ plugins: ['test-b'] });
    expect(afterRace.specifiedPlugins.map((p) => p.name)).toEqual(['test-b']);
  });

  it('loads the angular.json adapter once angular.json appears', async () => {
    const isAdapter = (p: { name: string }) => p.name.endsWith('angular-json');

    const before = await getPluginsSeparated({ plugins: [] });
    expect(before.defaultPlugins.some(isAdapter)).toBe(false);

    angularJson.exists = true;
    const after = await getPluginsSeparated({ plugins: [] });
    expect(after.defaultPlugins.some(isAdapter)).toBe(true);
  });

  it('shares a single load between concurrent calls for the same plugin set', async () => {
    const first = getPluginsSeparated({ plugins: ['test-a'] });
    const second = getPluginsSeparated({ plugins: ['test-a'] });

    finishLoading('test-a');
    await Promise.all([first, second]);

    // test-a was loaded once, not once per caller.
    const testALoads = loadNxPlugin.mock.calls.filter(
      ([plugin]) => plugin === 'test-a'
    );
    expect(testALoads).toHaveLength(1);
  });

  it('drops the cached local-plugin resolution snapshot when loading the specified plugins', async () => {
    const { resetResolvePluginCache } = await import('./resolve-plugin');
    expect(resetResolvePluginCache).not.toHaveBeenCalled();

    const load = getPluginsSeparated({ plugins: ['test-a'] });
    finishLoading('test-a');
    await load;

    // Loading the specified plugins must reset the resolver's workspace
    // snapshot. Without this a plugin added to nx.json after an earlier
    // resolution would be resolved against a stale project layout — missing
    // its own project — and collapse to the workspace root.
    expect(resetResolvePluginCache).toHaveBeenCalled();
  });

  describe('default plugin createNodes calls offered during a load', () => {
    let offerDefaultPluginsCreateNodes: typeof import('./get-plugins').offerDefaultPluginsCreateNodes;
    let getPlugins: typeof import('./get-plugins').getPlugins;

    beforeEach(async () => {
      ({ offerDefaultPluginsCreateNodes, getPlugins } =
        await import('./get-plugins'));
    });

    function createHandoff() {
      return { release: vi.fn() } as any;
    }

    it('hands them to the callers of that load', async () => {
      const handoff = createHandoff();
      const first = getPluginsSeparated({ plugins: ['test-a'] });
      const second = getPluginsSeparated({ plugins: ['test-a'] });
      offerDefaultPluginsCreateNodes(handoff);
      finishLoading('test-a');

      expect((await first).defaultPluginsCreateNodes).toBe(handoff);
      expect((await second).defaultPluginsCreateNodes).toBe(handoff);
      expect(handoff.release).not.toHaveBeenCalled();
    });

    it('releases them on the next call, which is served from the cache', async () => {
      const handoff = createHandoff();
      const load = getPluginsSeparated({ plugins: ['test-a'] });
      offerDefaultPluginsCreateNodes(handoff);
      finishLoading('test-a');
      await load;

      const cached = await getPluginsSeparated({ plugins: ['test-a'] });

      expect(cached.defaultPluginsCreateNodes).toBeUndefined();
      expect(handoff.release).toHaveBeenCalled();
    });

    it('releases what was offered before the load started', async () => {
      const handoff = createHandoff();
      offerDefaultPluginsCreateNodes(handoff);

      const load = getPluginsSeparated({ plugins: ['test-a'] });
      finishLoading('test-a');

      expect((await load).defaultPluginsCreateNodes).toBeUndefined();
      expect(handoff.release).toHaveBeenCalled();
    });

    it('releases them for a caller that only wants the plugin list', async () => {
      const handoff = createHandoff();
      const load = getPlugins({ plugins: ['test-a'] });
      offerDefaultPluginsCreateNodes(handoff);
      finishLoading('test-a');
      await load;

      expect(handoff.release).toHaveBeenCalled();
    });
  });

  describe('getPluginsIfLoadedOrLoading', () => {
    it('returns undefined before any load and does not trigger one', () => {
      expect(getPluginsIfLoadedOrLoading()).toBeUndefined();
      expect(loadNxPlugin).not.toHaveBeenCalled();
    });

    it('returns an in-flight load without starting a second one', async () => {
      const load = getPluginsSeparated({ plugins: ['test-a'] });
      const peek = getPluginsIfLoadedOrLoading();
      expect(peek).toBeDefined();
      const loadsWhilePending = loadNxPlugin.mock.calls.length;

      finishLoading('test-a');
      await load;

      const plugins = await peek;
      expect(plugins.map((p) => p.name)).toContain('test-a');
      expect(loadNxPlugin.mock.calls.length).toBe(loadsWhilePending);
    });

    it('returns the committed set once a load resolves', async () => {
      const load = getPluginsSeparated({ plugins: ['test-a'] });
      finishLoading('test-a');
      await load;

      const plugins = await getPluginsIfLoadedOrLoading();
      expect(plugins.map((p) => p.name)).toContain('test-a');
    });
  });
});

describe.skipIf(process.platform === 'win32')(
  'loading a plugin into the daemon',
  () => {
    const originalEnv = process.env;
    let root: string;
    let folder: string;
    let loadingMethod: typeof import('./get-plugins').loadingMethod;
    let daemonHostsPluginsInProcess: typeof import('./get-plugins').daemonHostsPluginsInProcess;

    beforeEach(async () => {
      vi.resetModules();
      root = mkdtempSync(join(tmpdir(), 'nx-berry-'));
      folder = join(root, 'xfs-1a2b3c4d');
      mkdirSync(folder, { mode: 0o755 });
      process.env = { PATH: '/usr/bin' };
      const { setLiveClientBerryEnv } =
        await import('../../daemon/client/daemon-environment');
      setLiveClientBerryEnv({
        BERRY_BIN_FOLDER: folder,
        PATH: [folder, '/usr/bin'].join(delimiter),
      });
      ({ loadingMethod, daemonHostsPluginsInProcess } =
        await import('./get-plugins'));
    });

    afterEach(() => {
      process.env = originalEnv;
      delete global.NX_DAEMON;
      rmSync(root, { recursive: true, force: true });
    });

    it("puts the live client's bin folders on the daemon PATH", async () => {
      global.NX_DAEMON = true;

      await loadingMethod('p', '/root');

      expect(daemonHostsPluginsInProcess()).toBe(true);
      expect(process.env.PATH).toEqual([folder, '/usr/bin'].join(delimiter));
    });

    it('keeps the daemon PATH clean when only the default config plugins load in it', async () => {
      global.NX_DAEMON = true;
      const { loadIsolatedNxPlugin } = await import('./isolation');
      const { loadNxPlugin } = await import('./in-process-loader');
      for (const load of [loadIsolatedNxPlugin, loadNxPlugin] as Mock[]) {
        load.mockImplementation(async (plugin) => ({ name: plugin }));
      }
      const { getOnlyDefaultPlugins } = await import('./get-plugins');
      isolation.enabled = true;
      try {
        await getOnlyDefaultPlugins('/root');
      } finally {
        isolation.enabled = false;
      }

      expect(loadNxPlugin).toHaveBeenCalled();
      expect(daemonHostsPluginsInProcess()).toBe(false);
      expect(process.env.PATH).toEqual('/usr/bin');
    });

    it('leaves a client process PATH alone', async () => {
      await loadingMethod('p', '/root');

      expect(daemonHostsPluginsInProcess()).toBe(false);
      expect(process.env.PATH).toEqual('/usr/bin');
    });
  }
);
