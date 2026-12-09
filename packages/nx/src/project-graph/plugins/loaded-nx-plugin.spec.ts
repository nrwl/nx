import { afterEach, describe, expect, it, vi } from 'vitest';
import { handleImport } from '../../utils/handle-import';
import { emitPluginWorkerLog } from './isolation/worker-streaming';
import { LoadedNxPlugin } from './loaded-nx-plugin';
import type {
  PostTasksExecutionContext,
  PreTasksExecutionContext,
} from './public-api';

vi.mock('./isolation/worker-streaming', () => ({
  emitPluginWorkerLog: vi.fn(),
}));

vi.mock('./task-results-stub', () => ({
  rehydrateTerminalOutputs: vi.fn(async (context) => ({
    ...context,
    rehydrated: true,
  })),
}));

describe('LoadedNxPlugin', () => {
  it('reports its capabilities', () => {
    const plugin = new LoadedNxPlugin(
      {
        name: 'test-plugin',
        createNodes: ['**/project.json', async () => []],
        createDependencies: async () => [],
        createMetadata: async () => ({}),
        preTasksExecution: async () => {},
        postTasksExecution: async () => {},
      },
      'test-plugin'
    );

    expect(plugin.capabilities()).toEqual({
      createNodesPattern: '**/project.json',
      hasCreateDependencies: true,
      hasCreateMetadata: true,
      hasPreTasksExecution: true,
      hasPostTasksExecution: true,
    });
  });

  describe('task execution hooks', () => {
    const options = { reportAnalytics: true };
    const preContext = { id: 'run' } as PreTasksExecutionContext;
    const postContext = { id: 'run' } as PostTasksExecutionContext;
    const preTasksExecution = vi.fn(async () => {
      process.stdout.write('before tasks\n');
    });
    const postTasksExecution = vi.fn(async () => {
      process.stderr.write('after tasks\n');
    });
    const plugin = new LoadedNxPlugin(
      { name: 'test-plugin', preTasksExecution, postTasksExecution },
      { plugin: 'test-plugin', options }
    );

    function setDaemonPluginWorker() {
      global.NX_PLUGIN_WORKER = true;
      vi.stubEnv('NX_DAEMON_PROCESS', 'true');
    }

    afterEach(() => {
      delete global.NX_PLUGIN_WORKER;
      delete global.NX_DAEMON;
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      vi.clearAllMocks();
    });

    it.each([
      ['the CLI', () => {}],
      ['a plugin worker of the CLI', () => (global.NX_PLUGIN_WORKER = true)],
    ])('write their own output when they run in %s', async (_, setProcess) => {
      setProcess();
      const stdoutWrite = vi
        .spyOn(process.stdout, 'write')
        .mockReturnValue(true);
      const stderrWrite = vi
        .spyOn(process.stderr, 'write')
        .mockReturnValue(true);

      await plugin.preTasksExecution(preContext);
      await plugin.postTasksExecution(postContext);

      expect(preTasksExecution).toHaveBeenCalledWith(options, preContext);
      expect(postTasksExecution).toHaveBeenCalledWith(options, {
        ...postContext,
        rehydrated: true,
      });
      expect(stdoutWrite).toHaveBeenCalledWith('before tasks\n');
      expect(stderrWrite).toHaveBeenCalledWith('after tasks\n');
      expect(emitPluginWorkerLog).not.toHaveBeenCalled();
    });

    it.each([
      ['the CLI', () => {}],
      ['a plugin worker of the CLI', () => (global.NX_PLUGIN_WORKER = true)],
      ['a plugin worker of the daemon', setDaemonPluginWorker],
      ['the daemon', () => (global.NX_DAEMON = true)],
    ])('reject when they fail in %s', async (_, setProcess) => {
      setProcess();
      preTasksExecution.mockRejectedValueOnce(new Error('pre hook failed'));
      postTasksExecution.mockRejectedValueOnce(new Error('post hook failed'));

      await expect(plugin.preTasksExecution(preContext)).rejects.toThrow(
        'pre hook failed'
      );
      await expect(plugin.postTasksExecution(postContext)).rejects.toThrow(
        'post hook failed'
      );
    });

    it('send their output to the host when they run in a plugin worker of the daemon', async () => {
      const stdoutWrite = vi.spyOn(process.stdout, 'write');
      const stderrWrite = vi.spyOn(process.stderr, 'write');
      setDaemonPluginWorker();

      await plugin.preTasksExecution(preContext);
      await plugin.postTasksExecution(postContext);

      expect(vi.mocked(emitPluginWorkerLog).mock.calls).toEqual([
        ['log', 'before tasks', 'run'],
        ['error', 'after tasks', 'run'],
      ]);
      expect(stdoutWrite).not.toHaveBeenCalled();
      expect(stderrWrite).not.toHaveBeenCalled();
    });

    it('send their output to the client when they run in the daemon', async () => {
      // The daemon logger is loaded on use with a real require, so vi.mock
      // does not reach it.
      const { serverLogger } = await handleImport<
        typeof import('../../daemon/logger')
      >('../../daemon/logger.js', __dirname);
      const logToTasksExecutionClient = vi
        .spyOn(serverLogger, 'logToTasksExecutionClient')
        .mockImplementation(() => {});
      const stdoutWrite = vi.spyOn(process.stdout, 'write');
      const stderrWrite = vi.spyOn(process.stderr, 'write');
      global.NX_DAEMON = true;

      await plugin.preTasksExecution(preContext);
      await plugin.postTasksExecution(postContext);

      expect(logToTasksExecutionClient.mock.calls).toEqual([
        ['run', 'before tasks', 'log'],
        ['run', 'after tasks', 'error'],
      ]);
      expect(stdoutWrite).not.toHaveBeenCalled();
      expect(stderrWrite).not.toHaveBeenCalled();
    });
  });
});
