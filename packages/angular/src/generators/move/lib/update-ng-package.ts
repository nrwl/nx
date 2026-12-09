import { getOutputsForTargetAndConfiguration } from '@nx/devkit/executors';
import { normalizePath } from '@nx/devkit/utils';
import {
  readProjectConfiguration,
  Tree,
  updateJson,
} from '@nx/devkit/generators';
import { workspaceRoot } from '@nx/devkit/workspace';
import { join, relative } from 'path';
import type { MoveImplOptions } from './types';

export function updateNgPackage(tree: Tree, schema: MoveImplOptions): void {
  const project = readProjectConfiguration(tree, schema.newProjectName);

  if (project.projectType === 'application') {
    return;
  }

  const ngPackagePath = `${project.root}/ng-package.json`;
  if (!tree.exists(ngPackagePath)) {
    return;
  }

  const rootOffset = normalizePath(
    relative(join(workspaceRoot, project.root), workspaceRoot)
  );
  const outputs = getOutputsForTargetAndConfiguration(
    {
      project: schema.newProjectName,
      target: 'build',
    },
    {},
    {
      name: schema.newProjectName,
      type: 'lib',
      data: {
        root: project.root,
        targets: project.targets,
      },
    } as any
  );

  const output = outputs[0] ?? `dist/${project.root}`;

  updateJson(tree, ngPackagePath, (json) => {
    json.dest = `${rootOffset}/${output}`;
    return json;
  });
}
