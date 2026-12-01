import { CreateDependencies, logger, normalizePath } from '@nx/devkit';
import { getCurrentMavenData } from './maven-data-cache';
import { createProjectRootMappingsFromProjectConfigurations } from '@nx/devkit/internal';

/**
 * Create dependencies between Maven projects by analyzing the createNodesResults
 * Uses in-memory Maven analysis data that was stored by createNodes
 */
export const createDependencies: CreateDependencies = async (
  options,
  context
) => {
  const mavenData = getCurrentMavenData();

  if (!mavenData) {
    logger.verbose(
      '[Maven Dependencies] No Maven data found in workspace:',
      context.workspaceRoot
    );
    return [];
  }

  logger.verbose(
    '[Maven Dependencies] Found Maven data with',
    mavenData.createDependenciesResults.length,
    'dependencies'
  );

  // Create a mapping from project root to project name
  const rootToProjectMap = createProjectRootMappingsFromProjectConfigurations(
    context.projects
  );

  // The Maven cache key omits the plugin version, so a cache from an older
  // plugin can still hold Windows-separated paths after an upgrade.
  const transformedDependencies = mavenData.createDependenciesResults.map(
    (dep) => ({
      ...dep,
      source: dep.source.startsWith('maven:')
        ? dep.source
        : rootToProjectMap.get(normalizePath(dep.source)),
      // External deps use maven: prefix — pass through as-is
      target: dep.target.startsWith('maven:')
        ? dep.target
        : rootToProjectMap.get(normalizePath(dep.target)),
      // ImplicitDependency has no sourceFile; only normalize when present.
      ...('sourceFile' in dep && dep.sourceFile != null
        ? { sourceFile: normalizePath(dep.sourceFile) }
        : null),
    })
  );

  return transformedDependencies;
};
