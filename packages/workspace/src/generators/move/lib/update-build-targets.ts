import {
  getProjects,
  Tree,
  updateProjectConfiguration,
} from '@nx/devkit/generators';
import { TargetConfiguration } from '@nx/devkit/workspace';
import { NormalizedSchema } from '../schema';

/**
 * Update other references to the source project's targets
 */
export function updateBuildTargets(tree: Tree, schema: NormalizedSchema) {
  getProjects(tree).forEach((projectConfig, project) => {
    let changed = false;
    Object.entries(projectConfig.targets || {}).forEach(([, targetConfig]) => {
      changed =
        updateJsonValue(targetConfig, (value) => {
          const [project, target, configuration] = value.split(':');
          if (project === schema.projectName && target) {
            return configuration
              ? `${schema.newProjectName}:${target}:${configuration}`
              : `${schema.newProjectName}:${target}`;
          }
        }) || changed;
    });
    if (changed) {
      updateProjectConfiguration(tree, project, projectConfig);
    }
  });
}

function updateJsonValue(
  config: TargetConfiguration,
  callback: (x: string) => void | string
): boolean {
  function recur(obj: object, key: string | number, value: unknown): boolean {
    let changed = false;
    if (typeof value === 'string') {
      const result = callback(value);
      if (result && value !== result) {
        Reflect.set(obj, key, result);
        changed = true;
      }
    } else if (Array.isArray(value)) {
      value.forEach((x, idx) => {
        changed = recur(value, idx, x) || changed;
      });
    } else if (value && typeof value === 'object') {
      Object.entries(value).forEach(([k, v]) => {
        changed = recur(value, k, v) || changed;
      });
    }
    return changed;
  }

  let changed = false;
  Object.entries(config).forEach(([k, v]) => {
    changed = recur(config, k, v) || changed;
  });

  return changed;
}
