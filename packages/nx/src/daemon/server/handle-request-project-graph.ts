import { Socket } from 'net';
import { performance } from 'perf_hooks';
import { serializeResult } from '../socket-utils';
import { serverLogger } from '../logger';
import { clientFormat } from './client-socket-context';
import { getCachedSerializedProjectGraphPromise } from './project-graph-incremental-recomputation';
import type { HandlerResult, Serialized } from './handler-result';
import type { DaemonResponseOf } from '../message-types/messages';

export async function handleRequestProjectGraph(
  socket: Socket
): Promise<HandlerResult<DaemonResponseOf<'REQUEST_PROJECT_GRAPH'>>> {
  try {
    performance.mark('server-connection');
    serverLogger.requestLog('Client Request for Project Graph Received');

    const result = await getCachedSerializedProjectGraphPromise(socket);
    if (result.error) {
      return {
        description: `Error when preparing serialized project graph.`,
        error: result.error,
      };
    }

    // Decoding the cached JSON for a MessagePack client would cost more than
    // encoding the graph it was built from.
    if (clientFormat(socket) === 'msgpack') {
      return {
        response: {
          projectGraph: result.projectGraph,
          sourceMaps: result.sourceMaps,
        },
        description: 'project-graph',
      };
    }

    const serializedResult = serializeResult(
      result.error,
      result.serializedProjectGraph,
      result.serializedSourceMaps
    );
    if (!serializedResult) {
      return {
        description: `Error when serializing project graph result.`,
        error: new Error(
          'Critical error when serializing server result, check server logs'
        ),
      };
    }

    performance.mark('serialized-project-graph-ready');
    performance.measure(
      'total for creating and serializing project graph',
      'server-connection',
      'serialized-project-graph-ready'
    );

    // serializeResult writes this response's JSON by hand.
    return {
      response: serializedResult as Serialized<
        DaemonResponseOf<'REQUEST_PROJECT_GRAPH'>
      >,
      description: 'project-graph',
    };
  } catch (e) {
    return {
      description: `Unexpected error when creating Project Graph.`,
      error: e,
    };
  }
}
