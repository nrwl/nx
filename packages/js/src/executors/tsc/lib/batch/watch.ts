import { logger } from '@nx/devkit/utils';
import { join } from 'path';
import type { TaskInfo } from './types';
import { daemonClient } from '@nx/devkit/internals/project-graph';

export async function watchTaskProjectsPackageJsonFileChanges(
  taskInfos: TaskInfo[],
  callback: (changedTaskInfos: TaskInfo[]) => void
): Promise<() => void> {
  const projects: string[] = [];
  const packageJsonTaskInfoMap = new Map<string, TaskInfo>();
  taskInfos.forEach((t) => {
    projects.push(t.context.projectName);
    packageJsonTaskInfoMap.set(join(t.options.projectRoot, 'package.json'), t);
  });

  const unregisterFileWatcher = await daemonClient.registerFileWatcher(
    { watchProjects: projects },
    (err, data) => {
      if (err === 'reconnecting') {
        // Silent - daemon restarts automatically on lockfile changes
        return;
      } else if (err === 'reconnected') {
        // Silent - reconnection succeeded
        return;
      } else if (err === 'closed') {
        logger.error(`Failed to reconnect to daemon after multiple attempts`);
        process.exit(1);
      } else if (err) {
        logger.error(`Watch error: ${err?.message ?? 'Unknown'}`);
      } else if (data) {
        const changedTasks: TaskInfo[] = [];
        data.changedFiles.forEach((file) => {
          const taskInfo = packageJsonTaskInfoMap.get(file.path);
          if (taskInfo) {
            changedTasks.push(taskInfo);
          }
        });

        if (changedTasks.length) {
          callback(changedTasks);
        }
      }
    }
  );

  return () => unregisterFileWatcher();
}

export async function watchTaskProjectsFileChangesForAssets(
  taskInfos: TaskInfo[]
): Promise<() => void> {
  const unregisterFileWatcher = await daemonClient.registerFileWatcher(
    {
      watchProjects: taskInfos.map((t) => t.context.projectName),
      includeDependencies: true,
      includeGlobalWorkspaceFiles: true,
    },
    (err, data) => {
      if (err === 'reconnecting') {
        // Silent - daemon restarts automatically on lockfile changes
        return;
      } else if (err === 'reconnected') {
        // Silent - reconnection succeeded
        return;
      } else if (err === 'closed') {
        logger.error(`Failed to reconnect to daemon after multiple attempts`);
        process.exit(1);
      } else if (err) {
        logger.error(`Watch error: ${err?.message ?? 'Unknown'}`);
      } else if (data) {
        taskInfos.forEach((t) =>
          t.assetsHandler.processWatchEvents(data.changedFiles)
        );
      }
    }
  );

  return () => unregisterFileWatcher();
}
