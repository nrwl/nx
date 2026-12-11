import type { Socket } from 'net';

vi.mock('../logger', () => ({
  serverLogger: { log: vi.fn(), requestLog: vi.fn() },
}));
vi.mock('./project-graph-incremental-recomputation', () => ({
  getCachedSerializedProjectGraphPromise: vi.fn(async () => ({
    error: null,
    projectGraph: { nodes: { a: {} }, dependencies: {} },
    sourceMaps: { a: {} },
    serializedProjectGraph: '{"nodes":{"a":{}},"dependencies":{}}',
    serializedSourceMaps: '{"a":{}}',
  })),
}));

import { recordClientFormat } from './client-socket-context';
import { handleRequestProjectGraph } from './handle-request-project-graph';

describe('handleRequestProjectGraph', () => {
  it('answers a MessagePack client with the graph itself, not its JSON', async () => {
    const socket = {} as Socket;
    recordClientFormat(socket, 'msgpack');

    const { response } = await handleRequestProjectGraph(socket);

    expect(response).toEqual({
      projectGraph: { nodes: { a: {} }, dependencies: {} },
      sourceMaps: { a: {} },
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
