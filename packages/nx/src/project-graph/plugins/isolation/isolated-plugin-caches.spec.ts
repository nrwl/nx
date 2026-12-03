import { IsolatedPlugin } from './isolated-plugin';

const mocks = vi.hoisted(() => ({
  tracing: true,
  loadStore: vi.fn(),
  evaluationStore: vi.fn(),
  forget: vi.fn(),
}));

vi.mock('./read-tracing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./read-tracing')>()),
  isReadTracingEnabled: () => mocks.tracing,
}));

vi.mock('./evaluation-cache', async (importOriginal) => {
  const trace = {
    reads: [],
    listings: [],
    probes: [],
    writes: [],
    spawned: false,
  };
  return {
    ...(await importOriginal<typeof import('./evaluation-cache')>()),
    startStamp: () => 1n,
    readLoadTrace: () => trace,
    readCallTrace: () => trace,
    LoadResultCache: class {
      lookup() {
        return null;
      }
      store = mocks.loadStore;
    },
    CreateNodesCache: class {
      stamp = null;
      canCarryForward() {
        return true;
      }
      async lookup() {
        return null;
      }
      store = mocks.evaluationStore;
      forget = mocks.forget;
    },
  };
});

vi.mock('../../../utils/installation-directory', () => ({
  getNxRequirePaths: vi.fn(() => ['/mock/require/path']),
}));

vi.mock('../resolve-plugin', () => ({
  resolveNxPlugin: vi.fn().mockResolvedValue({
    name: 'test-plugin',
    pluginPath: '/mock/plugin/path',
    shouldRegisterTSTranspiler: false,
  }),
}));

const noEnv = { names: [], all: false };

async function loadPlugin(): Promise<IsolatedPlugin> {
  vi.spyOn(IsolatedPlugin.prototype as any, 'shutdown').mockReturnValue(
    undefined
  );
  vi.spyOn(IsolatedPlugin.prototype as any, 'ensureAlive').mockResolvedValue(
    undefined
  );
  vi.spyOn(
    IsolatedPlugin.prototype as any,
    'spawnAndConnect'
  ).mockImplementation(async function (this: any) {
    this.readTrace = { logPath: '/log', workerScript: '/worker.js' };
    return {
      name: 'test-plugin',
      createNodesPattern: '**/config.js',
      envReads: noEnv,
    };
  });
  return IsolatedPlugin.load('test-plugin', '/root');
}

describe('IsolatedPlugin caches', () => {
  beforeEach(() => {
    mocks.tracing = true;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it('still loads the plugin when its load result cannot be written', async () => {
    mocks.loadStore.mockImplementation(() => {
      throw new Error('ENOSPC: no space left on device');
    });

    const plugin = await loadPlugin();

    expect(mocks.loadStore).toHaveBeenCalled();
    expect(plugin.name).toBe('test-plugin');
  });

  describe('a createNodes call', () => {
    const call = async (
      plugin: IsolatedPlugin,
      response: object = { success: true, result: [], envReads: noEnv }
    ) => {
      vi.spyOn(plugin as any, 'sendRequest').mockResolvedValue(response);
      return plugin.createNodes![1](['a/config.js'], {
        nxJsonConfiguration: {},
        workspaceRoot: '/root',
      } as any);
    };

    it('keeps the evaluation entry it stored', async () => {
      const plugin = await loadPlugin();
      mocks.evaluationStore.mockResolvedValue(true);

      await call(plugin);

      expect(mocks.evaluationStore).toHaveBeenCalled();
      expect(mocks.forget).not.toHaveBeenCalled();
    });

    it('drops the evaluation entry when it is not stored', async () => {
      const plugin = await loadPlugin();
      mocks.evaluationStore.mockResolvedValue(false);

      await call(plugin);

      expect(mocks.forget).toHaveBeenCalled();
    });

    it('drops the evaluation entry when it is untraced', async () => {
      mocks.tracing = false;
      const plugin = await loadPlugin();

      await call(plugin);

      expect(mocks.evaluationStore).not.toHaveBeenCalled();
      expect(mocks.forget).toHaveBeenCalled();
    });

    it('drops the evaluation entry when the plugin throws', async () => {
      const plugin = await loadPlugin();

      await expect(
        call(plugin, { success: false, error: new Error('boom') })
      ).rejects.toThrow('boom');

      expect(mocks.forget).toHaveBeenCalled();
    });
  });
});
