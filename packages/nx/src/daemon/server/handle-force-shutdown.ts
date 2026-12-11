import { Server } from 'net';
import { handleServerProcessTermination } from './shutdown-utils';
import { openSockets } from './server';
import { EMPTY_RESPONSE, type RequestResult } from './handler-result';

export async function handleForceShutdown(
  server: Server
): Promise<RequestResult<'FORCE_SHUTDOWN'>> {
  setTimeout(async () => {
    await handleServerProcessTermination({
      server,
      reason: 'Request to shutdown',
      sockets: openSockets,
    });
  });
  return {
    description: 'Shutdown initiated',
    response: EMPTY_RESPONSE,
  };
}
