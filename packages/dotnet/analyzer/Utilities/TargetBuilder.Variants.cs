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
        string projectDirectory,
        string workspaceRoot,
        PluginOptions options)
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
            var referenceOutsideWorkspace = variant.References.Values.SelectMany(references => references)
                .Any(reference =>
                {
                    var directory = Path.GetDirectoryName(reference.ProjectFile)!;
                    return ResolvePath(reference.Properties.OutDir ?? reference.Properties.OutputPath ?? "", directory, workspaceRoot) is null ||
                        ResolvePath(reference.Properties.IntermediateOutputPath ?? "", directory, workspaceRoot) is null ||
                        (!string.IsNullOrEmpty(reference.Properties.OpenApiDocumentsDirectory) &&
                            ResolvePath(reference.Properties.OpenApiDocumentsDirectory, directory, workspaceRoot) is null);
                });
            var outputConflict = referenceOutsideWorkspace || ownPaths.Any(path => path is null) || frameworkVariants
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
            var configurations = variant.Configurations.ToDictionary(pair => pair.Key, pair =>
            {
                var outputs = GetVariantBuildOutputs(pair.Value, fileName, projectDirectory, workspaceRoot)
                    .Concat(variant.References.GetValueOrDefault(pair.Key, []).SelectMany(reference =>
                        GetVariantBuildOutputs(reference.Properties, Path.GetFileName(reference.ProjectFile),
                            Path.GetDirectoryName(reference.ProjectFile)!, workspaceRoot)
                            .Select(path => path.Replace("{projectRoot}",
                                $"{{workspaceRoot}}/{Path.GetRelativePath(workspaceRoot, Path.GetDirectoryName(reference.ProjectFile)!).Replace('\\', '/')}"))))
                    .Distinct().ToArray();
                return new TargetConfiguration
                {
                    Args = ["--no-restore", "--framework", variant.TargetFramework, "--configuration", pair.Value.Configuration!],
                    NxArgs = $"--no-restore --framework {variant.TargetFramework} --configuration {pair.Value.Configuration}",
                    NxOutputs = CreateVariantOptions([], outputs, workspaceRoot, projectDirectory).NxOutputs
                };
            });
            if (TryAddVariant(targets, name, new Target
            {
                Command = "dotnet build {args.nxArgs}",
                DefaultConfiguration = "debug",
                Parallelism = false,
                Options = new TargetOptions { Cwd = "{projectRoot}", ForwardAllArgs = false },
                Configurations = configurations,
                Cache = variant.Cacheable && !outputConflict,
                Inputs = variant.Inputs,
                Outputs = configurations.Values.SelectMany(configuration => configuration.NxOutputs!.Keys)
                    .Distinct().Select(key => $"{(key.StartsWith("exclude") ? "!" : "")}{{options.nxOutputs.{key}}}").ToArray(),
                Metadata = new TargetMetadata
                {
                    Description = $"Build the {variant.TargetFramework} target framework",
                    Technologies = ProjectUtilities.GetTechnologies(fileName),
                    TargetFramework = variant.TargetFramework,
                    VariantOf = options.BuildTargetName
                }
            }))
            {
                leaves.Add(name);
            }
        }

        var groups = new Dictionary<string, List<string>>
        {
            ["Build"] = [options.BuildTargetName, $"{options.BuildTargetName}:release", .. leaves]
        };

        if (isTest && targets.ContainsKey(options.TestTargetName))
        {
            var tests = AddFrameworkTestTargets(targets, projectName, fileName, frameworkVariants, projectDirectory, workspaceRoot, options);
            groups["Test"] = [options.TestTargetName, .. tests];
        }

        if (targets.ContainsKey(options.PublishTargetName))
        {
            var publishes = AddFrameworkPublishTargets(targets, fileName, frameworkVariants, projectDirectory, workspaceRoot, options);
            groups["Publish"] = [options.PublishTargetName, .. publishes];
        }

        return groups;
    }

    /// <summary>
    /// One <c>test:&lt;tfm&gt;</c> per framework, run against the matching <c>build:&lt;tfm&gt;</c>.
    /// Each writes its own results directory so restoring one leaf from cache leaves
    /// the others' results alone.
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
            var buildName = BuildVariantName(options.BuildTargetName, variant.TargetFramework);
            if (!targets.ContainsKey(buildName))
            {
                continue;
            }

            var resultsDirectory = GetTestResultsDirectory(variant.Properties, projectName, projectDirectory, workspaceRoot);
            if (resultsDirectory is null)
            {
                Console.Error.WriteLine($"Warning: skipping '{options.TestTargetName}' variant for '{variant.TargetFramework}' because its test results directory is outside the workspace.");
                continue;
            }
            var frameworkResults = $"{resultsDirectory}/{variant.TargetFramework}";
            var resultsArgument = frameworkResults
                .Replace("{projectRoot}", ".")
                .Replace("{workspaceRoot}", Path.GetRelativePath(projectDirectory, workspaceRoot).Replace('\\', '/'));

            var configurations = variant.Configurations.ToDictionary(pair => pair.Key, pair => new TargetConfiguration
            {
                Args =
                [
                    "--no-build", "--no-restore", "--framework", variant.TargetFramework,
                    "--configuration", pair.Value.Configuration!, "--results-directory", resultsArgument
                ]
            });

            // The variant inputs name the production input first; tests hash the full default set.
            object[] inputs = [.. variant.Inputs.Select(input => input switch
            {
                "production" => "default",
                "^production" => "^default",
                _ => input
            })];

            if (TryAddVariant(targets, BuildVariantName(options.TestTargetName, variant.TargetFramework), new Target
            {
                Command = "dotnet test",
                DefaultConfiguration = "debug",
                Options = new TargetOptions { Cwd = "{projectRoot}" },
                Configurations = configurations,
                DependsOn = [buildName],
                Cache = targets[buildName].Cache,
                Inputs = inputs,
                Outputs = [frameworkResults],
                Metadata = new TargetMetadata
                {
                    Description = $"Test the {variant.TargetFramework} target framework",
                    Technologies = ProjectUtilities.GetTechnologies(fileName),
                    TargetFramework = variant.TargetFramework,
                    VariantOf = options.TestTargetName
                }
            }))
            {
                leaves.Add(BuildVariantName(options.TestTargetName, variant.TargetFramework));
            }
        }
        return leaves;
    }

    /// <summary>
    /// One <c>publish:&lt;tfm&gt;</c> per framework. <c>dotnet publish</c> refuses a
    /// multi-targeted project without <c>--framework</c>, so the base publish target
    /// becomes an aggregate over these. Each leaf builds as it publishes: Nx resolves
    /// a same-project dependency at its own default configuration, so a Release
    /// publish cannot rely on a separate framework build having run in Release.
    /// </summary>
    private static List<string> AddFrameworkPublishTargets(
        Dictionary<string, Target> targets,
        string fileName,
        List<FrameworkVariant> frameworkVariants,
        string projectDirectory,
        string workspaceRoot,
        PluginOptions options)
    {
        var leaves = new List<string>();
        foreach (var variant in frameworkVariants)
        {
            var configurations = new Dictionary<string, TargetConfiguration>();
            foreach (var (configuration, properties) in variant.Configurations)
            {
                var publishDir = string.IsNullOrEmpty(properties.PublishDir)
                    ? null
                    : ResolvePath(properties.PublishDir, projectDirectory, workspaceRoot);
                var intermediate = ResolvePath(properties.IntermediateOutputPath ?? "", projectDirectory, workspaceRoot);
                if (publishDir is null || intermediate is null)
                {
                    configurations.Clear();
                    break;
                }
                string[] args = ["--no-restore", "--framework", variant.TargetFramework, "--configuration", properties.Configuration!];
                configurations[configuration] = new TargetConfiguration
                {
                    Args = args,
                    NxArgs = string.Join(" ", args),
                    NxOutputs = CreateVariantOptions([], [publishDir, .. GetIntermediateOutputs(intermediate)], workspaceRoot, projectDirectory).NxOutputs
                };
            }

            var name = BuildVariantName(options.PublishTargetName, variant.TargetFramework);
            if (configurations.Count == 0)
            {
                Console.Error.WriteLine($"Warning: skipping '{name}' because its evaluated publish or intermediate directory is outside the workspace.");
                continue;
            }

            if (TryAddVariant(targets, name, new Target
            {
                Command = "dotnet publish {args.nxArgs}",
                DefaultConfiguration = "release",
                Parallelism = false,
                Options = new TargetOptions { Cwd = "{projectRoot}", ForwardAllArgs = false },
                Configurations = configurations,
                // The framework build leaf already disables caching when its outputs overlap another framework's.
                Cache = targets.TryGetValue(BuildVariantName(options.BuildTargetName, variant.TargetFramework), out var build)
                    && build.Cache == true,
                Inputs = variant.Inputs,
                Outputs = configurations.Values.SelectMany(configuration => configuration.NxOutputs!.Keys)
                    .Distinct().Select(key => $"{(key.StartsWith("exclude") ? "!" : "")}{{options.nxOutputs.{key}}}").ToArray(),
                Metadata = new TargetMetadata
                {
                    Description = $"Publish the {variant.TargetFramework} target framework",
                    Technologies = ProjectUtilities.GetTechnologies(fileName),
                    TargetFramework = variant.TargetFramework,
                    VariantOf = options.PublishTargetName
                }
            }))
            {
                leaves.Add(name);
            }
        }

        if (leaves.Count > 0)
        {
            targets[options.PublishTargetName] = new Target
            {
                Executor = "nx:noop",
                Cache = false,
                DefaultConfiguration = "release",
                Configurations = new() { ["debug"] = new(), ["release"] = new() },
                DependsOn = leaves.ToArray(),
                Outputs = [],
                Metadata = targets[options.PublishTargetName].Metadata! with
                {
                    Description = "Publish every target framework"
                }
            };
        }
        return leaves;
    }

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

    private static string[] GetVariantBuildOutputs(
        EvaluatedProperties properties,
        string fileName,
        string projectDirectory,
        string workspaceRoot)
    {
        var output = ResolvePath(properties.OutDir ?? properties.OutputPath ?? "", projectDirectory, workspaceRoot);
        var intermediate = ResolvePath(properties.IntermediateOutputPath ?? "", projectDirectory, workspaceRoot);
        var runtimes = (properties.Get("RuntimeIdentifiers") ?? properties.Get("RuntimeIdentifier") ?? "")
            .Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries);
        var runtimeExclusions = runtimes.SelectMany(runtime =>
            new[] { output, intermediate }.Where(path => path is not null)
                .Select(path => $"!{path}/{runtime}/**/*"));
        return new[] { output is null ? null : $"{output}/**/*" }.Where(path => path is not null).Select(path => path!)
            .Concat(GetIntermediateOutputs(intermediate))
            .Concat(output is null ? [] : new[] { $"!{output}/**/publish/**/*" })
            .Concat(runtimeExclusions)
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
