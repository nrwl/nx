import { NxJsonConfiguration } from '../config/nx-json';
import { ProjectGraph } from '../config/project-graph';
import { daemonClient } from '../daemon/client';
import {
  IS_WASM,
  nativeExperimentEnabled,
  type UltracacheConfigurations,
} from '../native';
import type { TaskPlanningContext } from './task-planning-context';
import { getFileMap } from '../project-graph/build-project-graph';
import {
  createGlobalTaskHasher,
  DaemonBasedTaskHasher,
  InProcessTaskHasher,
  TaskHasher,
  ultracacheConfigurationsVersionOf,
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
  // Rust picks from the daemon decision, and only the native daemon client makes that in Rust
  if (nativeExperimentEnabled() && !IS_WASM && daemonClient.nativeBinding) {
    daemonClient.enabled();
    return createGlobalTaskHasher(
      daemonClient,
      projectGraph,
      nxJson,
      runnerOptions,
      ultracacheConfigurations,
      planningContext
    );
  }
  if (daemonClient.enabled()) {
    return new DaemonBasedTaskHasher(
      daemonClient,
      runnerOptions,
      ultracacheConfigurationsVersionOf(ultracacheConfigurations)
    );
  } else {
    const { rustReferences } = getFileMap();
    return new InProcessTaskHasher(
      projectGraph,
      nxJson,
      rustReferences,
      runnerOptions,
      planningContext,
      ultracacheConfigurations
    );
  }
}
