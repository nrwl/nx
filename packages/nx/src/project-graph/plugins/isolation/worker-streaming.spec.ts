import type { Socket } from 'net';
import { sendMessageOverSocket } from './messaging';
import {
  emitPluginWorkerLog,
  setPluginWorkerHostSocket,
} from './worker-streaming';

vi.mock('./messaging', () => ({
  sendMessageOverSocket: vi.fn(),
}));

describe('emitPluginWorkerLog', () => {
  const socket = { once: vi.fn() } as unknown as Socket;

  beforeEach(() => {
    vi.clearAllMocks();
    setPluginWorkerHostSocket(socket);
  });

  it('sends the log line to the host', () => {
    emitPluginWorkerLog('warn', 'a warning');

    expect(sendMessageOverSocket).toHaveBeenCalledWith(socket, {
      type: 'emitLog',
      level: 'warn',
      message: 'a warning',
    });
  });

  it('sends the id of the run with a line that a task execution hook wrote', () => {
    emitPluginWorkerLog('log', 'hook output', 'run-id');

    expect(sendMessageOverSocket).toHaveBeenCalledWith(socket, {
      type: 'emitLog',
      level: 'log',
      message: 'hook output',
      tasksExecutionId: 'run-id',
    });
  });
});
