import {
  Tree,
  formatFiles,
  removeDependenciesFromPackageJson,
} from '@nx/devkit/generators';
import { logger } from '@nx/devkit/utils';

export default async function removeAddonDependencies(tree: Tree) {
  const dependenciesToRemove = [
    '@storybook/addon-essentials',
    '@storybook/addon-interactions',
  ];

  removeDependenciesFromPackageJson(
    tree,
    dependenciesToRemove,
    dependenciesToRemove
  );

  logger.info(
    'Removed deprecated Storybook addon dependencies that are no longer needed in Storybook 9+'
  );

  await formatFiles(tree);
}
