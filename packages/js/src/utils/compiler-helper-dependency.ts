import { logger, readJsonFile } from '@nx/devkit/utils';
import {
  type ProjectGraph,
  type ProjectGraphDependency,
  type ProjectGraphExternalNode,
} from '@nx/devkit/project-graph';
import { getInstalledPackageVersion } from '@nx/devkit/internals/utils';
import { DependentBuildableProjectNode } from './buildable-libs-utils';
import { join } from 'path';
import { readTsConfig } from './typescript/ts-config';
import { ExecutorOptions, SwcExecutorOptions } from './schema';
import { getSwcrcPath } from './swc/get-swcrc-path';

export enum HelperDependency {
  tsc = 'npm:tslib',
  swc = 'npm:@swc/helpers',
}

type IJSExecutors = {
  [K: string]: {
    helperDependency: HelperDependency;
    getConfigPath: (
      options: never,
      contextRoot: string,
      projectRoot: string
    ) => string;
  };
};
const jsExecutors = {
  '@nx/js:tsc': {
    helperDependency: HelperDependency.tsc,
    getConfigPath: (options: ExecutorOptions, contextRoot: string, _: string) =>
      join(contextRoot, options.tsConfig),
  } as const,
  '@nx/js:swc': {
    helperDependency: HelperDependency.swc,
    getConfigPath: (
      options: SwcExecutorOptions,
      contextRoot: string,
      projectRoot: string
    ) => getSwcrcPath(options, contextRoot, projectRoot).swcrcPath,
  } as const,
} as const satisfies IJSExecutors;

function isJsExecutor(
  executor: string | undefined
): executor is keyof typeof jsExecutors {
  return executor !== undefined && executor in jsExecutors;
}

/**
 * Check and return a DependencyNode for the compiler's external helpers npm package. Return "null"
 * if it doesn't need it or it cannot be found in the Project Graph
 *
 * @param {HelperDependency} helperDependency
 * @param {string} configPath
 * @param {DependentBuildableProjectNode[]} dependencies
 * @param {ProjectGraph} projectGraph
 * @param {boolean=false} returnDependencyIfFound
 * @param {string=} projectDirectory the absolute directory of the project that
 * compiles with the config, where a helper with only versioned nodes resolves
 */
export function getHelperDependency(
  helperDependency: HelperDependency,
  configPath: string,
  dependencies: DependentBuildableProjectNode[],
  projectGraph: ProjectGraph,
  returnDependencyIfFound = false,
  projectDirectory?: string
): DependentBuildableProjectNode | null {
  const dependency = dependencies.find((dep) => dep.name === helperDependency);

  if (!!dependency) {
    // if a helperDependency is found, we either return null or the found dependency
    // We return the found return dependency for the cases where it is a part of a
    // project's dependency's dependency instead
    // eg: app-a -> lib-a (helperDependency is on lib-a instead of app-a)
    // When building app-a, we'd want to know about the found helper dependency still
    return returnDependencyIfFound ? dependency : null;
  }

  let isHelperNeeded = false;

  switch (helperDependency) {
    case HelperDependency.tsc:
      isHelperNeeded = !!readTsConfig(configPath).options['importHelpers'];
      break;
    case HelperDependency.swc:
      isHelperNeeded = !!readJsonFile(configPath)['jsc']['externalHelpers'];
      break;
  }

  if (!isHelperNeeded) return null;

  const externalNodes = projectGraph.externalNodes ?? {};
  let libNode: ProjectGraphExternalNode | null =
    externalNodes[helperDependency] ?? null;

  // A helper with several versions can have only versioned nodes, so take the
  // copy that the project resolves.
  if (!libNode && projectDirectory) {
    const packageName = helperDependency.slice('npm:'.length);
    const installedVersion = getInstalledPackageVersion(packageName, [
      projectDirectory,
    ]);
    libNode = installedVersion
      ? (externalNodes[`npm:${packageName}@${installedVersion}`] ?? null)
      : null;
  }

  // If libNode is not found due to the version suffix from pnpm lockfile, try to match it by package name.
  if (!libNode) {
    for (const node of Object.values(externalNodes)) {
      if (`npm:${node.data.packageName}` === helperDependency) {
        libNode = node;
        break;
      }
    }
  }

  if (!libNode) {
    logger.warn(
      `Your library compilation option specifies that the compiler external helper (${
        helperDependency.split(':')[1]
      }) is needed but it is not installed.`
    );
    return null;
  }

  return {
    name: helperDependency,
    outputs: [],
    node: libNode,
  };
}

export function getHelperDependenciesFromProjectGraph(
  contextRoot: string,
  sourceProject: string,
  projectGraph: ProjectGraph
): ProjectGraphDependency[] {
  // if the source project isn't part of the projectGraph nodes; skip
  if (!projectGraph.nodes[sourceProject]) return [];

  // if the source project does not have any dependencies; skip
  if (
    !projectGraph.dependencies[sourceProject] ||
    !projectGraph.dependencies[sourceProject].length
  )
    return [];

  const sourceDependencies = projectGraph.dependencies[sourceProject];
  const internalDependencies = sourceDependencies.reduce<
    Array<{
      helperDependency: HelperDependency;
      configPath: string;
      projectDirectory: string;
    }>
  >((result, dependency) => {
    // we check if a dependency is part of the workspace and if it's a library
    // because we wouldn't want to include external dependencies (npm packages)
    if (
      projectGraph.nodes[dependency.target] &&
      projectGraph.nodes[dependency.target].type === 'lib'
    ) {
      const targetData = projectGraph.nodes[dependency.target].data;

      // check if the dependency has a buildable target with one of the jsExecutors
      const targetExecutor = Object.values(targetData.targets ?? {}).find(
        ({ executor }) => isJsExecutor(executor)
      );
      if (targetExecutor && isJsExecutor(targetExecutor.executor)) {
        const jsExecutor = jsExecutors[targetExecutor.executor];

        const { root: projectRoot } = targetData;
        const configPath = jsExecutor.getConfigPath(
          targetExecutor['options'],
          contextRoot,
          projectRoot
        );

        // construct the correct helperDependency configurations
        // so we can compute the ProjectGraphDependency later
        result.push({
          helperDependency: jsExecutor.helperDependency,
          configPath,
          projectDirectory: join(contextRoot, projectRoot),
        });
      }
    }

    return result;
  }, []);

  return internalDependencies.reduce(
    (result, { helperDependency, configPath, projectDirectory }) => {
      const dependency = getHelperDependency(
        helperDependency,
        configPath,
        [],
        projectGraph,
        true,
        projectDirectory
      );

      if (dependency) {
        result.push({
          type: 'static',
          source: sourceProject,
          target: dependency.name,
        } as ProjectGraphDependency);
      }

      return result;
    },
    [] as ProjectGraphDependency[]
  );
}
