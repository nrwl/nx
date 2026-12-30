import {
  CreateDependencies,
  DependencyType,
  RawProjectGraphDependency,
} from '@nx/devkit';

import { DotNetPluginOptions } from './create-nodes';
import {
  readCachedAnalysisResult,
  isAnalysisErrorResult,
} from '../analyzer/analyzer-client';
import { createProjectRootMappingsFromProjectConfigurations } from '@nx/devkit/internal';

export const createDependencies: CreateDependencies<
  DotNetPluginOptions
> = async (_, ctx) => {
  const dependencies: RawProjectGraphDependency[] = [];
  const rootMap = createProjectRootMappingsFromProjectConfigurations(
    ctx.projects
  );

  // Read the cached analysis result populated by createNodes
  // createNodes always runs before createDependencies, so the cache should be populated
  const cachedResult = readCachedAnalysisResult();

  if (isAnalysisErrorResult(cachedResult)) {
    throw new Error(
      'There was an error analyzing .NET projects. See earlier logs.'
    );
  }

  const { referencesByRoot } = cachedResult;

  // Map references to dependencies
  // The analyzer returns: { [projectRoot]: { refs: [projectRoot, ...], packages: [externalNodeName, ...] } }
  // We need to convert this to Nx dependencies
  for (const [sourceRoot, referencedRoots] of Object.entries(
    referencesByRoot
  )) {
    const sourceName = rootMap.get(sourceRoot);
    if (!sourceName) {
      continue;
    }

    for (const targetRoot of referencedRoots.refs) {
      const targetName = rootMap.get(targetRoot);
      if (targetName) {
        dependencies.push({
          source: sourceName,
          target: targetName,
          type: DependencyType.static,
          sourceFile: referencedRoots.sourceConfigFile,
        });
      }
    }

    for (const packageNode of referencedRoots.packages ?? []) {
      dependencies.push({
        source: sourceName,
        target: packageNode,
        type: DependencyType.static,
        sourceFile: referencedRoots.sourceConfigFile,
      });
    }
  }

  return dependencies;
};
