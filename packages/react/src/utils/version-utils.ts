import {
  type Tree,
  getDependencyVersionFromPackageJson,
} from '@nx/devkit/generators';
import { createProjectGraphAsync } from '@nx/devkit/project-graph';
import { getInstalledPackageVersionFromGraph } from '@nx/devkit/internals/utils';
import { clean, coerce, major } from 'semver';
import {
  reactDomV18Version,
  reactDomVersion,
  reactIsV18Version,
  reactIsVersion,
  reactRouterVersion,
  reactV18Version,
  reactVersion,
  typesReactDomV18Version,
  typesReactDomVersion,
  typesReactIsV18Version,
  typesReactIsVersion,
  typesReactV18Version,
  typesReactVersion,
} from './versions';

type ReactDependenciesVersions = {
  react: string;
  'react-dom': string;
  'react-is': string;
  '@types/react': string;
  '@types/react-dom': string;
  '@types/react-is': string;
  // react-router: always v7 (SSR and newer workspaces)
  'react-router': string;
};

export async function getReactDependenciesVersionsToInstall(
  tree: Tree
): Promise<ReactDependenciesVersions> {
  if (await isReact18(tree)) {
    return {
      react: reactV18Version,
      'react-dom': reactDomV18Version,
      'react-is': reactIsV18Version,
      '@types/react': typesReactV18Version,
      '@types/react-dom': typesReactDomV18Version,
      '@types/react-is': typesReactIsV18Version,
      // react-router v7 is the SSR package regardless of React version
      'react-router': reactRouterVersion,
    };
  } else {
    return {
      react: reactVersion,
      'react-dom': reactDomVersion,
      'react-is': reactIsVersion,
      '@types/react': typesReactVersion,
      '@types/react-dom': typesReactDomVersion,
      '@types/react-is': typesReactIsVersion,
      'react-router': reactRouterVersion,
    };
  }
}

export async function isReact18(tree: Tree) {
  let installedReactVersion = await getInstalledReactVersionFromGraph();
  if (!installedReactVersion) {
    installedReactVersion = getInstalledReactVersion(tree);
  }
  return major(installedReactVersion) === 18;
}

export function getInstalledReactVersion(tree: Tree): string {
  const installedReactVersion = getDependencyVersionFromPackageJson(
    tree,
    'react'
  );

  if (
    !installedReactVersion ||
    installedReactVersion === 'latest' ||
    installedReactVersion === 'next'
  ) {
    return toSemverVersion(reactVersion);
  }

  return toSemverVersion(installedReactVersion);
}

export async function getInstalledReactVersionFromGraph() {
  const graph = await createProjectGraphAsync();
  const reactVersion = getInstalledPackageVersionFromGraph(graph, 'react');
  if (!reactVersion) {
    return undefined;
  }
  return toSemverVersion(reactVersion);
}

export function getInstalledReactRouterDevVersion(
  tree: Tree
): string | undefined {
  const installed = getDependencyVersionFromPackageJson(
    tree,
    '@react-router/dev'
  );

  if (!installed || installed === 'latest' || installed === 'next') {
    return undefined;
  }

  return clean(installed) ?? coerce(installed)?.version;
}

export function reactRouterSupportsVite8(tree: Tree): boolean {
  const installed = getInstalledReactRouterDevVersion(tree);
  if (!installed) {
    return true;
  }
  const coerced = coerce(installed);
  if (!coerced) {
    return true;
  }
  return coerced.major > 7 || (coerced.major === 7 && coerced.minor >= 14);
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
