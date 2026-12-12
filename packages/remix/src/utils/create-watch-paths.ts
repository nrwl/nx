import {
  createProjectGraphAsync,
  type ProjectGraph,
  type ProjectGraphProjectNode,
} from '@nx/devkit/project-graph';
import { joinPathFragments, offsetFromRoot } from '@nx/devkit/utils';
import { workspaceRoot } from '@nx/devkit/workspace';
import { normalize, relative, sep } from 'path';
import {
  createProjectRootMappings,
  findProjectForPath,
  findAllProjectNodeDependencies,
} from '@nx/devkit/internals/project-graph';

/**
 * Generates an array of paths to watch based on the project dependencies.
 *
 * @param {string} dirname The absolute path to the Remix project, typically `__dirname`.
 * @deprecated Migrate to React Router with `@nx/react`. This will be removed in Nx 25.
 */
export async function createWatchPaths(dirname: string): Promise<string[]> {
  const graph = await createProjectGraphAsync();
  const projectRootMappings = createProjectRootMappings(graph.nodes);
  const projectName = findProjectForPath(
    relative(workspaceRoot, dirname),
    projectRootMappings
  );
  if (!projectName) {
    throw new Error(`Could not find a project for ${dirname}.`);
  }
  const deps = findAllProjectNodeDependencies(projectName, graph);

  return getRelativeDependencyPaths(graph.nodes[projectName], deps, graph);
}

// Exported for testing
export function getRelativeDependencyPaths(
  project: ProjectGraphProjectNode,
  deps: string[],
  graph: ProjectGraph
): string[] {
  if (!project.data?.root) {
    throw new Error(
      `Project ${project.name} has no root set. Check the project configuration.`
    );
  }

  const paths = new Set<string>();
  const offset = offsetFromRoot(project.data.root);
  const [baseProjectPath] = project.data.root.split('/');

  for (const dep of deps) {
    const node = graph.nodes[dep];
    if (!node?.data?.root) continue;
    const [basePath] = normalize(node.data.root).split(sep);
    const watchPath = baseProjectPath !== basePath ? basePath : node.data.root;
    const relativeWatchPath = joinPathFragments(offset, watchPath);
    paths.add(relativeWatchPath);
  }

  return Array.from(paths);
}
