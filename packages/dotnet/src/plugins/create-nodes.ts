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
  mergeTargetConfigurations,
  runCommandsSchema,
  serializeOverridesIntoCommandLine,
} from '@nx/devkit/internal';

const executionOptions = new Set([
  ...Object.keys(runCommandsSchema.properties),
  '__unparsed__',
  'verbose',
  'no-color',
  'no-parallel',
  'usePty',
  'streamOutput',
]);
const ridPublishDirectoryVariable = 'NX_DOTNET_PUBLISH_DIRECTORY';
const loggingSwitch = String.raw`(?:--nologo|(?:--verbosity(?:=|\s+)|-v(?:[:=]|\s+))(?:quiet|minimal|normal|detailed|diagnostic|q|m|n|d|diag))`;
const loggingArguments = new RegExp(
  String.raw`^\s*(?:${loggingSwitch}(?:\s+${loggingSwitch})*)?\s*$`,
  'i'
);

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
 *             "args": ["--verbosity", "quiet"]
 *           },
 *           "configurations": {
 *             "release": {
 *               "args": ["--nologo"]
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
  ridVariants?: boolean;
  /**
   * Infer per-TFM build targets for multi-targeted projects. Defaults to true.
   */
  tfmVariants?: boolean;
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
  '**/{*.{csproj,fsproj,vbproj,props,targets,cs,fs,vb,resx},Directory.Build.rsp,global.json,nuget.config,NuGet.config,NuGet.Config,.editorconfig}';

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
  if (
    pluginOptions.build === false ||
    pluginOptions.tfmVariants === false ||
    pluginOptions.ridVariants === false
  ) {
    for (const [name, target] of Object.entries(mergedTargets)) {
      if (target.metadata?.runtimeIdentifier && target.metadata?.variantOf) {
        removeTarget(mergedTargets, name);
      }
    }
  }

  for (const { targetOption, defaultTargetName, optIn } of targetMappings) {
    if (targetOption === false || (optIn && targetOption === undefined)) {
      for (const [name, target] of Object.entries(mergedTargets)) {
        if (
          name === defaultTargetName ||
          target.metadata?.variantOf === defaultTargetName
        ) {
          removeTarget(mergedTargets, name);
        }
      }
      continue;
    }

    // `true` opts a target in and carries no configuration of its own.
    const { targetName, ...userSpecifiedConfig } =
      targetOption === true ? {} : (targetOption ?? {});
    const actualTargetName = targetName ?? defaultTargetName;

    // Find the generated target - it might be under the default name or the user-specified name
    const generatedTarget =
      mergedTargets[actualTargetName] ?? mergedTargets[defaultTargetName];

    const hasUserConfig = Object.keys(userSpecifiedConfig).length > 0;

    if (hasUserConfig) {
      for (const [name, variant] of Object.entries(mergedTargets)) {
        if (
          variant.metadata?.variantOf !== actualTargetName &&
          variant.metadata?.variantOf !== defaultTargetName
        ) {
          continue;
        }
        try {
          mergedTargets[name] = variant.command?.includes('{args.nxArgs}')
            ? mergeVariantTarget(userSpecifiedConfig, variant, name)
            : mergeArgsVariantTarget(userSpecifiedConfig, variant);
        } catch (e) {
          logger.warn(
            `${(e as Error).message} Skipping '${name}' on ${node.root}; '${actualTargetName}' still applies your configuration.`
          );
          removeTarget(mergedTargets, name);
        }
      }
    }

    if (!generatedTarget) {
      continue;
    }

    const isRenamed = actualTargetName !== defaultTargetName;

    // Merge user config with generated target if user config is provided
    if (hasUserConfig && generatedTarget.executor === 'nx:noop') {
      // An aggregate runs nothing itself, so only its graph-facing fields take user config.
      mergedTargets[actualTargetName] = {
        ...generatedTarget,
        metadata: {
          ...generatedTarget.metadata,
          ...userSpecifiedConfig.metadata,
        },
        dependsOn: [
          ...(generatedTarget.dependsOn ?? []),
          ...(userSpecifiedConfig.dependsOn ?? []),
        ],
        defaultConfiguration:
          userSpecifiedConfig.defaultConfiguration ??
          generatedTarget.defaultConfiguration,
      };
    } else if (hasUserConfig) {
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
    ...(node.metadata?.targetGroups && {
      metadata: {
        ...node.metadata,
        targetGroups: Object.fromEntries(
          Object.entries(node.metadata.targetGroups).map(([group, names]) => [
            group,
            names.filter((name) => mergedTargets[name]),
          ])
        ),
      },
    }),
  };
}

function removeTarget(
  targets: Record<string, TargetConfiguration>,
  name: string
): void {
  delete targets[name];
  removeFromDependsOn(targets, name);
}

function argsText(args: unknown, name: string): string {
  if (args === undefined) return '';
  if (typeof args === 'string') return args;
  if (Array.isArray(args) && args.every((arg) => typeof arg === 'string'))
    return args.join(' ');
  throw new Error(
    `Expected options.args for .NET target '${name}' to be a string or string array.`
  );
}

/**
 * Layers the base target's user config onto a variant whose framework arguments
 * live in each configuration's `args`, keeping those arguments, its dependency
 * on the matching framework build, and its own outputs.
 */
function mergeArgsVariantTarget(
  user: Partial<TargetConfiguration>,
  variant: TargetConfiguration
): TargetConfiguration {
  const merged = mergeTargetConfigurations(user, variant);
  const userArgs = argsText(user.options?.args, variant.command ?? '');
  const configurations: NonNullable<TargetConfiguration['configurations']> = {
    ...merged.configurations,
  };
  for (const [name, generated] of Object.entries(
    variant.configurations ?? {}
  )) {
    configurations[name] = {
      ...configurations[name],
      args: [
        ...(generated.args ?? []),
        userArgs,
        argsText(user.configurations?.[name]?.args, name),
      ].filter(Boolean),
    };
  }
  return {
    ...merged,
    command: variant.command,
    dependsOn: variant.dependsOn,
    outputs: variant.outputs,
    configurations,
    metadata: { ...user.metadata, ...variant.metadata },
  };
}

function mergeVariantTarget(
  user: Partial<TargetConfiguration>,
  variant: TargetConfiguration,
  name: string
): TargetConfiguration {
  if (
    variant.metadata?.runtimeIdentifier &&
    user.defaultConfiguration !== undefined &&
    user.defaultConfiguration !== 'release'
  ) {
    throw new Error(
      `RID variant '${name}' must default to release so publish and its build resolve the same configuration. Select debug explicitly, or set ridVariants: false to customize defaults.`
    );
  }
  if (
    user.outputs !== undefined ||
    (variant.parallelism === false && user.parallelism === true) ||
    (variant.cache === false && user.cache === true)
  ) {
    throw new Error(
      `Cannot override evaluated output ownership or execution/cache safety of .NET variant '${name}'. Set tfmVariants: false for a custom build target.`
    );
  }
  if (
    (user.command && user.command !== variant.command) ||
    (user.executor && user.executor !== 'nx:run-commands')
  ) {
    throw new Error(
      `Cannot replace the command or executor of .NET variant '${name}'. Set tfmVariants: false to use a custom build command.`
    );
  }
  const validate = (options: Record<string, unknown> | undefined): string => {
    if (
      Object.keys(variantEnvironment(options?.env, name)).some(
        (key) => key.toUpperCase() === ridPublishDirectoryVariable
      )
    ) {
      throw new Error(
        `Cannot override the evaluated RID publish directory for .NET variant '${name}'.`
      );
    }
    const extraOptions = Object.fromEntries(
      Object.entries(options ?? {}).filter(
        ([key]) => !executionOptions.has(key)
      )
    );
    const args = [
      argsText(options?.args, name),
      ...serializeOverridesIntoCommandLine(extraOptions),
    ]
      .filter(Boolean)
      .join(' ');
    if (
      !loggingArguments.test(args) ||
      Object.keys(options ?? {}).some((key) =>
        /^(?:commands?|cwd|forwardAllArgs|__unparsed__|env|envFile)$/i.test(key)
      )
    ) {
      throw new Error(
        `Cannot override evaluated .NET variant '${name}' with evaluation-changing arguments or target environment. Only --verbosity/-v and --nologo are supported as additional switches. Other arguments or environment can change evaluated inputs or output paths. Set tfmVariants: false to preserve a custom build.`
      );
    }
    return args;
  };
  const baseArgs = validate(user.options);
  const generatedConfigurations = variant.configurations ?? {};
  if (
    user.defaultConfiguration !== undefined &&
    !generatedConfigurations[user.defaultConfiguration]
  ) {
    throw new Error(
      `Unsupported default configuration '${user.defaultConfiguration}' for .NET variant '${name}'. Only evaluated debug/release configurations are supported.`
    );
  }
  const configurations: NonNullable<TargetConfiguration['configurations']> = {};
  for (const [configuration, config] of Object.entries(
    user.configurations ?? {}
  )) {
    if (!generatedConfigurations[configuration]) {
      throw new Error(
        `Unsupported configuration '${configuration}' for .NET variant '${name}'. Only evaluated debug/release configurations are supported; set tfmVariants: false for custom configurations.`
      );
    }
    validate(config);
  }
  for (const [configuration, generated] of Object.entries(
    generatedConfigurations
  )) {
    const custom = user.configurations?.[configuration] ?? {};
    const customArgs = validate(custom);
    const env = {
      ...variantEnvironment(user.options?.env, name),
      ...variantEnvironment(custom.env, name),
      ...variantEnvironment(variant.options?.env, name),
      ...variantEnvironment(generated.env, name),
    };
    configurations[configuration] = {
      ...custom,
      ...generated,
      args: [...(generated.args ?? []), baseArgs, customArgs].filter(Boolean),
      nxArgs: [generated.nxArgs, baseArgs, customArgs]
        .filter(Boolean)
        .join(' '),
      ...(Object.keys(env).length > 0 && { env }),
    };
  }
  return {
    ...mergeTargetConfigurations(user, variant),
    command: variant.command,
    executor: variant.executor,
    dependsOn: [
      ...(variant.dependsOn ?? []),
      ...(user.dependsOn ?? []).filter((dependency) => {
        const owner: unknown = variant.metadata?.variantOf;
        if (typeof owner !== 'string') return true;
        return typeof dependency === 'string'
          ? dependency !== `^${owner}` && dependency !== '^build'
          : !(
              dependency.dependencies &&
              (dependency.target === owner || dependency.target === 'build')
            );
      }),
    ],
    inputs: [...(variant.inputs ?? []), ...(user.inputs ?? [])],
    outputs: variant.outputs,
    parallelism: variant.parallelism,
    cache: variant.cache === false ? false : (user.cache ?? variant.cache),
    options: {
      ...user.options,
      ...variant.options,
      ...((user.options?.env || variant.options?.env) && {
        env: {
          ...variantEnvironment(user.options?.env, name),
          ...variantEnvironment(variant.options?.env, name),
        },
      }),
    },
    configurations,
    metadata: { ...user.metadata, ...variant.metadata },
  };
}

function variantEnvironment(
  value: unknown,
  name: string
): Record<string, string> {
  if (value === undefined) return {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(
      `Expected an environment object for .NET variant '${name}'.`
    );
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => {
      if (typeof entry !== 'string') {
        throw new Error(
          `Expected a string for environment variable '${key}' on .NET variant '${name}'.`
        );
      }
      return [key, entry] as const;
    })
  );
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
        ridVariants:
          normalizedOptions.build !== false &&
          normalizedOptions.tfmVariants !== false &&
          normalizedOptions.ridVariants !== false,
        tfmVariants:
          normalizedOptions.build !== false &&
          normalizedOptions.tfmVariants !== false,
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
