import { Server } from 'net';
import { handleServerProcessTermination } from './shutdown-utils';
import { openSockets } from './server';
import { EMPTY_RESPONSE, type HandlerResult } from './handler-result';
import type { ForceShutdownResponse } from '../generated/message-types/force-shutdown';

export async function handleForceShutdown(
  server: Server
): Promise<HandlerResult<ForceShutdownResponse>> {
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
