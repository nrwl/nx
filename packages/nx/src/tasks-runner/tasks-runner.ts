import { NxJsonConfiguration } from '../config/nx-json';
import { ProjectGraph } from '../config/project-graph';
import { Task, TaskGraph } from '../config/task-graph';
import { NxArgs } from '../utils/command-line-utils';
import { TaskHasher } from '../hasher/task-hasher';
import type { DaemonClient } from '../daemon/client/daemon-client';

export interface SkippedTask {
  id: string;
  project: string;
  target: string;
}

export type TaskStatus =
  | 'success'
  | 'failure'
  | 'skipped'
  | 'stopped'
  | 'local-cache-kept-existing'
  | 'local-cache'
  | 'remote-cache';

/**
 * `any | Promise<{ [id: string]: TaskStatus }>`
 * will change to Promise<{ [id: string]: TaskStatus }> after Nx 15 is released.
 */
export type TasksRunner<T = unknown> = (
  tasks: Task[],
  options: T,
  context?: {
    target?: string;
    initiatingProject?: string | null;
    initiatingTasks: Task[];
    projectGraph: ProjectGraph;
    nxJson: NxJsonConfiguration;
    nxArgs: NxArgs;
    taskGraph?: TaskGraph;
    hasher?: TaskHasher;
    daemon?: DaemonClient;
    /** Tasks hashed only once the tasks they read outputs from have run. */
    hashingDeferredTaskIds?: ReadonlySet<string>;
    /** Cacheable tasks dropped by task-level `nx affected`. Empty if none, unset for other commands and project-level affected. */
    skippedTasks?: readonly SkippedTask[];
    /** Dropped tasks, cacheable or not, hashed from an Ultracache configuration, which Nx Cloud bills for. Empty if none, unset for commands that do not select. */
    ultracacheSkippedTaskIds?: ReadonlySet<string>;
  }
) => any | Promise<{ [id: string]: TaskStatus }>;
