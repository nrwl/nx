import type { NxPluginCapabilities } from './nx-plugin-capabilities';
import {
  postTasksExecutionReadsTasks,
  runPostTasksExecution,
  runPreTasksExecution,
  shouldRunPostTasksExecution,
} from './tasks-execution-hooks';

const mocks = vi.hoisted(() => ({
  getPlugins: vi.fn(),
  capabilitiesOfNxPluginsReadFromCache: vi.fn(),
  isOnDaemon: vi.fn(),
  isDaemonEnabled: vi.fn(),
  daemonRunPreTasksExecution: vi.fn(),
  daemonRunPostTasksExecution: vi.fn(),
  daemonShouldRunPostTasksExecution: vi.fn(),
}));

vi.mock('./get-plugins', () => ({
  getPlugins: mocks.getPlugins,
}));

vi.mock('./nx-plugin-capabilities', () => ({
  capabilitiesOfNxPluginsReadFromCache:
    mocks.capabilitiesOfNxPluginsReadFromCache,
}));

vi.mock('../../daemon/is-on-daemon', () => ({
  isOnDaemon: mocks.isOnDaemon,
}));

vi.mock('../../daemon/client', () => ({
  isDaemonEnabled: mocks.isDaemonEnabled,
  daemonClient: {
    runPreTasksExecution: mocks.daemonRunPreTasksExecution,
    runPostTasksExecution: mocks.daemonRunPostTasksExecution,
    shouldRunPostTasksExecution: mocks.daemonShouldRunPostTasksExecution,
  },
}));

vi.mock('../../config/nx-json', () => ({
  readNxJson: () => ({ plugins: ['@acme/plugin'] }),
}));

const INERT: NxPluginCapabilities = {
  createNodesPattern: '**/*.config.ts',
  hasCreateDependencies: true,
  hasCreateMetadata: false,
  hasPreTasksExecution: false,
  hasPostTasksExecution: false,
};

function preTasksContext() {
  return {
    id: 'run-1',
    workspaceRoot: '/root',
    nxJsonConfiguration: {},
    argv: [],
  } as any;
}

function postTasksContext() {
  return {
    id: 'run-1',
    taskResults: { 'proj:build': { status: 'success' } },
    workspaceRoot: '/root',
    nxJsonConfiguration: {},
  } as any;
}

describe('task execution hooks', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isOnDaemon.mockReturnValue(false);
    mocks.isDaemonEnabled.mockReturnValue(false);
    mocks.capabilitiesOfNxPluginsReadFromCache.mockReturnValue(null);
    mocks.getPlugins.mockResolvedValue([]);
    mocks.daemonRunPreTasksExecution.mockResolvedValue([]);
  });

  describe('runPreTasksExecution', () => {
    it('leaves it to the daemon when there is one, and loads nothing', async () => {
      mocks.isDaemonEnabled.mockReturnValue(true);

      await runPreTasksExecution(preTasksContext());

      expect(mocks.daemonRunPreTasksExecution).toHaveBeenCalled();
      expect(mocks.getPlugins).not.toHaveBeenCalled();
    });

    it('loads nothing when the build of the graph it read recorded no such hook', async () => {
      mocks.capabilitiesOfNxPluginsReadFromCache.mockReturnValue([INERT]);

      await expect(runPreTasksExecution(preTasksContext())).resolves.toEqual(
        []
      );

      expect(mocks.getPlugins).not.toHaveBeenCalled();
    });

    it('loads and runs them when that build recorded the hook', async () => {
      const preTasksExecution = vi.fn(async () => ({ FROM_HOOK: '1' }));
      mocks.capabilitiesOfNxPluginsReadFromCache.mockReturnValue([
        { ...INERT, hasPreTasksExecution: true },
      ]);
      mocks.getPlugins.mockResolvedValue([
        { name: '@acme/plugin', preTasksExecution },
      ]);

      await runPreTasksExecution(preTasksContext());

      expect(preTasksExecution).toHaveBeenCalled();
    });

    it('loads and runs them when nothing was recorded for its graph', async () => {
      const preTasksExecution = vi.fn(async () => ({}));
      mocks.getPlugins.mockResolvedValue([
        { name: '@acme/plugin', preTasksExecution },
      ]);

      await runPreTasksExecution(preTasksContext());

      expect(preTasksExecution).toHaveBeenCalled();
    });
  });

  describe('runPostTasksExecution', () => {
    it('sends the context to the daemon when its handler would run a hook, whatever an older graph recorded', async () => {
      mocks.isDaemonEnabled.mockReturnValue(true);
      mocks.capabilitiesOfNxPluginsReadFromCache.mockReturnValue([INERT]);
      mocks.daemonShouldRunPostTasksExecution.mockResolvedValue(true);
      const context = postTasksContext();

      await runPostTasksExecution(context);

      expect(mocks.daemonRunPostTasksExecution).toHaveBeenCalledWith(context);
      expect(mocks.getPlugins).not.toHaveBeenCalled();
    });

    it('sends nothing to the daemon when its handler would run no hook', async () => {
      mocks.isDaemonEnabled.mockReturnValue(true);
      mocks.daemonShouldRunPostTasksExecution.mockResolvedValue(false);

      await runPostTasksExecution(postTasksContext());

      expect(mocks.daemonRunPostTasksExecution).not.toHaveBeenCalled();
      expect(mocks.getPlugins).not.toHaveBeenCalled();
    });

    it("fails with the daemon's error and sends nothing when the daemon cannot answer", async () => {
      mocks.isDaemonEnabled.mockReturnValue(true);
      const error = new Error("Failed to load 1 Nx plugin(s): '@acme/plugin'");
      mocks.daemonShouldRunPostTasksExecution.mockRejectedValue(error);

      await expect(runPostTasksExecution(postTasksContext())).rejects.toBe(
        error
      );

      expect(mocks.daemonRunPostTasksExecution).not.toHaveBeenCalled();
    });

    it('loads nothing when the build of the graph it read recorded no such hook', async () => {
      mocks.capabilitiesOfNxPluginsReadFromCache.mockReturnValue([INERT]);

      await runPostTasksExecution(postTasksContext());

      expect(mocks.getPlugins).not.toHaveBeenCalled();
    });

    it('loads and runs them when that build recorded the hook', async () => {
      const postTasksExecution = vi.fn(async () => {});
      mocks.capabilitiesOfNxPluginsReadFromCache.mockReturnValue([
        { ...INERT, hasPostTasksExecution: true },
      ]);
      mocks.getPlugins.mockResolvedValue([
        { name: '@acme/plugin', postTasksExecution },
      ]);

      await runPostTasksExecution(postTasksContext());

      expect(postTasksExecution).toHaveBeenCalled();
    });
  });

  describe('postTasksExecutionReadsTasks', () => {
    it('asks the daemon once for a run, whose runPostTasksExecution reuses the answer', async () => {
      mocks.isDaemonEnabled.mockReturnValue(true);
      mocks.daemonShouldRunPostTasksExecution.mockResolvedValue(true);
      const context = postTasksContext();

      expect(await postTasksExecutionReadsTasks()).toBe(true);
      await runPostTasksExecution(context);

      expect(mocks.daemonShouldRunPostTasksExecution).toHaveBeenCalledTimes(1);
      expect(mocks.daemonRunPostTasksExecution).toHaveBeenCalledWith(context);

      // The next run asks again
      mocks.daemonShouldRunPostTasksExecution.mockResolvedValue(false);
      await runPostTasksExecution(postTasksContext());

      expect(mocks.daemonShouldRunPostTasksExecution).toHaveBeenCalledTimes(2);
      expect(mocks.daemonRunPostTasksExecution).toHaveBeenCalledTimes(1);
    });

    it('asks the daemon again in a run that follows one which never ran its hook', async () => {
      mocks.isDaemonEnabled.mockReturnValue(true);
      mocks.daemonShouldRunPostTasksExecution.mockResolvedValue(true);
      expect(await postTasksExecutionReadsTasks()).toBe(true);

      await runPreTasksExecution({} as any);
      mocks.daemonShouldRunPostTasksExecution.mockResolvedValue(false);
      await runPostTasksExecution(postTasksContext());

      expect(mocks.daemonShouldRunPostTasksExecution).toHaveBeenCalledTimes(2);
      expect(mocks.daemonRunPostTasksExecution).not.toHaveBeenCalled();
    });

    it('answers yes when the daemon cannot answer, which still fails runPostTasksExecution', async () => {
      mocks.isDaemonEnabled.mockReturnValue(true);
      const error = new Error("Failed to load 1 Nx plugin(s): '@acme/plugin'");
      mocks.daemonShouldRunPostTasksExecution.mockRejectedValue(error);

      expect(await postTasksExecutionReadsTasks()).toBe(true);
      await expect(runPostTasksExecution(postTasksContext())).rejects.toBe(
        error
      );
    });

    it.each([
      ['yes', [{ name: '@acme/plugin', postTasksExecution: async () => {} }]],
      ['no', [{ name: '@acme/plugin' }]],
    ])(
      'answers %s from the loaded plugins without a daemon',
      async (answer, plugins) => {
        mocks.getPlugins.mockResolvedValue(plugins);

        expect(await postTasksExecutionReadsTasks()).toBe(answer === 'yes');
        expect(mocks.daemonShouldRunPostTasksExecution).not.toHaveBeenCalled();
      }
    );
  });

  describe('shouldRunPostTasksExecution', () => {
    it.each([
      ['no when the rows of its graph show no hook', [INERT], [], false, false],
      [
        'yes when nothing was recorded and a loaded plugin has the hook',
        null,
        [{ name: '@acme/plugin', postTasksExecution: async () => {} }],
        true,
        true,
      ],
      [
        'no when nothing was recorded and no loaded plugin has the hook',
        null,
        [{ name: '@acme/plugin' }],
        true,
        false,
      ],
    ])('answers %s', async (_, recorded, plugins, loads, expected) => {
      mocks.capabilitiesOfNxPluginsReadFromCache.mockReturnValue(recorded);
      mocks.getPlugins.mockResolvedValue(plugins);

      expect(await shouldRunPostTasksExecution()).toBe(expected);
      expect(mocks.getPlugins).toHaveBeenCalledTimes(loads ? 1 : 0);
    });
  });
});
