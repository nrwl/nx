import type { TargetConfiguration } from '@nx/devkit/workspace';
import type { Tree } from '@nx/devkit/generators';
import {
  processTargetOutputs,
  type AggregatedLog,
} from '@nx/devkit/internals/generators';

export function postTargetTransformer(
  migrationLogs: AggregatedLog,
  processOptions: (
    tree: Tree,
    options: any,
    projectName: string,
    projectRoot: string,
    target: TargetConfiguration | undefined,
    migrationLogs: AggregatedLog
  ) => void
) {
  return (
    target: TargetConfiguration,
    tree: Tree,
    projectDetails: { projectName: string; root: string },
    inferredTargetConfiguration: TargetConfiguration
  ) => {
    if (target.options) {
      processOptions(
        tree,
        target.options,
        projectDetails.projectName,
        projectDetails.root,
        target,
        migrationLogs
      );
    }

    if (target.configurations) {
      for (const configurationName in target.configurations) {
        const configuration = target.configurations[configurationName];
        processOptions(
          tree,
          configuration,
          projectDetails.projectName,
          projectDetails.root,
          undefined,
          migrationLogs
        );
      }

      const configurations = target.configurations;
      if (Object.keys(configurations).length === 0) {
        if ('defaultConfiguration' in target) {
          delete target.defaultConfiguration;
        }
        delete target.configurations;
      }

      if (
        'defaultConfiguration' in target &&
        (!target.defaultConfiguration ||
          !configurations[target.defaultConfiguration])
      ) {
        delete target.defaultConfiguration;
      }
    }

    if (target.outputs) {
      processTargetOutputs(target, [], inferredTargetConfiguration, {
        projectName: projectDetails.projectName,
        projectRoot: projectDetails.root,
      });
    }

    return target;
  };
}
