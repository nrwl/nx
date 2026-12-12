import { ExecutorContext } from '@nx/devkit/executors';
import { names, readJsonFile } from '@nx/devkit/utils';

import { ExpoInstallOptions } from './schema';
import { join } from 'path';
import {
  displayNewlyAddedDepsMessage,
  syncDeps,
} from '../sync-deps/sync-deps.impl';

export async function installAndUpdatePackageJson(
  context: ExecutorContext,
  options: ExpoInstallOptions
) {
  const { installAsync } = require('@expo/cli/build/src/install/installAsync');

  const packages =
    typeof options.packages === 'string'
      ? options.packages.split(',')
      : (options.packages ?? []);

  await installAsync(
    packages,
    {
      fix: options.fix,
      check: options.check,
    },
    createInstallOptions({ force: options.force })
  );

  const { projectName } = context;
  if (!projectName) {
    throw new Error('The install executor requires a project name.');
  }
  const projectRoot = context.projectsConfigurations.projects[projectName].root;
  const workspacePackageJsonPath = join(context.root, 'package.json');
  const projectPackageJsonPath = join(
    context.root,
    projectRoot,
    'package.json'
  );

  const workspacePackageJson = readJsonFile(workspacePackageJsonPath);
  const projectPackageJson = readJsonFile(projectPackageJsonPath);
  displayNewlyAddedDepsMessage(
    projectName,
    await syncDeps(
      projectName,
      projectPackageJson,
      projectPackageJsonPath,
      workspacePackageJson,
      context.projectGraph,
      packages
    )
  );
}

// options from https://github.com/expo/expo/blob/main/packages/%40expo/cli/src/install/index.ts
function createInstallOptions(options: ExpoInstallOptions) {
  return Object.entries(options).reduce<string[]>((acc, [k, v]) => {
    if (typeof v === 'boolean') {
      if (v === true) {
        // when true, does not need to pass the value true, just need to pass the flag in kebob case
        acc.push(`--${names(k).fileName}`);
      }
    } else if (v !== undefined) {
      acc.push(`--${names(k).fileName}`, v);
    }

    return acc;
  }, []);
}
