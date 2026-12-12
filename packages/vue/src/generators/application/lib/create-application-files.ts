import * as path from 'path';
import { generateFiles, Tree } from '@nx/devkit/generators';
import { offsetFromRoot } from '@nx/devkit/utils';
import { getRelativePathToRootTsConfig } from '@nx/js';

import { createTsConfig } from '../../../utils/create-ts-config';
import { NormalizedSchema } from '../schema';
import {
  getNxCloudAppOnBoardingUrl,
  createNxCloudOnboardingURLForWelcomeApp,
} from '@nx/devkit/internals/workspace';

export async function createApplicationFiles(
  tree: Tree,
  options: NormalizedSchema
) {
  const onBoardingStatus = await createNxCloudOnboardingURLForWelcomeApp(
    tree,
    options.nxCloudToken
  );

  const connectCloudUrl =
    onBoardingStatus === 'unclaimed' &&
    (await getNxCloudAppOnBoardingUrl(options.nxCloudToken));

  generateFiles(
    tree,
    path.join(__dirname, '../files/common'),
    options.appProjectRoot,
    {
      ...options,
      offsetFromRoot: offsetFromRoot(options.appProjectRoot),
      title: options.projectName,
    }
  );

  generateFiles(
    tree,
    path.join(__dirname, '../files/nx-welcome', onBoardingStatus),
    options.appProjectRoot,
    {
      ...options,
      connectCloudUrl,
      offsetFromRoot: offsetFromRoot(options.appProjectRoot),
      title: options.projectName,
    }
  );

  if (options.style !== 'none') {
    generateFiles(
      tree,
      path.join(__dirname, '../files/stylesheet'),
      options.appProjectRoot,
      {
        ...options,
        offsetFromRoot: offsetFromRoot(options.appProjectRoot),
        title: options.projectName,
      }
    );
  }

  if (options.routing) {
    generateFiles(
      tree,
      path.join(__dirname, '../files/routing'),
      options.appProjectRoot,
      {
        ...options,
        offsetFromRoot: offsetFromRoot(options.appProjectRoot),
        title: options.projectName,
      }
    );
  }

  createTsConfig(
    tree,
    options.appProjectRoot,
    'app',
    options,
    getRelativePathToRootTsConfig(tree, options.appProjectRoot)
  );
}
