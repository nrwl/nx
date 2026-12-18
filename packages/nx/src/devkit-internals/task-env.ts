// nx internals for @nx/devkit. See ../devkit-internals.ts for the version rules.
export {
  getEnvFilesForTask,
  getGraphTimeDotEnvForTask,
} from '../tasks-runner/task-env';

export { getEnvPathsForTask } from '../tasks-runner/task-env-paths';

export {
  hashDaemonClientEnv,
  getDaemonClientEnvGeneration,
  getAppliedDaemonClientEnv,
  applyDaemonEnvFromClient,
} from '../daemon/client/daemon-environment';
