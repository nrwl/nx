import {
  type Tree,
  getDependencyVersionFromPackageJson,
} from '@nx/devkit/generators';
import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import { getInstalledPackageVersionFromGraph } from '@nx/devkit/internals/utils';
import { clean, coerce, major } from 'semver';
import {
  nextVersion,
  next15Version,
  next14Version,
  eslintConfigNextVersion,
  eslintConfigNext15Version,
  eslintConfigNext14Version,
} from './versions';

type NextDependenciesVersions = {
  next: string;
};

type EslintConfigNextVersion = string;

export async function getNextDependenciesVersionsToInstall(
  tree: Tree,
  isReact18 = false
): Promise<NextDependenciesVersions> {
  if (await isNext14(tree)) {
    return {
      next: next14Version,
    };
  } else if (await isNext15(tree)) {
    return {
      next: next15Version,
    };
  } else {
    return {
      next: nextVersion,
    };
  }
}

export async function getEslintConfigNextDependenciesVersionsToInstall(
  tree: Tree
): Promise<EslintConfigNextVersion> {
  if (await isNext15(tree)) {
    return eslintConfigNext15Version;
  } else if (await isNext14(tree)) {
    return eslintConfigNext14Version;
  } else {
    return eslintConfigNextVersion;
  }
}

export async function isNext16(tree: Tree) {
  let installedNextVersion = await getInstalledNextVersionFromGraph();
  if (!installedNextVersion) {
    installedNextVersion = getInstalledNextVersion(tree);
  }
  return major(installedNextVersion) === 16;
}

export async function isNext15(tree: Tree) {
  let installedNextVersion = await getInstalledNextVersionFromGraph();
  if (!installedNextVersion) {
    installedNextVersion = getInstalledNextVersion(tree);
  }
  return major(installedNextVersion) === 15;
}

export async function isNext14(tree: Tree) {
  let installedNextVersion = await getInstalledNextVersionFromGraph();
  if (!installedNextVersion) {
    installedNextVersion = getInstalledNextVersion(tree);
  }
  return major(installedNextVersion) === 14;
}

export function getInstalledNextVersion(tree: Tree): string {
  const installedNextVersion = getDependencyVersionFromPackageJson(
    tree,
    'next'
  );

  if (
    !installedNextVersion ||
    installedNextVersion === 'latest' ||
    installedNextVersion === 'next'
  ) {
    return toSemverVersion(nextVersion);
  }

  return toSemverVersion(installedNextVersion);
}

export async function getInstalledNextVersionFromGraph() {
  const graph = await createProjectGraphAsync();
  const nextVersion = getInstalledPackageVersionFromGraph(graph, 'next');
  if (!nextVersion) {
    return undefined;
  }
  return toSemverVersion(nextVersion);
}

function toSemverVersion(version: string): string {
  const cleaned = clean(version);
  if (cleaned) {
    return cleaned;
  }
  const coerced = coerce(version);
  if (!coerced) {
    throw new Error(`Invalid version: ${version}`);
  }
  return coerced.version;
}
