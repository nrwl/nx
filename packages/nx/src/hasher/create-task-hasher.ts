import { NxJsonConfiguration } from '../config/nx-json';
import { ProjectGraph } from '../config/project-graph';
import { daemonClient } from '../daemon/client';
import type { UltracacheConfigurations } from '../native';
import type { TaskPlanningContext } from './task-planning-context';
import { getFileMap } from '../project-graph/build-project-graph';
import {
  DaemonBasedTaskHasher,
  InProcessTaskHasher,
  setGlobalTaskHasher,
  TaskHasher,
} from './task-hasher';

/**
 * `ultracacheConfigurations` is this run's set (see `loadUltracacheConfigurationsForRun`); undefined
 * hashes natively. The daemon gets its version, so it hashes from the same
 * set even after a newer one is imported for the commit.
 */
export function createTaskHasher(
  projectGraph: ProjectGraph,
  nxJson: NxJsonConfiguration,
  runnerOptions?: any,
  ultracacheConfigurations?: UltracacheConfigurations,
  planningContext?: TaskPlanningContext
): TaskHasher {
  if (daemonClient.enabled()) {
    return setGlobalTaskHasher(
      new DaemonBasedTaskHasher(
        daemonClient,
        runnerOptions,
        ultracacheConfigurations
          ? {
              commit: ultracacheConfigurations.commit,
              fetchedAt: ultracacheConfigurations.resolution.fetchedAt,
            }
          : undefined
      ),
      projectGraph,
      nxJson
    );
  } else {
    const { rustReferences } = getFileMap();
    return setGlobalTaskHasher(
      new InProcessTaskHasher(
        projectGraph,
        nxJson,
        rustReferences,
        runnerOptions,
        planningContext,
        ultracacheConfigurations
      ),
      projectGraph,
      nxJson
    );
  }
}
