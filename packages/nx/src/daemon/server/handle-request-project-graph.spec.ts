import type { Socket } from 'net';

vi.mock('../logger', () => ({
  serverLogger: { log: vi.fn(), requestLog: vi.fn() },
}));
const cache = vi.hoisted(() => ({
  computed: (name: string) => ({
    error: null,
    projectGraph: { nodes: { [name]: {} }, dependencies: {} },
    sourceMaps: { [name]: {} },
    serializedProjectGraph: `{"nodes":{"${name}":{}},"dependencies":{}}`,
    serializedSourceMaps: `{"${name}":{}}`,
  }),
  current: null as unknown,
}));
vi.mock('./project-graph-incremental-recomputation', () => ({
  getCachedSerializedProjectGraphPromise: vi.fn(async () => cache.current),
}));

import { decodeMessagePack } from '../../utils/message-pack';
import { recordClientFormat } from './client-socket-context';
import { handleRequestProjectGraph } from './handle-request-project-graph';

describe('handleRequestProjectGraph', () => {
  beforeEach(() => {
    cache.current = cache.computed('a');
  });

  it('answers a MessagePack client with the graph encoded once, not per request', async () => {
    const socket = {} as Socket;
    recordClientFormat(socket, 'msgpack');

    const first = (await handleRequestProjectGraph(socket)).response;
    const second = (await handleRequestProjectGraph(socket)).response;

    expect(decodeMessagePack(first as Buffer)).toEqual({
      projectGraph: { nodes: { a: {} }, dependencies: {} },
      sourceMaps: { a: {} },
    });
    expect(second).toBe(first);
  });

  it('encodes a recomputed graph afresh', async () => {
    const socket = {} as Socket;
    recordClientFormat(socket, 'msgpack');

    const before = (await handleRequestProjectGraph(socket)).response;
    cache.current = cache.computed('b');
    const after = (await handleRequestProjectGraph(socket)).response;

    expect(after).not.toBe(before);
    expect(decodeMessagePack(after as Buffer)).toEqual({
      projectGraph: { nodes: { b: {} }, dependencies: {} },
      sourceMaps: { b: {} },
    });
  });

  it('answers a JSON client with the cached JSON', async () => {
    const socket = {} as Socket;
    recordClientFormat(socket, 'json');

    const { response } = await handleRequestProjectGraph(socket);

    expect(JSON.parse(response as string)).toEqual({
      error: null,
      projectGraph: { nodes: { a: {} }, dependencies: {} },
      sourceMaps: { a: {} },
    });
  });
});
