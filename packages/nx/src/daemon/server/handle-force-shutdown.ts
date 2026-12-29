import { Server } from 'net';
import { handleServerProcessTermination } from './shutdown-utils';
import { openSockets } from './server';
import { EMPTY_RESPONSE, type HandlerResult } from './handler-result';
import type { DaemonResponseOf } from '../message-types/messages';

export async function handleForceShutdown(
  server: Server
): Promise<HandlerResult<DaemonResponseOf<'FORCE_SHUTDOWN'>>> {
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
