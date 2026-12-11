using MsbuildAnalyzer.Models;

namespace MsbuildAnalyzer.Utilities;

public static partial class TargetBuilder
{
    private const string RidPublishDirectoryVariable = "NX_DOTNET_PUBLISH_DIRECTORY";

    private static Dictionary<string, List<string>> AddRidVariantTargets(
        Dictionary<string, Target> targets,
        string fileName,
        List<FrameworkVariant> variants,
        string projectDirectory,
        string workspaceRoot,
        PluginOptions options)
    {
        var groups = new Dictionary<string, List<string>>();
        if (!options.TfmVariants || !options.RidVariants)
        {
            return groups;
        }

        var layouts = variants.SelectMany(variant => variant.RidVariants.SelectMany(runtime =>
            runtime.Configurations.Select(pair => new RidLayout(
                variant.TargetFramework, runtime.RuntimeIdentifier, pair.Key,
                ResolvePath(pair.Value.OutDir ?? pair.Value.OutputPath ?? "", projectDirectory, workspaceRoot),
                ResolvePath(pair.Value.IntermediateOutputPath ?? "", projectDirectory, workspaceRoot),
                ResolvePath(pair.Value.PublishDir ?? "", projectDirectory, workspaceRoot))))).ToList();
        var basePaths = variants.SelectMany(variant => variant.Configurations.Values).SelectMany(properties => new[]
            {
                ResolvePath(properties.OutDir ?? properties.OutputPath ?? "", projectDirectory, workspaceRoot),
                ResolvePath(properties.IntermediateOutputPath ?? "", projectDirectory, workspaceRoot),
                ResolvePath(properties.PublishDir ?? "", projectDirectory, workspaceRoot)
            }).OfType<string>().Distinct().ToList();
        var builds = new List<string>();
        var publishes = new List<string>();
        foreach (var variant in variants)
        {
            if (!variant.Properties.IsExecutable)
            {
                continue;
            }

            foreach (var runtime in variant.RidVariants)
            {
                var rid = runtime.RuntimeIdentifier;
                var configurations = new Dictionary<string, TargetOptions>();
                var publishConfigurations = new Dictionary<string, TargetOptions>();
                foreach (var (configuration, properties) in runtime.Configurations)
                {
                    if (!properties.IsExecutable)
                    {
                        Console.Error.WriteLine(
                            $"Warning: skipping RID variants for '{variant.TargetFramework}'/'{rid}' " +
                            $"because OutputType is not executable in {configuration}.");
                        configurations.Clear();
                        break;
                    }

                    var layout = layouts.First(entry => entry.Framework == variant.TargetFramework
                        && entry.Runtime == rid && entry.Configuration == configuration);
                    var conflict = FindRidLayoutConflict(layout, layouts, basePaths);
                    if (conflict is not null)
                    {
                        Console.Error.WriteLine(
                            $"Warning: skipping RID variants for '{variant.TargetFramework}'/'{rid}' " +
                            $"because {conflict}.");
                        configurations.Clear();
                        break;
                    }
                    var (binPath, objPath, publishPath) = (layout.Bin!, layout.Obj!, layout.Publish!);

                    var documents = GetOpenApiDocumentsDirectory(properties, projectDirectory, workspaceRoot);
                    if (!string.IsNullOrEmpty(properties.OpenApiDocumentsDirectory)
                        && (documents is null
                            || !new[] { binPath, objPath }.Any(path => IsSameOrUnder(documents, path))
                            || IsSameOrUnder(documents, publishPath)))
                    {
                        Console.Error.WriteLine(
                            $"Warning: skipping RID variants for '{variant.TargetFramework}'/'{rid}' " +
                            "because OpenApiDocumentsDirectory is outside the scoped build outputs.");
                        configurations.Clear();
                        break;
                    }

                    string[] args =
                    [
                        "--no-restore", "--framework", variant.TargetFramework,
                        "--runtime", rid, "--configuration", properties.Configuration!
                    ];
                    string[] outputs =
                    [
                        $"{binPath}/**/*",
                        .. IsSameOrUnder(publishPath, binPath) ? new[] { $"!{publishPath}/**/*" } : [],
                        .. GetIntermediateOutputs(objPath)
                    ];
                    configurations[configuration] = CreateVariantOptions(
                        ["--no-restore", "--no-dependencies", .. args[1..]], outputs, workspaceRoot, projectDirectory);
                    publishConfigurations[configuration] = CreateVariantOptions(
                        ["--no-build", .. args],
                        [$"{publishPath}/**/*", .. GetIntermediateOutputs(objPath)],
                        workspaceRoot, projectDirectory) with
                    {
                        Env = new()
                        {
                            [RidPublishDirectoryVariable] = Path.GetRelativePath(projectDirectory,
                                Path.GetFullPath(Path.Combine(projectDirectory, properties.PublishDir!))).Replace('\\', '/').TrimEnd('/')
                        }
                    };
                }

                if (!configurations.ContainsKey("debug") || !configurations.ContainsKey("release"))
                {
                    continue;
                }

                var taken = configurations.Keys
                    .SelectMany(configuration => new[]
                    {
                        VariantTargetName(options.BuildTargetName, "debug", configuration, variant.TargetFramework, rid),
                        VariantTargetName(options.PublishTargetName, "release", configuration, variant.TargetFramework, rid)
                    })
                    .FirstOrDefault(targets.ContainsKey);
                if (taken is not null)
                {
                    Console.Error.WriteLine(
                        $"Warning: skipping RID variants for '{variant.TargetFramework}'/'{rid}' because a target named '{taken}' already exists.");
                    continue;
                }

                foreach (var configuration in configurations.Keys)
                {
                    var properties = runtime.Configurations[configuration];
                    var buildName = VariantTargetName(options.BuildTargetName, "debug", configuration, variant.TargetFramework, rid);
                    var publishName = VariantTargetName(options.PublishTargetName, "release", configuration, variant.TargetFramework, rid);
                    if (!TryAddVariant(targets, buildName, CreateRidTarget(
                        "build", variant, runtime, options.BuildTargetName, configuration, properties,
                        configurations[configuration], runtime.Inputs, fileName) with
                    {
                        DependsOn = DependencyBuildTargets(options, runtime.Dependencies, configuration)
                    }))
                    {
                        continue;
                    }
                    builds.Add(buildName);

                    var obj = ResolvePath(properties.IntermediateOutputPath ?? "", projectDirectory, workspaceRoot);
                    var publish = CreateRidTarget(
                        "publish", variant, runtime, options.PublishTargetName, configuration, properties,
                        publishConfigurations[configuration],
                        WithPublishDependencyOutputs(runtime.Inputs, properties, projectDirectory, workspaceRoot, obj),
                        fileName) with
                    {
                        DependsOn = [buildName]
                    };
                    if (TryAddVariant(targets, publishName, publish))
                    {
                        publishes.Add(publishName);
                    }
                }
            }
        }

        if (builds.Count > 0)
        {
            groups[$"{options.BuildTargetName} (RID)"] = builds;
        }
        if (publishes.Count > 0)
        {
            groups[$"{options.PublishTargetName} (RID)"] = publishes;
        }
        return groups;
    }

    private static Target CreateRidTarget(
        string command,
        FrameworkVariant variant,
        RidVariant runtime,
        string baseTarget,
        string configuration,
        EvaluatedProperties properties,
        TargetOptions options,
        object[] inputs,
        string fileName) => new()
        {
            Command = command == "publish"
                ? $"node -e \"require('node:fs').rmSync(process.env.{RidPublishDirectoryVariable}, {{recursive:true,force:true}})\" && dotnet publish {{args.nxArgs}}"
                : "dotnet build {args.nxArgs}",
            Options = options,
            Cache = variant.Cacheable && runtime.Cacheable,
            Parallelism = command == "publish" ? null : false,
            Inputs = inputs,
            Outputs = NxOutputReferences(options),
            Metadata = new TargetMetadata
            {
                Description = $"{(command == "build" ? "Build" : "Publish")} the {variant.TargetFramework} target framework for {runtime.RuntimeIdentifier} in {properties.Configuration}",
                Technologies = ProjectUtilities.GetTechnologies(fileName),
                VariantOf = baseTarget,
                TargetFramework = variant.TargetFramework,
                RuntimeIdentifier = runtime.RuntimeIdentifier,
                Configuration = configuration
            }
        };

    private sealed record RidLayout(string Framework, string Runtime, string Configuration, string? Bin, string? Obj, string? Publish)
    {
        public string?[] Paths => [Bin, Obj, Publish];
    }

    /// <summary>
    /// A RID variant owns the output, intermediate and publish directories MSBuild evaluates
    /// for its runtime. They may sit inside the build without a RID, as in the default layout,
    /// but must not be or contain one of its directories, and must not touch another
    /// runtime's or configuration's. Publish clears its directory first, so that directory
    /// must not be or contain the variant's own output or intermediate directory.
    /// </summary>
    private static string? FindRidLayoutConflict(RidLayout layout, List<RidLayout> layouts, List<string> basePaths)
    {
        if (layout.Paths.Any(path => path is null))
        {
            return $"an evaluated {layout.Configuration} output, intermediate or publish directory is outside the workspace";
        }

        if (IsSameOrUnder(layout.Bin!, layout.Publish!) || IsSameOrUnder(layout.Obj!, layout.Publish!))
        {
            return $"its evaluated {layout.Configuration} publish directory is or contains its output or intermediate directory";
        }

        var other = layouts.FirstOrDefault(entry => entry != layout && entry.Paths.OfType<string>().Any(path =>
            layout.Paths.Any(own => IsSameOrUnder(own!, path) || IsSameOrUnder(path, own!))));
        if (other is not null)
        {
            return $"its evaluated {layout.Configuration} directories overlap those of '{other.Framework}'/'{other.Runtime}' in {other.Configuration}";
        }

        return layout.Paths.Any(own => basePaths.Any(path => IsSameOrUnder(path, own!)))
            ? $"its evaluated {layout.Configuration} directories are or contain those of the build without a runtime identifier"
            : null;
    }

    private static bool IsSameOrUnder(string path, string directory) =>
        path == directory || path.StartsWith($"{directory}/", StringComparison.Ordinal);
}
