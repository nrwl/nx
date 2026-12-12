import { CreateNodes } from '@nx/devkit/graph-plugins';
import { logger } from '@nx/devkit/utils';
import {
  ProjectConfiguration,
  TargetConfiguration,
} from '@nx/devkit/workspace';
import {
  ANALYZER_CANCELLED_MESSAGE,
  analyzeProjects,
  isAnalysisErrorResult,
} from '../analyzer/analyzer-client';
import { mergeTargetConfigurations } from '@nx/devkit/internals/graph-plugins';

export type TargetConfigurationWithName = Partial<TargetConfiguration> & {
  /**
   * The name of the target. Defaults to the target type (e.g., 'build', 'test', etc.)
   */
  targetName?: string;
};

/**
 * Configuration options for the @nx/dotnet plugin.
 *
 * @example
 * ```typescript
 * // In nx.json:
 * {
 *   "plugins": [
 *     {
 *       "plugin": "@nx/dotnet",
 *       "options": {
 *         "build": {
 *           "targetName": "compile",
 *           "options": {
 *             "additionalOption": "value"
 *           },
 *           "configurations": {
 *             "production": {
 *               "optimization": true
 *             }
 *           }
 *         },
 *         "test": {
 *           "targetName": "unit-test",
 *           "dependsOn": ["build"]
 *         }
 *       }
 *     }
 *   ]
 * }
 * ```
 */
export interface DotNetPluginOptions {
  /**
   * Configuration for the build target.
   * Use `targetName` to rename the target, and provide additional options/configurations to merge with the generated target.
   */
  build?: TargetConfigurationWithName | false;
  /**
   * Configuration for the test target.
   * Use `targetName` to rename the target, and provide additional options/configurations to merge with the generated target.
   */
  test?: TargetConfigurationWithName | false;
  /**
   * Configuration for the clean target.
   * Use `targetName` to rename the target, and provide additional options/configurations to merge with the generated target.
   */
  clean?: TargetConfigurationWithName | false;
  /**
   * Configuration for the restore target, which is not created by default.
   * Set to `true`, or provide a configuration object, to opt in. `restore` is
   * neither cached nor part of the task chain, so running it through Nx behaves
   * the same as running `dotnet restore` directly.
   */
  restore?: TargetConfigurationWithName | boolean;
  /**
   * Configuration for the publish target.
   * Use `targetName` to rename the target, and provide additional options/configurations to merge with the generated target.
   */
  publish?: TargetConfigurationWithName | false;
  /**
   * Configuration for the pack target.
   * Use `targetName` to rename the target, and provide additional options/configurations to merge with the generated target.
   */
  pack?: TargetConfigurationWithName | false;
  /**
   * Configuration for the watch target.
   * Use `targetName` to rename the target, and provide additional options/configurations to merge with the generated target.
   */
  watch?: TargetConfigurationWithName | false;
  /**
   * Configuration for the run target.
   * Use `targetName` to rename the target, and provide additional options/configurations to merge with the generated target.
   */
  run?: TargetConfigurationWithName | false;
}

// Every file matched here re-runs createNodes and enters the analyzer's cache key when
// it changes. Project files and the ancestor-scoped files MSBuild, the SDK resolver, NuGet
// and the analyzers read on their own (Directory.*, global.json, nuget.config,
// .editorconfig) are also handed to the analyzer so it can declare per-project inputs.
// Any other .props/.targets is matched only so an edit to a file a project imports by
// name invalidates the graph; the analyzer discovers which ones matter by evaluating and
// reports them back as evaluationInputs, which covers imports with other extensions.
// The analyzer partitions matched paths by filename, so nothing is classified here.
const dotnetProjectGlob =
  '**/{*.{csproj,fsproj,vbproj,props,targets},Directory.Build.rsp,global.json,nuget.config,NuGet.config,NuGet.Config,.editorconfig}';

/**
 * Merge user-specified target configurations with the generated targets from the analyzer
 */
export function mergeUserTargetConfigurations(
  node: ProjectConfiguration,
  options: DotNetPluginOptions | undefined
): ProjectConfiguration {
  if (!node.targets) {
    return node;
  }

  const pluginOptions = options ?? {};
  const targetMappings: Array<{
    targetOption: TargetConfigurationWithName | boolean | undefined;
    defaultTargetName: string;
    optIn?: boolean;
  }> = [
    { targetOption: pluginOptions.build, defaultTargetName: 'build' },
    { targetOption: pluginOptions.test, defaultTargetName: 'test' },
    { targetOption: pluginOptions.clean, defaultTargetName: 'clean' },
    {
      targetOption: pluginOptions.restore,
      defaultTargetName: 'restore',
      optIn: true,
    },
    { targetOption: pluginOptions.publish, defaultTargetName: 'publish' },
    { targetOption: pluginOptions.pack, defaultTargetName: 'pack' },
    { targetOption: pluginOptions.watch, defaultTargetName: 'watch' },
    { targetOption: pluginOptions.run, defaultTargetName: 'run' },
  ];

  const mergedTargets = { ...node.targets };

  for (const { targetOption, defaultTargetName, optIn } of targetMappings) {
    if (targetOption === false || (optIn && targetOption === undefined)) {
      delete mergedTargets[defaultTargetName];
      removeFromDependsOn(mergedTargets, defaultTargetName);
      continue;
    }

    // `true` opts a target in and carries no configuration of its own.
    const { targetName, ...userSpecifiedConfig } =
      targetOption === true ? {} : (targetOption ?? {});
    const actualTargetName = targetName ?? defaultTargetName;

    // Find the generated target - it might be under the default name or the user-specified name
    const generatedTarget =
      mergedTargets[actualTargetName] ?? mergedTargets[defaultTargetName];

    if (!generatedTarget) {
      continue;
    }

    const hasUserConfig = Object.keys(userSpecifiedConfig).length > 0;
    const isRenamed = actualTargetName !== defaultTargetName;

    // Merge user config with generated target if user config is provided
    if (hasUserConfig) {
      mergedTargets[actualTargetName] = mergeTargetConfigurations(
        userSpecifiedConfig as TargetConfiguration,
        generatedTarget
      );
    } else if (isRenamed) {
      // If only renaming (no config to merge), just copy the target to the new name
      mergedTargets[actualTargetName] = { ...generatedTarget };
    }

    // If target was renamed, remove the old target name
    if (isRenamed && mergedTargets[defaultTargetName]) {
      delete mergedTargets[defaultTargetName];
    }
  }

  return {
    ...node,
    targets: mergedTargets,
  };
}

/**
 * Drops a removed target from the remaining targets' `dependsOn`. `watch`
 * depends on `restore`, and Nx silently skips a dependency naming a target the
 * project does not have, so a leftover entry is inert but still advertises a
 * target that no longer exists.
 */
function removeFromDependsOn(
  targets: Record<string, TargetConfiguration>,
  removed: string
): void {
  for (const [name, target] of Object.entries(targets)) {
    if (!target.dependsOn) continue;

    const dependsOn = target.dependsOn.filter((dependency) =>
      typeof dependency === 'string'
        ? dependency !== removed && dependency !== `^${removed}`
        : dependency.target !== removed
    );
    if (dependsOn.length !== target.dependsOn.length) {
      targets[name] = { ...target, dependsOn };
    }
  }
}

export const createNodes: CreateNodes<DotNetPluginOptions> = [
  dotnetProjectGlob,
  async (configFilePaths, options, context) => {
    // Analyze all projects - the C# analyzer builds the complete Nx structure
    try {
      // Normalize options to handle undefined (when plugin is registered as string)
      const normalizedOptions = options ?? {};

      // Extract target names from new format and create options for analyzer
      const analyzerOptions = {
        buildTargetName:
          (normalizedOptions.build && normalizedOptions.build.targetName) ||
          'build',
        testTargetName:
          (normalizedOptions.test && normalizedOptions.test.targetName) ||
          'test',
        cleanTargetName:
          (normalizedOptions.clean && normalizedOptions.clean.targetName) ||
          'clean',
        restoreTargetName:
          (typeof normalizedOptions.restore === 'object' &&
            normalizedOptions.restore.targetName) ||
          'restore',
        publishTargetName:
          (normalizedOptions.publish && normalizedOptions.publish.targetName) ||
          'publish',
        packTargetName:
          (normalizedOptions.pack && normalizedOptions.pack.targetName) ||
          'pack',
        watchTargetName:
          (normalizedOptions.watch && normalizedOptions.watch.targetName) ||
          'watch',
        runTargetName:
          (normalizedOptions.run && normalizedOptions.run.targetName) || 'run',
      };

      const result = await analyzeProjects(
        [...configFilePaths],
        analyzerOptions
      );

      if (isAnalysisErrorResult(result)) {
        if (result.error.message === ANALYZER_CANCELLED_MESSAGE) {
          // Superseded by a newer analysis — silently return empty rather than
          // failing the user's command with an internal sentinel.
          // Safe only because the daemon drops this compute at its
          // `stalePostCreateNodes` guard before createDependencies runs; that one
          // would throw on the cache this run deliberately did not write.
          return [];
        }
        throw result.error;
      }

      const { nodesByFile } = result;

      // Return array of [configFile, result] tuples
      return configFilePaths.map((configFile) => {
        const node = nodesByFile[configFile];
        if (!node) {
          // Directory.Build.* / Directory.Solution.* files contribute no projects of
          // their own; returning an empty config is the conventional "skip" response.
          return [configFile, {}];
        }

        // Merge user-specified target configurations with generated targets. The analyzer
        // has already written the Directory.* inputs onto each cacheable target's Inputs.
        const mergedNode = mergeUserTargetConfigurations(
          node,
          normalizedOptions
        );

        return [
          configFile,
          {
            projects: {
              [mergedNode.root]: mergedNode,
            },
          },
        ];
      });
    } catch (err) {
      const error = err as Error;
      logger.error(`Failed to run MSBuild analyzer: ${error.message}`);
      throw error;
    }
  },
];

/**
 * @deprecated Use {@link createNodes} instead. This will be removed in Nx 24.
 */
export const createNodesV2 = createNodes;
