import {
  CreateNodes,
  logger,
  ProjectConfiguration,
  TargetConfiguration,
} from '@nx/devkit';
import {
  ANALYZER_CANCELLED_MESSAGE,
  analyzeProjects,
  isAnalysisErrorResult,
} from '../analyzer/analyzer-client';
import {
  deriveGroupNameFromTarget,
  mergeTargetConfigurations,
} from '@nx/devkit/internal';

export type TargetConfigurationWithName = Partial<TargetConfiguration> & {
  /**
   * The name of the target. Defaults to the target type (e.g., 'build', 'test', etc.)
   */
  targetName?: string;
};

/**
 * Configuration for the test target, including the options that split it into
 * one task per test unit.
 */
export type TestTargetConfiguration = TargetConfigurationWithName & {
  /**
   * Name of the target that runs the project's tests split across many tasks.
   *
   * Leave unset (the default) and nothing is split — the project keeps only its
   * ordinary `test` target. Setting it turns on atomization for every project
   * this plugin registration matches, so to split a single project, register
   * `@nx/dotnet` a second time with an `include` pattern scoped to it.
   *
   * Requires Microsoft.Testing.Platform. Running the group needs Nx Cloud: Nx
   * refuses the parent target without it, because expanding into every task on
   * one machine is slower than not splitting at all. Individual tasks carry no
   * such restriction and run locally.
   */
  ciTargetName?: string;

  /**
   * Overrides the name of the target group these tasks are collapsed into in Nx
   * Console and the graph. Defaults to a name derived from `ciTargetName`
   * (`test-ci` becomes `TEST (CI)`).
   */
  ciGroupName?: string;

  /**
   * Whether each task runs one test class or one test method. Defaults to
   * `'class'`.
   *
   * `'method'` is worth opting into when each test method carries its own
   * expensive fixture — spinning up a distributed application, a database, a
   * browser — because then grouping methods into one task saves no setup work
   * and only serializes tests that could have run on separate agents. For
   * ordinary suites it multiplies the target count for no gain, since process
   * startup dominates a fast test.
   *
   * `'method'` currently requires MSTest; see the plugin docs.
   */
  ciSplitBy?: 'class' | 'method';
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
   * Use `targetName` to rename the target, `ciTargetName` to additionally split
   * the tests across one task per test unit, and provide additional
   * options/configurations to merge with the generated target.
   */
  test?: TestTargetConfiguration | false;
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
 * Removes an atomized target group whose non-split target is being disabled.
 *
 * Without this, disabling `test` would leave its `test-ci` parent and every
 * `test-ci--*` leaf behind, all pointing at a target that no longer exists.
 * The group is located by its `nonAtomizedTarget` back-reference rather than by
 * name, since the disabling option carries no `ciTargetName` to look up.
 */
function removeAtomizedTargetsFor(
  targets: Record<string, TargetConfiguration>,
  metadata: ProjectConfiguration['metadata'],
  nonAtomizedTargetName: string
): ProjectConfiguration['metadata'] {
  const parentName = Object.keys(targets).find(
    (name) =>
      targets[name].metadata?.nonAtomizedTarget === nonAtomizedTargetName
  );

  if (!parentName) {
    return metadata;
  }

  for (const name of Object.keys(targets)) {
    if (name === parentName || name.startsWith(`${parentName}--`)) {
      delete targets[name];
    }
  }

  if (!metadata?.targetGroups) {
    return metadata;
  }

  const targetGroups = Object.fromEntries(
    Object.entries(metadata.targetGroups)
      .map(
        ([group, names]) =>
          [group, names.filter((name) => name in targets)] as const
      )
      .filter(([, names]) => names.length > 0)
  );

  return { ...metadata, targetGroups };
}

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
    targetOption: TestTargetConfiguration | boolean | undefined;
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
  let mergedMetadata = node.metadata;

  for (const { targetOption, defaultTargetName, optIn } of targetMappings) {
    if (targetOption === false || (optIn && targetOption === undefined)) {
      mergedMetadata = removeAtomizedTargetsFor(
        mergedTargets,
        mergedMetadata,
        defaultTargetName
      );
      delete mergedTargets[defaultTargetName];
      removeFromDependsOn(mergedTargets, defaultTargetName);
      continue;
    }

    // `true` opts a target in and carries no configuration of its own.
    //
    // The ci* keys configure how the analyzer generates targets rather than
    // being target configuration themselves, so they are pulled out here
    // alongside targetName — otherwise they would be merged onto the generated
    // target as junk properties.
    const {
      targetName,
      ciTargetName: _ciTargetName,
      ciGroupName: _ciGroupName,
      ciSplitBy: _ciSplitBy,
      ...userSpecifiedConfig
    } = targetOption === true ? {} : (targetOption ?? {});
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
    ...(mergedMetadata ? { metadata: mergedMetadata } : {}),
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

      const testOptions =
        normalizedOptions.test === false ? undefined : normalizedOptions.test;
      // Only meaningful when the test target itself is enabled; splitting a
      // target that will be deleted would generate targets referring to it.
      const ciTargetName = testOptions?.ciTargetName;

      // Extract target names from new format and create options for analyzer
      const analyzerOptions = {
        // Derived here rather than in the analyzer so there is one
        // implementation of the naming convention shared with every other Nx
        // plugin that splits tests.
        testCiTargetName: ciTargetName,
        testCiGroupName: ciTargetName
          ? (testOptions?.ciGroupName ??
            deriveGroupNameFromTarget(ciTargetName))
          : undefined,
        testCiSplitBy: ciTargetName
          ? (testOptions?.ciSplitBy ?? 'class')
          : undefined,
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
