import { join } from 'path';
import * as pc from 'picocolors';
import { ExecutorContext } from '@nx/devkit/executors';
import { ProjectGraph, readCachedProjectGraph } from '@nx/devkit/project-graph';
import { logger, readJsonFile, writeJsonFile } from '@nx/devkit/utils';

import { ExpoSyncDepsOptions } from './schema';
import { findAllNpmDependencies } from '../../utils/find-all-npm-dependencies';
import { PackageJson } from '@nx/devkit/internals/utils';

export interface ReactNativeSyncDepsOutput {
  success: boolean;
}

export default async function* syncDepsExecutor(
  options: ExpoSyncDepsOptions,
  context: ExecutorContext
): AsyncGenerator<ReactNativeSyncDepsOutput> {
  const { projectName } = context;
  if (!projectName) {
    throw new Error('The sync-deps executor requires a project name.');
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
      typeof options.include === 'string'
        ? options.include.split(',')
        : options.include,
      typeof options.exclude === 'string'
        ? options.exclude.split(',')
        : options.exclude,
      options.all,
      options.excludeImplicit
    )
  );

  yield { success: true };
}

export async function syncDeps(
  projectName: string,
  projectPackageJson: PackageJson,
  projectPackageJsonPath: string,
  workspacePackageJson: PackageJson,
  projectGraph: ProjectGraph = readCachedProjectGraph(),
  include: string[] = [],
  exclude: string[] = [],
  all: boolean = false,
  excludeImplicit: boolean = false
): Promise<string[]> {
  let npmDeps = all
    ? Object.keys(workspacePackageJson.dependencies || {})
    : findAllNpmDependencies(projectGraph, projectName, { excludeImplicit });
  let npmDevdeps = all
    ? Object.keys(workspacePackageJson.devDependencies || {})
    : [];

  const newDeps: string[] = [];
  let updated = false;

  if (!projectPackageJson.dependencies) {
    projectPackageJson.dependencies = {};
    updated = true;
  }

  if (include && include.length) {
    npmDeps.push(...include);
  }
  if (exclude && exclude.length) {
    npmDeps = npmDeps.filter((dep) => !exclude.includes(dep));
  }

  if (!projectPackageJson.devDependencies) {
    projectPackageJson.devDependencies = {};
  }
  if (!projectPackageJson.dependencies) {
    projectPackageJson.dependencies = {};
  }
  const { dependencies, devDependencies } = projectPackageJson;

  npmDeps.forEach((dep) => {
    if (!dependencies[dep] && !devDependencies[dep]) {
      dependencies[dep] = '*';
      newDeps.push(dep);
      updated = true;
    }
  });
  npmDevdeps.forEach((dep) => {
    if (!dependencies[dep] && !devDependencies[dep]) {
      devDependencies[dep] = '*';
      newDeps.push(dep);
      updated = true;
    }
  });

  if (updated) {
    writeJsonFile(projectPackageJsonPath, projectPackageJson);
  }

  return newDeps;
}

export function displayNewlyAddedDepsMessage(
  projectName: string,
  deps: string[]
) {
  if (deps.length > 0) {
    logger.info(`${pc.bold(
      pc.cyan('info')
    )} Added entries to 'package.json' for '${projectName}' (for autolink):
  ${deps.map((d) => pc.bold(pc.cyan(`"${d}": "*"`))).join('\n  ')}`);
  } else {
    logger.info(
      `${pc.bold(
        pc.cyan('info')
      )} Dependencies for '${projectName}' are up to date! No changes made.`
    );
  }
}
