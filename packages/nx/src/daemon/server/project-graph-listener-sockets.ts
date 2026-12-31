import { Socket } from 'net';
import { ProjectGraph } from '../../config/project-graph';
import { ConfigurationSourceMaps } from '../../project-graph/utils/project-configuration/source-maps';
import { handleResult } from './server';
import { clientFormat } from './client-socket-context';

export let registeredProjectGraphListenerSockets: Socket[] = [];

export function removeRegisteredProjectGraphListenerSocket(socket: Socket) {
  registeredProjectGraphListenerSockets =
    registeredProjectGraphListenerSockets.filter((s) => s !== socket);
}

export function hasRegisteredProjectGraphListenerSockets() {
  return registeredProjectGraphListenerSockets.length > 0;
}

export async function notifyProjectGraphListenerSockets(
  projectGraph: ProjectGraph,
  sourceMaps: ConfigurationSourceMaps | null,
  error: Error | null
) {
  if (!hasRegisteredProjectGraphListenerSockets()) {
    return;
  }

  await Promise.all(
    registeredProjectGraphListenerSockets.map((socket) =>
      handleResult(
        socket,
        'PROJECT_GRAPH_UPDATED',
        () =>
          Promise.resolve({
            description: 'Project graph updated',
            response: { projectGraph, sourceMaps, error },
          }),
        clientFormat(socket)
      )
    )
  );
}
