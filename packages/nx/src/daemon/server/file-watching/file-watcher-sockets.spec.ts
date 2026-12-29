import type { Socket } from 'net';

vi.mock('../server', () => ({ handleResult: vi.fn() }));
vi.mock('./changed-projects', () => ({
  getProjectsAndGlobalChanges: () => ({
    projects: { app: [{ path: 'apps/app/main.ts', type: 'update' }] },
    globalFiles: [],
  }),
}));
vi.mock('../project-graph-incremental-recomputation', () => ({
  currentProjectGraph: undefined,
}));

import { parseMessage } from '../../../utils/consume-messages-from-socket';
import { serializeWithFallback } from '../../socket-utils';
import { recordClientFormat } from '../client-socket-context';
import { handleResult } from '../server';
import {
  notifyFileWatcherSockets,
  notifyFileWatcherSocketsOfError,
  registeredFileWatcherSockets,
  registerFileWatcherSocket,
  removeRegisteredFileWatcherSocket,
} from './file-watcher-sockets';

const handleResultMock = handleResult as jest.Mock;

function registerSocket(socket: Socket) {
  registerFileWatcherSocket({
    socket,
    config: {
      watchProjects: 'all',
      includeGlobalWorkspaceFiles: false,
      includeDependencies: false,
    },
  });
}

/** The notify helpers dispatch through a queue rather than awaiting inline. */
async function flushQueue() {
  await new Promise((res) => setImmediate(res));
  await new Promise((res) => setImmediate(res));
}

describe('notifyFileWatcherSocketsOfError', () => {
  beforeEach(() => {
    handleResultMock.mockReset();
    for (const { socket } of [...registeredFileWatcherSockets]) {
      removeRegisteredFileWatcherSocket(socket);
    }
  });

  it('pushes the error to every registered socket', async () => {
    const first = {} as Socket;
    const second = {} as Socket;
    registerSocket(first);
    registerSocket(second);

    notifyFileWatcherSocketsOfError(new Error('inotify_add_watch failed'));
    await flushQueue();

    expect(handleResultMock).toHaveBeenCalledTimes(2);
    expect(handleResultMock.mock.calls.map(([socket]) => socket)).toEqual([
      first,
      second,
    ]);
  });

  it('sends a payload the client can distinguish from a change event', async () => {
    registerSocket({} as Socket);

    notifyFileWatcherSocketsOfError(new Error('inotify_add_watch failed'));
    await flushQueue();

    const [, , buildResult] = handleResultMock.mock.calls[0];
    const { response } = await buildResult();

    expect(response).toEqual({
      watcherError: 'inotify_add_watch failed',
    });
  });

  // The client decides between a change event and a failure by reading
  // `watcherError` off the parsed message, so the payload has to survive
  // parseMessage's JSON-vs-v8 detection with that key intact.
  it.each(['json', 'msgpack'] as const)(
    'pushes in the %s format the client wrote, and the client reads it back',
    async (format) => {
      const socket = {} as Socket;
      recordClientFormat(socket, format);
      registerSocket(socket);

      notifyFileWatcherSocketsOfError(new Error('inotify_add_watch failed'));
      await flushQueue();

      const [, , buildResult, mode] = handleResultMock.mock.calls[0];
      const { response } = await buildResult();
      const parsed = parseMessage<{ watcherError?: string }>(
        serializeWithFallback(response, mode)
      );

      expect(mode).toEqual(format);
      expect(parsed.watcherError).toEqual('inotify_add_watch failed');
    }
  );

  it('does nothing when no client is watching', async () => {
    notifyFileWatcherSocketsOfError(new Error('inotify_add_watch failed'));
    await flushQueue();

    expect(handleResultMock).not.toHaveBeenCalled();
  });
});

describe('notifyFileWatcherSockets', () => {
  beforeEach(() => {
    handleResultMock.mockReset();
    for (const { socket } of [...registeredFileWatcherSockets]) {
      removeRegisteredFileWatcherSocket(socket);
    }
  });

  it.each(['json', 'msgpack'] as const)(
    'pushes a change in the %s format the client wrote',
    async (format) => {
      const socket = {} as Socket;
      recordClientFormat(socket, format);
      registerSocket(socket);

      notifyFileWatcherSockets(null, ['apps/app/main.ts'], []);
      await flushQueue();

      const [, , buildResult, mode] = handleResultMock.mock.calls[0];
      const { response } = await buildResult();
      const parsed = parseMessage<{ changedProjects: string[] }>(
        serializeWithFallback(response, mode)
      );

      expect(mode).toEqual(format);
      expect(parsed.changedProjects).toEqual(['app']);
    }
  );
});
