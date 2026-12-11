import type { Socket } from 'net';
import { readNxJson } from '../../config/configuration';
import {
  AffectedTasksRequest,
  selectAffectedTasks,
} from '../../project-graph/affected/affected-tasks';
import { ProgressTopics } from '../../utils/progress-topics';
import {
  subscribeClientToTopic,
  unsubscribeClientFromTopic,
} from './client-socket-context';
import { getUltracacheConfigurationsForVersion } from './ultracache-configuration-state';
import { planningContextFor } from './planning-context';
import { getCachedSerializedProjectGraphPromise } from './project-graph-incremental-recomputation';
import type { HandlerResult } from './handler-result';
import type { SelectAffectedTasksResponse } from '../generated/message-types/select-affected-tasks';

export async function handleSelectAffectedTasks(
  request: AffectedTasksRequest,
  socket: Socket
): Promise<HandlerResult<SelectAffectedTasksResponse>> {
  const { error, projectGraph, rustReferences } =
    await getCachedSerializedProjectGraphPromise(socket);
  if (error) {
    throw error;
  }

  const nxJson = readNxJson();
  subscribeClientToTopic(socket, ProgressTopics.AffectedTasks);
  try {
    const selection = await selectAffectedTasks(
      projectGraph,
      nxJson,
      planningContextFor(projectGraph, nxJson),
      request,
      {
        ultracacheConfigurations: getUltracacheConfigurationsForVersion(
          request.ultracacheConfigurationsVersion
        ),
        projectFiles: rustReferences?.projectFiles,
      }
    );

    const response: SelectAffectedTasksResponse = {
      projectGraph,
      affectedTaskIds: [...selection.affectedTaskIds],
      taskGraph: selection.taskGraph,
      taskSelection: selection.taskSelection,
      explanation: selection.explanation,
    };
    return { response, description: 'handleSelectAffectedTasks' };
  } finally {
    unsubscribeClientFromTopic(socket, ProgressTopics.AffectedTasks);
  }
}
