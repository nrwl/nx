import type { ProjectGraphProjectNode } from '@nx/devkit/project-graph';
import { createProjectGraphAsync } from '@nx/devkit/project-graph';

export async function getProjectsFilteredByDependencies(
  dependencies: string[]
): Promise<ProjectGraphProjectNode[]> {
  const projectGraph = await createProjectGraphAsync();

  return Object.entries(projectGraph.dependencies)
    .filter(
      ([node, deps]) =>
        !projectGraph.externalNodes?.[node] &&
        deps.some(({ target }) => {
          const packageName =
            projectGraph.externalNodes?.[target]?.data.packageName;
          return dependencies.includes(
            packageName ? `npm:${packageName}` : target
          );
        })
    )
    .map(([projectName]) => projectGraph.nodes[projectName]);
}
