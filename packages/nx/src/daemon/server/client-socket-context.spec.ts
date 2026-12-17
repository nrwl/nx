import type { Socket } from 'net';
import { withEnvironmentVariables } from '../../internal-testing-utils/with-environment';
import { decodeMessagePack } from '../../utils/message-pack';
import {
  clientFormat,
  recordClientFormat,
  writeStreamingMessage,
} from './client-socket-context';

function fakeSocket() {
  const writes: Buffer[] = [];
  const socket = {
    write: (chunk: Buffer, callback?: (err?: Error) => void) => {
      writes.push(Buffer.from(chunk));
      callback?.();
      return true;
    },
  } as unknown as Socket;
  return { socket, payload: () => writes[writes.length - 1] };
}

describe('client formats', () => {
  it('pushes JSON to a client that wrote JSON even when the daemon prefers v8', () => {
    withEnvironmentVariables({ NX_USE_BINARY_SERIALIZER: 'true' }, () => {
      const { socket, payload } = fakeSocket();
      recordClientFormat(socket, 'json');

      writeStreamingMessage(socket, { type: 'EMIT_LOG' }, 'test');

      expect(JSON.parse(payload().toString('utf8'))).toEqual({
        type: 'EMIT_LOG',
      });
    });
  });

  it('pushes v8 to a client that wrote v8', () => {
    const { socket, payload } = fakeSocket();
    recordClientFormat(socket, 'v8');

    writeStreamingMessage(socket, { type: 'EMIT_LOG' }, 'test');

    expect(payload()[0]).toBe(0xff);
  });

  it("falls back to the daemon's format for a client that has not written", () => {
    const { socket } = fakeSocket();

    withEnvironmentVariables({ NX_USE_BINARY_SERIALIZER: 'true' }, () => {
      expect(clientFormat(socket)).toBe('v8');
    });
    withEnvironmentVariables({ NX_USE_BINARY_SERIALIZER: 'false' }, () => {
      expect(clientFormat(socket)).toBe('json');
    });
    withEnvironmentVariables(
      { NX_USE_BINARY_SERIALIZER: 'true', NX_NATIVE_EXPERIMENT: 'true' },
      () => {
        expect(clientFormat(socket)).toBe('msgpack');
      }
    );
  });

  it('pushes MessagePack to a client that wrote MessagePack', () => {
    const { socket, payload } = fakeSocket();
    recordClientFormat(socket, 'msgpack');

    writeStreamingMessage(socket, { type: 'EMIT_LOG' }, 'test');

    expect(decodeMessagePack(payload())).toEqual({ type: 'EMIT_LOG' });
  });
});
