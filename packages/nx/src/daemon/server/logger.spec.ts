import type { Socket } from 'net';
import type { MockInstance } from 'vitest';
import { serverLogger } from '../logger';
import { EMIT_LOG } from '../message-types/streaming-messages';
import { sendMessage } from '../socket-utils';
import {
  registerTasksExecutionClient,
  unregisterTasksExecutionClient,
} from './client-socket-context';

vi.mock('../socket-utils', () => ({
  sendMessage: vi.fn(),
}));

vi.mock('../../utils/versions', async () => ({
  ...(await vi.importActual('../../utils/versions')),
  nxVersion: 'NX_VERSION',
}));

describe('serverLogger', () => {
  let consoleLogSpy: MockInstance;

  beforeEach(() => {
    vi.spyOn(global.Date, 'now').mockImplementation(() =>
      new Date('2021-10-11T17:18:45.980Z').valueOf()
    );
    consoleLogSpy = vi.spyOn(console, 'log');
  });

  afterEach(() => {
    vi.resetAllMocks();
  });

  describe('log()', () => {
    const testCases = [
      {
        inputs: ['foobar'],
        expectedLog:
          '[NX vNX_VERSION Daemon Server] - 2021-10-11T17:18:45.980Z - foobar',
      },
      {
        inputs: ['foo', 'bar'],
        expectedLog:
          '[NX vNX_VERSION Daemon Server] - 2021-10-11T17:18:45.980Z - foo bar',
      },
      {
        inputs: [1, 2],
        expectedLog:
          '[NX vNX_VERSION Daemon Server] - 2021-10-11T17:18:45.980Z - 1 2',
      },
      {
        inputs: [{ some: 'object' }, ['an', 'array']],
        expectedLog:
          '[NX vNX_VERSION Daemon Server] - 2021-10-11T17:18:45.980Z - {"some":"object"} ["an","array"]',
      },
    ];

    testCases.forEach((tc, i) => {
      it('should pretty print the given message(s) to stdout, wrapping them with useful metadata, CASE: ${i + 1}', () => {
        serverLogger.log(...tc.inputs);
        expect(consoleLogSpy).toHaveBeenCalledWith(tc.expectedLog);
      });
    });
  });

  describe('requestLog() watcherLog() and nestedLog()', () => {
    it('should pretty print the various server log styles', () => {
      serverLogger.log('Server started');
      serverLogger.watcherLog('Watching started');
      serverLogger.requestLog('A request has come in');
      serverLogger.watcherLog('Watching stopped');
      serverLogger.log('Server stopped');
      // prettier-ignore
      expect(consoleLogSpy.mock.calls).toEqual([
        ['[NX vNX_VERSION Daemon Server] - 2021-10-11T17:18:45.980Z - Server started'],
        ['[NX vNX_VERSION Daemon Server] - 2021-10-11T17:18:45.980Z - [WATCHER]: Watching started'],
        ['[NX vNX_VERSION Daemon Server] - 2021-10-11T17:18:45.980Z - [REQUEST]: A request has come in'],
        ['[NX vNX_VERSION Daemon Server] - 2021-10-11T17:18:45.980Z - [WATCHER]: Watching stopped'],
        ['[NX vNX_VERSION Daemon Server] - 2021-10-11T17:18:45.980Z - Server stopped'],
      ]);
    });
  });

  describe('logToTasksExecutionClient()', () => {
    const socket = {} as Socket;

    beforeEach(() => {
      global.NX_DAEMON = true;
      consoleLogSpy.mockImplementation(() => {});
    });

    afterEach(() => {
      delete global.NX_DAEMON;
      unregisterTasksExecutionClient('run-id', socket);
    });

    it('should send the line to the client that asked for the hooks of the run', () => {
      const otherSocket = {} as Socket;
      registerTasksExecutionClient('run-id', socket);
      registerTasksExecutionClient('other-run-id', otherSocket);

      serverLogger.logToTasksExecutionClient('run-id', 'hook output', 'error');

      expect(sendMessage).toHaveBeenCalledTimes(1);
      expect(sendMessage).toHaveBeenCalledWith(
        socket,
        { type: EMIT_LOG, message: 'hook output', level: 'error' },
        expect.any(Function)
      );
      unregisterTasksExecutionClient('other-run-id', otherSocket);
    });

    it('should write the line to the daemon log when no client is registered for the run', () => {
      const consoleErrorSpy = vi
        .spyOn(console, 'error')
        .mockImplementation(() => {});

      serverLogger.logToTasksExecutionClient('run-id', 'hook output');
      serverLogger.logToTasksExecutionClient('run-id', 'hook error', 'error');

      expect(consoleLogSpy).toHaveBeenCalledWith('hook output');
      expect(consoleErrorSpy).toHaveBeenCalledWith('hook error');
      expect(sendMessage).not.toHaveBeenCalled();
    });
  });
});
