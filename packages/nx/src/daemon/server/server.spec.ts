import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Socket } from 'net';

vi.mock('../logger', () => ({
  serverLogger: { log: vi.fn(), requestLog: vi.fn() },
}));
vi.mock('./shutdown-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./shutdown-utils')>()),
  resetInactivityTimeout: vi.fn(),
}));
vi.mock('./handle-client-env', () => ({
  handleClientEnv: vi.fn(),
}));
vi.mock('./handle-hash-glob', async () => {
  const { serialized } = await import('./handler-result');
  return {
    handleHashGlob: vi.fn(async () => ({
      response: serialized('hash'),
      description: 'handleHashGlob',
    })),
    handleHashMultiGlob: vi.fn(),
  };
});
vi.mock('./handle-hash-tasks', () => ({
  handleHashTasks: vi.fn(),
  handleHashTasksUpfront: vi.fn(),
}));

import {
  consumeMessagesFromSocket,
  messageFormat,
  parseMessage,
} from '../../utils/consume-messages-from-socket';
import { encodeMessagePack } from '../../utils/message-pack';
import { handleClientEnv } from './handle-client-env';
import { handleHashTasks } from './handle-hash-tasks';
import { handleMessage } from './server';

describe('handleMessage', () => {
  let tempDir: string;

  beforeAll(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'nx-spec-daemon-server-'));
    writeFileSync(
      join(tempDir, 'throws-at-load.js'),
      `throw new Error('load failed');`
    );
    writeFileSync(
      join(tempDir, 'rejects.js'),
      `exports.default = async () => { throw new Error('processing failed'); };`
    );
  });

  afterAll(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    replyFormats = [];
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function send(
    message: object,
    socket = fakeSocket(),
    format: 'json' | 'msgpack' = 'json'
  ) {
    let response: any;
    const receive = consumeMessagesFromSocket((data) => {
      replyFormats.push(messageFormat(data));
      response = parseMessage(data);
    });
    socket.write = ((data: Buffer, cb?: () => void) => {
      receive(data);
      cb?.();
      return true;
    }) as Socket['write'];
    await handleMessage(
      socket,
      format === 'msgpack'
        ? encodeMessagePack(message)
        : Buffer.from(JSON.stringify(message))
    );
    return response;
  }

  let replyFormats: string[];

  function fakeSocket(): Socket {
    return {} as Socket;
  }

  it('answers a MessagePack client in MessagePack when the handler serialized its reply to JSON', async () => {
    const msgpack = await send(
      { type: 'HASH_GLOB', globs: ['*'] },
      fakeSocket(),
      'msgpack'
    );
    const json = await send({ type: 'HASH_GLOB', globs: ['*'] });

    expect(msgpack).toEqual('hash');
    expect(json).toEqual('hash');
    expect(replyFormats).toEqual(['msgpack', 'json']);
  });

  it('answers a MessagePack client with an error in MessagePack', async () => {
    const response = await send(
      {
        type: 'PROCESS_IN_BACKGROUND',
        requirePath: join(tempDir, 'rejects.js'),
        data: {},
      },
      fakeSocket(),
      'msgpack'
    );

    expect(response.error).toEqual(
      expect.objectContaining({ message: 'processing failed' })
    );
    expect(replyFormats).toEqual(['msgpack']);
  });

  it("applies a client's env on behalf of the connection that sent it", async () => {
    const socket = fakeSocket();
    const env = { PATH: '/usr/bin' };

    await send({ type: 'PING', env }, socket);

    expect(handleClientEnv).toHaveBeenCalledWith(env, socket);
  });

  it.each([
    ['the module fails to load', 'throws-at-load.js', expect.any(String)],
    ['the default export rejects', 'rejects.js', 'processing failed'],
  ])(
    'keeps running when PROCESS_IN_BACKGROUND fails because %s',
    async (_, file, expectedMessage) => {
      const response = await send({
        type: 'PROCESS_IN_BACKGROUND',
        requirePath: join(tempDir, file),
        data: {},
      });

      expect(response.error).toEqual(
        expect.objectContaining({ message: expectedMessage })
      );
      expect(process.exit).not.toHaveBeenCalled();
    }
  );

  it('rejects a bad watcher glob by registrationId and keeps running', async () => {
    const response = await send({
      type: 'REGISTER_FILE_WATCHER',
      registrationId: 'abc',
      config: { watchProjects: 'all', includeFiles: ['./'] },
    });

    expect(response).toEqual({
      type: 'FILE_WATCHER_REGISTRATION_FAILED',
      registrationId: 'abc',
      message: expect.stringContaining('Invalid --includeFiles pattern "./"'),
    });
    expect(process.exit).not.toHaveBeenCalled();
  });

  it('answers a bad watcher glob from a client without registrationId with an error', async () => {
    const response = await send({
      type: 'REGISTER_FILE_WATCHER',
      config: { watchProjects: 'all', excludeFiles: ['!x'] },
    });

    expect(response.error).toEqual(
      expect.objectContaining({
        message: expect.stringContaining('negated patterns are not supported'),
      })
    );
    expect(process.exit).not.toHaveBeenCalled();
  });

  it('exits when another request type fails', async () => {
    vi.mocked(handleHashTasks).mockRejectedValue(new Error('hashing failed'));

    const response = await send({ type: 'HASH_TASKS' });

    expect(response.error).toEqual(
      expect.objectContaining({ message: 'hashing failed' })
    );
    expect(process.exit).toHaveBeenCalledWith(1);
  });
});
