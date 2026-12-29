import { Server } from 'net';
import { handleServerProcessTermination } from './shutdown-utils';
import { openSockets } from './server';
import { EMPTY_RESPONSE, type HandlerResult } from './handler-result';
import type { DaemonResponseOf } from '../message-types/messages';

export async function handleRequestShutdown(
  server: Server,
  numberOfConnections: number
): Promise<HandlerResult<DaemonResponseOf<'REQUEST_SHUTDOWN'>>> {
  // 1 connection is the client asking to shut down
  if (numberOfConnections > 1) {
    return {
      description: `Unable to shutdown the daemon. ${numberOfConnections} connections are open.`,
      response: EMPTY_RESPONSE,
    };
  } else {
    setTimeout(async () => {
      await handleServerProcessTermination({
        server,
        reason: 'Request to shutdown',
        sockets: openSockets,
      });
    }, 0);
    return {
      description: 'Shutdown initiated',
      response: EMPTY_RESPONSE,
    };
  }
}
