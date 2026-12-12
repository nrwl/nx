import type { WebWorkerGeneratorOptions } from '../schema';
import type { Tree } from '@nx/devkit/generators';
import { getProjects, readProjectConfiguration } from '@nx/devkit/generators';
import { joinPathFragments } from '@nx/devkit/utils';

export function normalizeOptions(
  tree: Tree,
  options: WebWorkerGeneratorOptions
): WebWorkerGeneratorOptions & { path: string } {
  if (!getProjects(tree).has(options.project)) {
    throw new Error(`Project '${options.project}' does not exist!`);
  }

  const { projectType, sourceRoot, root } = readProjectConfiguration(
    tree,
    options.project
  );
  if (projectType !== 'application') {
    throw new Error(
      `Web Worker can only be added to an application. Project '${options.project}' is a library.`
    );
  }

  const path = sourceRoot
    ? joinPathFragments(sourceRoot, 'app')
    : joinPathFragments(root, 'src', 'app');

  if (!tree.exists(path)) {
    throw new Error(`Path '${options.path}' does not exist!`);
  }

  return {
    ...options,
    path,
    snippet: options.snippet ?? true,
  };
}
