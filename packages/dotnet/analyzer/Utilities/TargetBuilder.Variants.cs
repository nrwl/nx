using MsbuildAnalyzer.Models;

namespace MsbuildAnalyzer.Utilities;

public static partial class TargetBuilder
{
    private static Dictionary<string, List<string>> AddFrameworkVariantTargets(
        Dictionary<string, Target> targets,
        string projectName,
        bool isTest,
        string fileName,
        List<FrameworkVariant> frameworkVariants,
        IReadOnlyList<string> declaredFrameworks,
        string projectDirectory,
        string workspaceRoot,
        PluginOptions options,
        bool buildOnly)
    {
        var leaves = new List<string>();
        foreach (var variant in frameworkVariants)
        {
            var name = BuildVariantName(options.BuildTargetName, variant.TargetFramework);
            var ownPaths = variant.Configurations.Values.SelectMany(properties => new[]
            {
                ResolvePath(properties.OutDir ?? properties.OutputPath ?? "", projectDirectory, workspaceRoot),
                ResolvePath(properties.IntermediateOutputPath ?? "", projectDirectory, workspaceRoot)
            }.Concat(string.IsNullOrEmpty(properties.OpenApiDocumentsDirectory) ? [] :
                new[] { ResolvePath(properties.OpenApiDocumentsDirectory, projectDirectory, workspaceRoot) })).ToArray();
            var outputConflict = ownPaths.Any(path => path is null) || frameworkVariants
                .Where(other => other.TargetFramework != variant.TargetFramework)
                .SelectMany(other => other.Configurations.Values)
                .SelectMany(properties => new[]
                {
                    ResolvePath(properties.OutDir ?? properties.OutputPath ?? "", projectDirectory, workspaceRoot),
                    ResolvePath(properties.IntermediateOutputPath ?? "", projectDirectory, workspaceRoot)
                }.Concat(string.IsNullOrEmpty(properties.OpenApiDocumentsDirectory) ? [] :
                    new[] { ResolvePath(properties.OpenApiDocumentsDirectory, projectDirectory, workspaceRoot) }))
                .Any(other => other is not null && ownPaths.Any(path => path is not null &&
                    (path == other || path.StartsWith($"{other}/", StringComparison.Ordinal) || other.StartsWith($"{path}/", StringComparison.Ordinal))));
            if (outputConflict)
            {
                Console.Error.WriteLine($"Warning: disabling cache for '{name}' because evaluated output paths overlap another framework or escape the workspace.");
            }
            var taken = variant.Configurations.Keys
                .Select(configuration => VariantTargetName(options.BuildTargetName, "debug", configuration, variant.TargetFramework))
                .FirstOrDefault(targets.ContainsKey);
            if (taken is not null)
            {
                Console.Error.WriteLine($"Warning: skipping '{options.BuildTargetName}' variants for '{variant.TargetFramework}' because a target named '{taken}' already exists.");
                continue;
            }

            foreach (var (configuration, properties) in variant.Configurations)
            {
                var outputs = GetVariantBuildOutputs(variant, configuration, fileName, projectDirectory, workspaceRoot);
                var targetName = VariantTargetName(options.BuildTargetName, "debug", configuration, variant.TargetFramework);
                var targetOptions = CreateVariantOptions(
                    ["--no-restore", "--no-dependencies", "--framework", variant.TargetFramework, "--configuration", properties.Configuration!],
                    outputs, workspaceRoot, projectDirectory);
                if (TryAddVariant(targets, targetName, new Target
                {
                    Command = "dotnet build {args.nxArgs}",
                    Parallelism = false,
                    DependsOn = DependencyBuildTargets(options, variant.Dependencies, configuration),
                    Options = targetOptions,
                    Cache = variant.Cacheable && !outputConflict,
                    Inputs = variant.Inputs,
                    Outputs = NxOutputReferences(targetOptions),
                    Metadata = new TargetMetadata
                    {
                        Description = $"Build the {variant.TargetFramework} target framework in {properties.Configuration}",
                        Technologies = ProjectUtilities.GetTechnologies(fileName),
                        TargetFramework = variant.TargetFramework,
                        Configuration = configuration,
                        VariantOf = options.BuildTargetName
                    }
                }))
                {
                    leaves.Add(targetName);
                }
            }
        }

        var groups = new Dictionary<string, List<string>>
        {
            ["Build"] = [options.BuildTargetName, $"{options.BuildTargetName}:release", .. leaves]
        };

        // A single-framework project's build variants exist for the projects that reference it.
        if (buildOnly)
        {
            return groups;
        }

        if (isTest && targets.ContainsKey(options.TestTargetName))
        {
            var tests = AddFrameworkTestTargets(targets, projectName, fileName, frameworkVariants, projectDirectory, workspaceRoot, options);
            groups["Test"] = [options.TestTargetName, .. tests];
        }

        if (targets.ContainsKey(options.PublishTargetName))
        {
            var publishes = AddFrameworkPublishTargets(targets, fileName, frameworkVariants, declaredFrameworks, projectDirectory, workspaceRoot, options);
            groups["Publish"] = [options.PublishTargetName, .. publishes];
        }

        return groups;
    }

    /// <summary>
    /// One <c>test:&lt;tfm&gt;</c> per framework and configuration, run against the
    /// framework build of the same configuration. Each writes its own results
    /// directory so restoring one from cache leaves the others' results alone.
    /// </summary>
    private static List<string> AddFrameworkTestTargets(
        Dictionary<string, Target> targets,
        string projectName,
        string fileName,
        List<FrameworkVariant> frameworkVariants,
        string projectDirectory,
        string workspaceRoot,
        PluginOptions options)
    {
        var leaves = new List<string>();
        foreach (var variant in frameworkVariants)
        {
            var resultsDirectory = GetTestResultsDirectory(variant.Properties, projectName, projectDirectory, workspaceRoot);
            if (resultsDirectory is null)
            {
                Console.Error.WriteLine($"Warning: skipping '{options.TestTargetName}' variants for '{variant.TargetFramework}' because its test results directory is outside the workspace.");
                continue;
            }

            // The variant inputs name the production input first; tests hash the full default set.
            object[] inputs = [.. variant.Inputs.Select(input => input switch
            {
                "production" => "default",
                "^production" => "^default",
                _ => input
            })];

            foreach (var (configuration, properties) in variant.Configurations)
            {
                var buildName = VariantTargetName(options.BuildTargetName, "debug", configuration, variant.TargetFramework);
                if (!targets.TryGetValue(buildName, out var build) || build.Metadata?.VariantOf != options.BuildTargetName)
                {
                    continue;
                }

                var results = $"{resultsDirectory}/{variant.TargetFramework}/{configuration}";
                var resultsArgument = results
                    .Replace("{projectRoot}", ".")
                    .Replace("{workspaceRoot}", Path.GetRelativePath(projectDirectory, workspaceRoot).Replace('\\', '/'));
                var targetName = VariantTargetName(options.TestTargetName, "debug", configuration, variant.TargetFramework);
                if (TryAddVariant(targets, targetName, new Target
                {
                    Command = "dotnet test",
                    Options = new TargetOptions
                    {
                        Cwd = "{projectRoot}",
                        Args =
                        [
                            "--no-build", "--no-restore", "--framework", variant.TargetFramework,
                            "--configuration", properties.Configuration!, "--results-directory", resultsArgument
                        ]
                    },
                    DependsOn = [buildName],
                    Cache = build.Cache,
                    Inputs = inputs,
                    Outputs = [results],
                    Metadata = new TargetMetadata
                    {
                        Description = $"Test the {variant.TargetFramework} target framework in {properties.Configuration}",
                        Technologies = ProjectUtilities.GetTechnologies(fileName),
                        TargetFramework = variant.TargetFramework,
                        Configuration = configuration,
                        VariantOf = options.TestTargetName
                    }
                }))
                {
                    leaves.Add(targetName);
                }
            }
        }
        return leaves;
    }

    /// <summary>
    /// One <c>publish:&lt;tfm&gt;</c> per framework and configuration, publishing the
    /// framework build of the same configuration. <c>dotnet publish</c> refuses a
    /// multi-targeted project without <c>--framework</c>, so the base publish target
    /// becomes an aggregate over the Release publishes.
    /// </summary>
    private static List<string> AddFrameworkPublishTargets(
        Dictionary<string, Target> targets,
        string fileName,
        List<FrameworkVariant> frameworkVariants,
        IReadOnlyList<string> declaredFrameworks,
        string projectDirectory,
        string workspaceRoot,
        PluginOptions options)
    {
        var leaves = new List<string>();
        var releaseLeaves = new List<string>();
        var publishDirs = frameworkVariants.SelectMany(variant => variant.Configurations.Select(pair =>
                (Key: (variant.TargetFramework, pair.Key), Path: string.IsNullOrEmpty(pair.Value.PublishDir)
                    ? null
                    : ResolvePath(pair.Value.PublishDir, projectDirectory, workspaceRoot))))
            .Where(entry => entry.Path is not null).ToArray();
        foreach (var variant in frameworkVariants)
        {
            foreach (var (configuration, properties) in variant.Configurations)
            {
                var targetName = VariantTargetName(options.PublishTargetName, "release", configuration, variant.TargetFramework);
                var buildName = VariantTargetName(options.BuildTargetName, "debug", configuration, variant.TargetFramework);
                if (!targets.TryGetValue(buildName, out var build) || build.Metadata?.VariantOf != options.BuildTargetName)
                {
                    continue;
                }

                var publishDir = string.IsNullOrEmpty(properties.PublishDir)
                    ? null
                    : ResolvePath(properties.PublishDir, projectDirectory, workspaceRoot);
                var intermediate = ResolvePath(properties.IntermediateOutputPath ?? "", projectDirectory, workspaceRoot);
                if (publishDir is null || intermediate is null)
                {
                    Console.Error.WriteLine($"Warning: skipping '{targetName}' because its evaluated publish or intermediate directory is outside the workspace.");
                    continue;
                }

                // Publishes sharing a directory would overwrite each other when run or restored.
                var sharesPublishDir = publishDirs.Any(other => other.Key != (variant.TargetFramework, configuration) &&
                    (other.Path == publishDir || other.Path!.StartsWith($"{publishDir}/", StringComparison.Ordinal) ||
                        publishDir.StartsWith($"{other.Path}/", StringComparison.Ordinal)));
                if (sharesPublishDir)
                {
                    Console.Error.WriteLine($"Warning: disabling cache and parallel runs for '{targetName}' because its evaluated publish directory overlaps another framework or configuration.");
                }

                var targetOptions = CreateVariantOptions(
                    ["--no-build", "--no-restore", "--framework", variant.TargetFramework, "--configuration", properties.Configuration!],
                    [publishDir, .. GetIntermediateOutputs(intermediate)], workspaceRoot, projectDirectory);
                if (TryAddVariant(targets, targetName, new Target
                {
                    Command = "dotnet publish {args.nxArgs}",
                    Options = targetOptions,
                    DependsOn = [buildName],
                    Cache = sharesPublishDir ? false : build.Cache,
                    Parallelism = sharesPublishDir ? false : null,
                    Inputs = WithPublishDependencyOutputs(variant.Inputs, properties, projectDirectory, workspaceRoot, intermediate),
                    Outputs = NxOutputReferences(targetOptions),
                    Metadata = new TargetMetadata
                    {
                        Description = $"Publish the {variant.TargetFramework} target framework in {properties.Configuration}",
                        Technologies = ProjectUtilities.GetTechnologies(fileName),
                        TargetFramework = variant.TargetFramework,
                        Configuration = configuration,
                        VariantOf = options.PublishTargetName
                    }
                }))
                {
                    leaves.Add(targetName);
                    if (configuration == "release")
                    {
                        releaseLeaves.Add(targetName);
                    }
                }
            }
        }

        // An aggregate missing a declared framework would succeed without publishing it,
        // including one dropped before its variant was built.
        var missing = declaredFrameworks
            .Where(tfm => !releaseLeaves.Contains(VariantTargetName(options.PublishTargetName, "release", "release", tfm)))
            .ToArray();
        if (missing.Length > 0 && releaseLeaves.Count > 0)
        {
            Console.Error.WriteLine($"Warning: keeping '{options.PublishTargetName}' as a single 'dotnet publish' because {string.Join(", ", missing.Select(tfm => $"'{tfm}'"))} has no Release framework publish target.");
        }
        else if (releaseLeaves.Count > 0)
        {
            targets[options.PublishTargetName] = new Target
            {
                Executor = "nx:noop",
                Cache = false,
                DependsOn = releaseLeaves.ToArray(),
                Outputs = [],
                Metadata = targets[options.PublishTargetName].Metadata! with
                {
                    Description = "Publish every target framework in Release"
                }
            };
        }
        return leaves;
    }

    /// <summary>
    /// Names a variant for one configuration. The base target's default configuration
    /// keeps the bare name, and the other gets a suffix, matching <c>build:release</c>.
    /// Variants carry no Nx configurations, so the suffix is never read as one.
    /// </summary>
    private static string VariantTargetName(string baseName, string defaultConfiguration, string configuration, params string[] segments) =>
        BuildVariantName(baseName, configuration == defaultConfiguration ? segments : [.. segments, configuration]);

    /// <summary>
    /// Variant builds pass <c>--no-dependencies</c>, so each referenced project is built by
    /// its own variant of the framework and configuration this build compiles against, or by
    /// its base build of that configuration when it has no variants.
    /// </summary>
    private static object[] DependencyBuildTargets(
        PluginOptions options,
        Dictionary<string, List<VariantDependency>> dependencies,
        string configuration) =>
        [.. dependencies.GetValueOrDefault(configuration, []).Select(dependency => new
        {
            projects = new[] { dependency.ProjectName },
            target = dependency.TargetFramework is null
                ? configuration == "debug" ? options.BuildTargetName : $"{options.BuildTargetName}:release"
                : VariantTargetName(options.BuildTargetName, "debug", configuration, dependency.TargetFramework)
        })];

    private static string[] NxOutputReferences(TargetOptions options) =>
        options.NxOutputs!.Keys
            .Select(key => $"{(key.StartsWith("exclude", StringComparison.Ordinal) ? "!" : "")}{{options.nxOutputs.{key}}}")
            .ToArray();

    /// <summary>
    /// A <c>--no-build</c> publish writes its file list into the build's obj output,
    /// so the dependency hash leaves out publish's own files, as the base publish does.
    /// </summary>
    private static object[] WithPublishDependencyOutputs(
        object[] inputs,
        EvaluatedProperties properties,
        string projectDirectory,
        string workspaceRoot,
        string? intermediatePath) =>
        [.. inputs.Select(input => input.GetType().GetProperty("dependentTasksOutputFiles") is null
            ? input
            : new
            {
                dependentTasksOutputFiles = GetPublishDependencyOutputsGlob(properties, projectDirectory, workspaceRoot, intermediatePath),
                transitive = true
            })];

    private static string BuildVariantName(string baseName, params string[] segments) =>
        $"{baseName}:{string.Join(":", segments.Select(segment => new string(segment.Trim().ToLowerInvariant()
            .Select(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '+' or '-' ? c : '-').ToArray())))}";

    private static bool TryAddVariant(Dictionary<string, Target> targets, string name, Target target)
    {
        if (targets.TryAdd(name, target))
        {
            return true;
        }
        Console.Error.WriteLine($"Warning: skipping variant target '{name}' because a target with that name already exists.");
        return false;
    }

    /// <summary>
    /// The framework build's directories, less the publish and RID directories inside them,
    /// which other builds own. A listed RID without RID targets is not evaluated, so its
    /// directories follow the SDK default of <c>&lt;output&gt;/&lt;rid&gt;</c>.
    /// </summary>
    private static string[] GetVariantBuildOutputs(
        FrameworkVariant variant,
        string configuration,
        string fileName,
        string projectDirectory,
        string workspaceRoot)
    {
        var properties = variant.Configurations[configuration];
        var output = ResolvePath(properties.OutDir ?? properties.OutputPath ?? "", projectDirectory, workspaceRoot);
        var intermediate = ResolvePath(properties.IntermediateOutputPath ?? "", projectDirectory, workspaceRoot);
        var unevaluated = RidVariantUtilities.ResolveRuntimeIdentifiers(properties)
            .Where(rid => variant.RidVariants.All(runtime => runtime.RuntimeIdentifier != rid))
            .SelectMany(rid => new[] { output, intermediate }.OfType<string>().Select(directory => $"{directory}/{rid}"));
        var owned = variant.RidVariants
            .Select(runtime => runtime.Configurations.GetValueOrDefault(configuration))
            .OfType<EvaluatedProperties>()
            .SelectMany(runtime => new[]
            {
                runtime.OutDir ?? runtime.OutputPath, runtime.IntermediateOutputPath, runtime.PublishDir
            })
            .Append(properties.PublishDir)
            .Select(path => ResolvePath(path ?? "", projectDirectory, workspaceRoot))
            .OfType<string>()
            .Concat(unevaluated)
            .Where(path => new[] { output, intermediate }.Any(directory =>
                directory is not null && path.StartsWith($"{directory}/", StringComparison.Ordinal)))
            .Distinct()
            .ToList();
        var exclusions = owned
            .Where(path => !owned.Any(other => path.StartsWith($"{other}/", StringComparison.Ordinal)))
            .Select(path => $"!{path}/**/*");
        return new[] { output is null ? null : $"{output}/**/*" }.OfType<string>()
            .Concat(GetIntermediateOutputs(intermediate))
            .Concat(exclusions)
            .Concat(GetOpenApiDocumentsOutputs(properties, fileName, projectDirectory, workspaceRoot, output, intermediate))
            .Distinct().ToArray();
    }

    private static TargetOptions CreateVariantOptions(
        string[] args,
        string[] outputs,
        string workspaceRoot,
        string projectDirectory) => new()
        {
            Cwd = "{projectRoot}",
            Args = args,
            NxArgs = string.Join(" ", args),
            ForwardAllArgs = false,
            NxOutputs = outputs.Select((output, index) => (output, index)).ToDictionary(
            pair => $"{(pair.output.StartsWith('!') ? "exclude" : "output")}{pair.index}",
            pair => pair.output.TrimStart('!').Replace("{projectRoot}", Path.GetRelativePath(workspaceRoot, projectDirectory).Replace('\\', '/'))
                .Replace("{workspaceRoot}/", ""))
        };
}
