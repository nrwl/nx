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
import type { RequestResult } from './handler-result';
import type { SelectAffectedTasksResponse } from '../message-types/generated/daemon-messages';

export async function handleSelectAffectedTasks(
  request: AffectedTasksRequest,
  socket: Socket
): Promise<RequestResult<'SELECT_AFFECTED_TASKS'>> {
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
