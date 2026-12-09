import type { Socket } from 'net';
import type { Mock } from 'vitest';
import {
  handleRunPreTasksExecution,
  handleRunPostTasksExecution,
} from './handle-tasks-execution-hooks';
import type {
  PreTasksExecutionContext,
  PostTasksExecutionContext,
} from '../../project-graph/plugins/public-api';

// Mock the tasks-execution-hooks module
vi.mock('../../project-graph/plugins/tasks-execution-hooks', () => ({
  runPreTasksExecution: vi.fn(),
  runPostTasksExecution: vi.fn(),
}));

import {
  runPreTasksExecution,
  runPostTasksExecution,
} from '../../project-graph/plugins/tasks-execution-hooks';
import {
  getTasksExecutionClient,
  registerTasksExecutionClient,
  unregisterTasksExecutionClient,
} from './client-socket-context';

describe('Task Execution Hooks', () => {
  const socket = {} as Socket;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('handleRunPreTasksExecution', () => {
    it('should pass argv from context to runPreTasksExecution', async () => {
      const testArgv = ['node', 'nx', 'build', 'my-app'];
      const context: PreTasksExecutionContext = {
        id: 'test-id',
        workspaceRoot: '/test/workspace',
        nxJsonConfiguration: {},
        argv: testArgv,
      };

      (runPreTasksExecution as Mock).mockResolvedValue([]);

      await handleRunPreTasksExecution(context, socket);

      expect(runPreTasksExecution).toHaveBeenCalledWith(context);
      expect(runPreTasksExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          argv: testArgv,
        })
      );
    });

    it('should handle different argv patterns (affected command)', async () => {
      const testArgv = ['node', 'nx', 'affected', '-t', 'build'];
      const context: PreTasksExecutionContext = {
        id: 'test-id-2',
        workspaceRoot: '/test/workspace',
        nxJsonConfiguration: {},
        argv: testArgv,
      };

      (runPreTasksExecution as Mock).mockResolvedValue([]);

      await handleRunPreTasksExecution(context, socket);

      expect(runPreTasksExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          argv: testArgv,
        })
      );
    });

    it('should register the requesting client while the hooks run', async () => {
      let clientDuringHooks: Socket | undefined;
      (runPreTasksExecution as Mock).mockImplementation(async () => {
        clientDuringHooks = getTasksExecutionClient('run-id');
      });

      await handleRunPreTasksExecution(
        { id: 'run-id' } as PreTasksExecutionContext,
        socket
      );

      expect(clientDuringHooks).toBe(socket);
      expect(getTasksExecutionClient('run-id')).toBeUndefined();
    });

    it('should unregister the requesting client when a hook fails', async () => {
      const error = new Error('hook failed');
      (runPreTasksExecution as Mock).mockRejectedValue(error);

      const result = await handleRunPreTasksExecution(
        { id: 'run-id' } as PreTasksExecutionContext,
        socket
      );

      expect(result.error).toBe(error);
      expect(getTasksExecutionClient('run-id')).toBeUndefined();
    });

    it('should keep a client that another request registered for the same id', async () => {
      const otherSocket = {} as Socket;
      (runPreTasksExecution as Mock).mockImplementation(async () => {
        registerTasksExecutionClient('run-id', otherSocket);
      });

      await handleRunPreTasksExecution(
        { id: 'run-id' } as PreTasksExecutionContext,
        socket
      );

      expect(getTasksExecutionClient('run-id')).toBe(otherSocket);
      unregisterTasksExecutionClient('run-id', otherSocket);
    });
  });

  describe('handleRunPostTasksExecution', () => {
    it('should pass argv from context to runPostTasksExecution', async () => {
      const testArgv = ['node', 'nx', 'build', 'my-app'];
      const context: PostTasksExecutionContext = {
        id: 'test-id',
        workspaceRoot: '/test/workspace',
        nxJsonConfiguration: {},
        argv: testArgv,
        taskResults: {},
        startTime: Date.now(),
        endTime: Date.now() + 1000,
      };

      (runPostTasksExecution as Mock).mockResolvedValue(undefined);

      await handleRunPostTasksExecution(context, socket);

      expect(runPostTasksExecution).toHaveBeenCalledWith(context);
      expect(runPostTasksExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          argv: testArgv,
        })
      );
    });

    it('should handle different argv patterns (affected command)', async () => {
      const testArgv = ['node', 'nx', 'affected', '-t', 'test'];
      const context: PostTasksExecutionContext = {
        id: 'test-id-2',
        workspaceRoot: '/test/workspace',
        nxJsonConfiguration: {},
        argv: testArgv,
        taskResults: {},
        startTime: Date.now(),
        endTime: Date.now() + 1000,
      };

      (runPostTasksExecution as Mock).mockResolvedValue(undefined);

      await handleRunPostTasksExecution(context, socket);

      expect(runPostTasksExecution).toHaveBeenCalledWith(
        expect.objectContaining({
          argv: testArgv,
        })
      );
    });

    it('should register the requesting client while the hooks run', async () => {
      let clientDuringHooks: Socket | undefined;
      (runPostTasksExecution as Mock).mockImplementation(async () => {
        clientDuringHooks = getTasksExecutionClient('run-id');
      });

      await handleRunPostTasksExecution(
        { id: 'run-id' } as PostTasksExecutionContext,
        socket
      );

      expect(clientDuringHooks).toBe(socket);
      expect(getTasksExecutionClient('run-id')).toBeUndefined();
    });

    it('should unregister the requesting client when a hook fails', async () => {
      const error = new Error('hook failed');
      (runPostTasksExecution as Mock).mockRejectedValue(error);

      const result = await handleRunPostTasksExecution(
        { id: 'run-id' } as PostTasksExecutionContext,
        socket
      );

      expect(result.error).toBe(error);
      expect(getTasksExecutionClient('run-id')).toBeUndefined();
    });
  });
});
