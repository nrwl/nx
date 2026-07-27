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
  /**
   * Infer per-runtime build and publish targets for executables that list several
   * runtime identifiers. Requires `tfmVariants`. Defaults to true.
   */
  ridVariants?: boolean;
  /**
   * Infer per-framework build, test and publish targets for multi-targeted projects,
   * and build targets for projects they reference. Defaults to true.
   */
  tfmVariants?: boolean;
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
// Source files stay out because their contents never change evaluation. With
// variants on, the analyzer's cache tracks added and removed paths under each
// analyzed project's directory.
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
      mergedMetadata = removeAtomizedTargetsFor(
        mergedTargets,
        mergedMetadata,
        defaultTargetName
      );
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

    const hasUserConfig = Object.keys(userSpecifiedConfig).length > 0;

    if (hasUserConfig) {
      const skipped: string[] = [];
      const dependents: string[] = [];
      const restored: string[] = [];
      for (const [name, variant] of Object.entries(mergedTargets)) {
        if (
          !mergedTargets[name] ||
          (variant.metadata?.variantOf !== actualTargetName &&
            variant.metadata?.variantOf !== defaultTargetName)
        ) {
          continue;
        }
        try {
          mergedTargets[name] = variant.command?.includes('{args.nxArgs}')
            ? mergeVariantTarget(userSpecifiedConfig, variant, name)
            : mergeArgsVariantTarget(userSpecifiedConfig, variant, name);
        } catch (e) {
          logger.warn(
            `${(e as Error).message} Skipping '${name}' on ${node.root}.`
          );
          skipped.push(name);
          const removal = removeWithDependents(mergedTargets, name);
          dependents.push(...removal.removed);
          restored.push(...removal.restored);
        }
      }
      if (skipped.length > 0) {
        // An aggregate runs nothing itself, so it cannot apply the configuration.
        const kept = [actualTargetName, defaultTargetName].some(
          (target) =>
            mergedTargets[target] &&
            mergedTargets[target].executor !== 'nx:noop'
        );
        logger.warn(
          [
            `Skipped ${quoteList(skipped)} on ${node.root}.`,
            dependents.length > 0 &&
              `Also removed ${quoteList(dependents)} because each runs a skipped target.`,
            restored.length > 0 &&
              `Running ${quoteList(restored)} as a single command because each ran a skipped target.`,
            kept
              ? `'${actualTargetName}' still applies your configuration.`
              : `Set tfmVariants: false to run '${actualTargetName}' as a single command with your configuration.`,
          ]
            .filter(Boolean)
            .join(' ')
        );
      }
    }

    // Read after the variant merge, which can remove or rewrite it.
    const generatedTarget =
      mergedTargets[actualTargetName] ?? mergedTargets[defaultTargetName];
    if (!generatedTarget) {
      continue;
    }

    const isRenamed = actualTargetName !== defaultTargetName;

    // Merge user config with generated target if user config is provided
    if (hasUserConfig && generatedTarget.executor === 'nx:noop') {
      // An aggregate runs nothing itself, so only its graph-facing fields take user config.
      const singleCommand = generatedTarget.metadata?.singleCommand;
      mergedTargets[actualTargetName] = {
        ...generatedTarget,
        metadata: {
          ...generatedTarget.metadata,
          ...userSpecifiedConfig.metadata,
          ...(singleCommand && {
            singleCommand: mergeTargetConfigurations(
              userSpecifiedConfig as TargetConfiguration,
              singleCommand
            ),
          }),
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
    ...(mergedMetadata && {
      metadata: mergedMetadata.targetGroups
        ? {
            ...mergedMetadata,
            targetGroups: Object.fromEntries(
              Object.entries(mergedMetadata.targetGroups).map(
                ([group, names]) => [
                  group,
                  names.filter((name) => mergedTargets[name]),
                ]
              )
            ),
          }
        : mergedMetadata,
    }),
  };
}

/**
 * Removes each variant whose reference build is gone, with the targets that run it, until
 * none is left. A variant depends on a referenced project's framework build by name, and Nx
 * skips a dependency on a missing target without error, so the variant would otherwise run
 * without building the reference it compiles against. Only the analyzer's reference builds
 * in `analyzed` are checked, because user prerequisites may name targets from other sources.
 * Each removal re-checks only the variants that name a removed target.
 */
export function removeVariantsWithMissingReferences(
  nodes: ProjectConfiguration[],
  analyzed: ProjectConfiguration[]
): void {
  const byName = new Map(nodes.map((node) => [node.name, node]));
  const analyzedByName = new Map(analyzed.map((node) => [node.name, node]));
  const referenceBuilds = (node: ProjectConfiguration, name: string) =>
    (analyzedByName.get(node.name)?.targets?.[name]?.dependsOn ?? []).flatMap(
      (dependency) =>
        typeof dependency === 'string' || dependency.dependencies
          ? []
          : [dependency.projects ?? []]
              .flat()
              .filter((project) => byName.has(project))
              .map((project) => ({ project, target: dependency.target }))
    );

  const consumers = new Map<
    string,
    { node: ProjectConfiguration; name: string }[]
  >();
  const queue: { node: ProjectConfiguration; name: string }[] = [];
  for (const node of nodes) {
    for (const [name, target] of Object.entries(node.targets ?? {})) {
      if (!target.metadata?.variantOf) {
        continue;
      }
      for (const { project, target: build } of referenceBuilds(node, name)) {
        const key = `${project}:${build}`;
        if (!consumers.has(key)) {
          consumers.set(key, []);
        }
        consumers.get(key)!.push({ node, name });
      }
      queue.push({ node, name });
    }
  }

  const changed = new Set<ProjectConfiguration>();
  for (let next = 0; next < queue.length; next++) {
    const { node, name } = queue[next];
    const targets = node.targets ?? {};
    if (!targets[name]) {
      continue;
    }
    const missing = referenceBuilds(node, name)
      .filter(({ project, target }) => !byName.get(project)!.targets?.[target])
      .map(({ project, target }) => `${project}:${target}`);
    if (missing.length === 0) {
      continue;
    }
    const { removed: dependents, restored } = removeWithDependents(
      targets,
      name
    );
    logger.warn(
      [
        `Skipping '${name}' on ${node.root} because ${quoteList(missing)} does not exist.`,
        dependents.length > 0 &&
          `Also removed ${quoteList(dependents)} because each runs it.`,
        restored.length > 0 &&
          `Running ${quoteList(restored)} as a single command because each ran it.`,
      ]
        .filter(Boolean)
        .join(' ')
    );
    changed.add(node);
    for (const removed of [name, ...dependents]) {
      queue.push(...(consumers.get(`${node.name}:${removed}`) ?? []));
    }
  }

  for (const node of changed) {
    if (node.metadata?.targetGroups) {
      node.metadata.targetGroups = Object.fromEntries(
        Object.entries(node.metadata.targetGroups).map(([group, names]) => [
          group,
          names.filter((name) => node.targets?.[name]),
        ])
      );
    }
  }
}

function removeTarget(
  targets: Record<string, TargetConfiguration>,
  name: string
): void {
  delete targets[name];
  removeFromDependsOn(targets, name);
}

/**
 * Removes `name` and every target in this project that runs it, directly or
 * through another removed target. Variants built with `--no-build` and
 * aggregates over variants would otherwise succeed without the work they need.
 * An aggregate that carries the single command it replaces gets that command back
 * instead, because that command runs none of the variants.
 */
function removeWithDependents(
  targets: Record<string, TargetConfiguration>,
  name: string
): { removed: string[]; restored: string[] } {
  const dependents = Object.entries(targets)
    .filter(([, target]) =>
      target.dependsOn?.some((dependency) =>
        typeof dependency === 'string'
          ? dependency === name
          : dependency.target === name &&
            !dependency.projects &&
            !dependency.dependencies
      )
    )
    .map(([dependent]) => dependent);
  removeTarget(targets, name);
  const result = { removed: [] as string[], restored: [] as string[] };
  for (const dependent of dependents) {
    const singleCommand = targets[dependent]?.metadata?.singleCommand;
    if (singleCommand) {
      targets[dependent] = singleCommand;
      result.restored.push(dependent);
    } else if (targets[dependent]) {
      const nested = removeWithDependents(targets, dependent);
      result.removed.push(dependent, ...nested.removed);
      result.restored.push(...nested.restored);
    }
  }
  return result;
}

/** Drops the single commands that surviving aggregates carried for {@link removeWithDependents}. */
function dropSingleCommands(node: ProjectConfiguration): void {
  for (const [name, target] of Object.entries(node.targets ?? {})) {
    if (target.metadata?.singleCommand) {
      const { singleCommand, ...metadata } = target.metadata;
      node.targets![name] = { ...target, metadata };
    }
  }
}

function quoteList(names: string[]): string {
  return names.map((name) => `'${name}'`).join(', ');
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
 * The user config a variant takes from its base target: shared options plus the
 * base configuration matching the variant's own. Variants carry no Nx
 * configurations, so nothing else of `configurations` or `defaultConfiguration`
 * applies.
 */
function userConfigForVariant(
  user: Partial<TargetConfiguration>,
  variant: TargetConfiguration
): {
  base: Partial<TargetConfiguration>;
  options: Record<string, unknown> | undefined;
  configuration: Record<string, unknown> | undefined;
} {
  const {
    configurations,
    defaultConfiguration: _defaultConfiguration,
    ...base
  } = user;
  const name: unknown = variant.metadata?.configuration;
  return {
    base,
    options: user.options,
    configuration:
      typeof name === 'string' ? configurations?.[name] : undefined,
  };
}

/**
 * The variant's reference builds plus the user's prerequisites. The user's dependency
 * builds are dropped because the variant already depends on each reference's matching
 * framework build, and its `--no-dependencies` build needs nothing else.
 */
function variantDependsOn(
  user: Partial<TargetConfiguration>,
  variant: TargetConfiguration
): TargetConfiguration['dependsOn'] {
  const owner: unknown = variant.metadata?.variantOf;
  return [
    ...(variant.dependsOn ?? []),
    ...(user.dependsOn ?? []).filter((dependency) => {
      if (typeof owner !== 'string') return true;
      return typeof dependency === 'string'
        ? dependency !== `^${owner}` && dependency !== '^build'
        : !(
            dependency.dependencies &&
            (dependency.target === owner || dependency.target === 'build')
          );
    }),
  ];
}

const optionAliases: Record<string, string> = {
  '--framework': '-f',
  '--configuration': '-c',
};

/**
 * The value-taking options a variant passes itself, with their short aliases. A second
 * value for one of them either fails the command or contradicts the pinned build.
 */
function ownedOptions(args: unknown): string[] {
  if (!Array.isArray(args)) return [];
  return args.flatMap((arg, index) =>
    typeof arg === 'string' &&
    arg.startsWith('--') &&
    typeof args[index + 1] === 'string' &&
    !args[index + 1].startsWith('-')
      ? [arg, ...(optionAliases[arg] ? [optionAliases[arg]] : [])]
      : []
  );
}

/**
 * Layers the base target's user config onto a variant whose arguments are plain
 * `options.args`, keeping those arguments and its outputs.
 */
function mergeArgsVariantTarget(
  user: Partial<TargetConfiguration>,
  variant: TargetConfiguration,
  name: string
): TargetConfiguration {
  const { base, options, configuration } = userConfigForVariant(user, variant);
  const replacesCommand =
    (user.command !== undefined && user.command !== variant.command) ||
    (user.executor !== undefined && user.executor !== 'nx:run-commands') ||
    [options, configuration].some(
      (values) =>
        (values?.command !== undefined && values.command !== variant.command) ||
        values?.commands !== undefined
    );
  if (replacesCommand) {
    throw new Error(
      `Cannot replace the command or executor of .NET variant '${name}'. Set tfmVariants: false to use a custom command.`
    );
  }
  const changesDelivery = [options, configuration].some(
    (values) =>
      values?.forwardAllArgs === false ||
      (values?.cwd !== undefined && values.cwd !== variant.options?.cwd)
  );
  if (changesDelivery) {
    throw new Error(
      `Cannot change how .NET variant '${name}' receives its arguments. Set tfmVariants: false to keep a custom forwardAllArgs or cwd.`
    );
  }
  const userArgs = [
    argsText(options?.args, name),
    argsText(configuration?.args, name),
  ];
  const overridden = ownedOptions(variant.options?.args).filter((option) =>
    userArgs.some((args) =>
      new RegExp(`(?:^|\\s)${option}(?=[\\s=:]|$)`).test(args)
    )
  );
  if (overridden.length > 0) {
    throw new Error(
      `Cannot pass ${overridden.join(', ')} to .NET variant '${name}', which sets it for its own framework and configuration. Set tfmVariants: false to keep a custom value.`
    );
  }
  const merged = mergeTargetConfigurations(base, variant);
  return {
    ...merged,
    command: variant.command,
    dependsOn: variantDependsOn(user, variant),
    outputs: variant.outputs,
    options: {
      ...merged.options,
      ...configuration,
      args: [...(variant.options?.args ?? []), ...userArgs].filter(Boolean),
    },
    metadata: { ...user.metadata, ...variant.metadata },
  };
}

function mergeVariantTarget(
  user: Partial<TargetConfiguration>,
  variant: TargetConfiguration,
  name: string
): TargetConfiguration {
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
  const { base, options, configuration } = userConfigForVariant(user, variant);
  const extraArgs = [validate(options), validate(configuration)]
    .filter(Boolean)
    .join(' ');
  const merged = mergeTargetConfigurations(base, variant);
  return {
    ...merged,
    command: variant.command,
    executor: variant.executor,
    dependsOn: variantDependsOn(user, variant),
    inputs: [...(variant.inputs ?? []), ...(user.inputs ?? [])],
    outputs: variant.outputs,
    parallelism: variant.parallelism === false ? false : user.parallelism,
    cache: variant.cache === false ? false : (user.cache ?? variant.cache),
    options: {
      ...options,
      ...configuration,
      ...variant.options,
      args: [...(variant.options?.args ?? []), extraArgs].filter(Boolean),
      nxArgs: [variant.options?.nxArgs, extraArgs].filter(Boolean).join(' '),
    },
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

      const testOptions =
        normalizedOptions.test === false ? undefined : normalizedOptions.test;
      // Only meaningful when the test target itself is enabled; splitting a
      // target that will be deleted would generate targets referring to it.
      const ciTargetName = testOptions?.ciTargetName;

      // Extract target names from new format and create options for analyzer
      const analyzerOptions = {
        ridVariants:
          normalizedOptions.build !== false &&
          normalizedOptions.tfmVariants !== false &&
          normalizedOptions.ridVariants !== false,
        tfmVariants:
          normalizedOptions.build !== false &&
          normalizedOptions.tfmVariants !== false,
        // Derived here rather than in the analyzer so there is one
        // implementation of the naming convention shared with every other Nx
        // plugin that splits tests.
        testCiTargetName: ciTargetName,
        testCiGroupName: ciTargetName
          ? (testOptions?.ciGroupName ??
            deriveGroupNameFromTarget(ciTargetName) ??
            undefined)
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

      // Merge user-specified target configurations with generated targets. The analyzer
      // has already written the Directory.* inputs onto each cacheable target's Inputs.
      const mergedNodes = new Map(
        configFilePaths
          .filter((configFile) => nodesByFile[configFile])
          .map((configFile) => [
            configFile,
            mergeUserTargetConfigurations(
              nodesByFile[configFile],
              normalizedOptions
            ),
          ])
      );
      removeVariantsWithMissingReferences(
        [...mergedNodes.values()],
        Object.values(nodesByFile)
      );
      for (const node of mergedNodes.values()) {
        dropSingleCommands(node);
      }

      // Return array of [configFile, result] tuples
      return configFilePaths.map((configFile) => {
        const mergedNode = mergedNodes.get(configFile);
        if (!mergedNode) {
          // Directory.Build.* / Directory.Solution.* files contribute no projects of
          // their own; returning an empty config is the conventional "skip" response.
          return [configFile, {}];
        }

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
