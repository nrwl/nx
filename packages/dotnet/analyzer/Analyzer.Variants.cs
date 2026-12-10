using Microsoft.Build.Execution;
using Microsoft.Build.Graph;
using MsbuildAnalyzer.Models;
using MsbuildAnalyzer.Utilities;

namespace MsbuildAnalyzer;

public static partial class Analyzer
{
    private static List<FrameworkVariant>? CollectFrameworkVariants(
        List<ProjectGraphNode> nodes,
        string projectPath,
        string workspaceRoot,
        NxJsonConfig? nxJson,
        Dictionary<string, HashSet<string>> directoryFilesByDir,
        SortedSet<string> evaluationInputs,
        bool ridVariants,
        VariantEvaluator evaluator)
    {
        if (SelectVariantFrameworks(nodes, ridVariants) is not var (seed, frameworks))
        {
            return null;
        }

        var instances = frameworks.ToDictionary(tfm => tfm, tfm => new[] { "Debug", "Release" }.ToDictionary(
            configuration => configuration.ToLowerInvariant(),
            configuration => EvaluateVariant(seed, tfm, configuration, evaluator)));

        var allItemFiles = instances.Values.SelectMany(configs => configs.Values)
            .SelectMany(GetVariantItemFiles).ToHashSet(StringComparer.Ordinal);
        var variants = new List<FrameworkVariant>();
        foreach (var (tfm, configurations) in instances)
        {
            var externalItems = configurations.Values.SelectMany(GetVariantItemFiles)
                .Where(path => !ProjectUtilities.IsUnderDirectory(path, workspaceRoot)).Distinct().ToArray();
            if (externalItems.Length > 0)
            {
                Console.Error.WriteLine($"Warning: disabling cache for '{projectPath}' framework '{tfm}' because evaluated build items are outside the workspace: {string.Join(", ", externalItems)}");
            }
            variants.Add(new FrameworkVariant
            {
                TargetFramework = tfm,
                Configurations = configurations.ToDictionary(pair => pair.Key, pair => CollectProperties(pair.Value)),
                Cacheable = externalItems.Length == 0,
                ReferenceRoots = CollectVariantReferenceRoots(configurations.Values, projectPath, workspaceRoot),
                Inputs = CollectVariantInputs(configurations.Values, allItemFiles, projectPath, workspaceRoot, nxJson,
                    directoryFilesByDir, evaluationInputs)
            });
        }
        return variants;
    }

    /// <summary>
    /// The frameworks a project gets variants for, and the instance to evaluate them from.
    /// A single framework only needs evaluating when it fans out to RID variants.
    /// </summary>
    private static (ProjectInstance Seed, string[] Frameworks)? SelectVariantFrameworks(
        List<ProjectGraphNode> nodes,
        bool ridVariants)
    {
        var outer = nodes.FirstOrDefault(node =>
            !string.IsNullOrWhiteSpace(node.ProjectInstance.GetPropertyValue("TargetFrameworks")) &&
            string.IsNullOrWhiteSpace(node.ProjectInstance.GetPropertyValue("TargetFramework")));
        var seed = outer ?? nodes.First();

        var frameworks = (outer is null
                ? seed.ProjectInstance.GetPropertyValue("TargetFramework")
                : outer.ProjectInstance.GetPropertyValue("TargetFrameworks"))
            .Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToArray();

        if (frameworks.Length == 0 || (frameworks.Length == 1 && !(ridVariants &&
            HasRidVariants(nodes.FirstOrDefault(node =>
                node.ProjectInstance.GetPropertyValue("TargetFramework") == frameworks[0]) ?? seed))))
        {
            return null;
        }
        return (seed.ProjectInstance, frameworks);
    }

    /// <summary>
    /// Evaluates, in parallel, every variant the per-project pass will ask for. That pass
    /// then reads each one from the evaluator's cache, so it stays sequential and keeps its
    /// output order. An evaluation that fails here fails again, in place, during that pass.
    /// </summary>
    private static void EvaluateVariantsInParallel(
        IEnumerable<List<ProjectGraphNode>> projects,
        bool ridVariants,
        VariantEvaluator evaluator)
    {
        var parallelism = new ParallelOptions { MaxDegreeOfParallelism = Environment.ProcessorCount };
        var selections = projects.Select(OrderNodes)
            .Select(nodes => (Nodes: nodes, Selection: SelectVariantFrameworks(nodes, ridVariants)))
            .Where(project => project.Selection is not null)
            .Select(project => (project.Nodes, Seed: project.Selection!.Value.Seed, Frameworks: project.Selection.Value.Frameworks))
            .ToList();
        string[] configurations = ["Debug", "Release"];

        Parallel.ForEach(
            selections.SelectMany(project => project.Frameworks.SelectMany(tfm =>
                configurations.Select(configuration => (project.Seed, tfm, configuration)))),
            parallelism,
            request => TryEvaluate(() => EvaluateVariant(request.Seed, request.tfm, request.configuration, evaluator)));

        if (!ridVariants)
        {
            return;
        }
        Parallel.ForEach(
            selections.SelectMany(project => project.Frameworks.SelectMany(tfm =>
            {
                var evaluated = configurations.Select(configuration => TryEvaluate(() =>
                    EvaluateVariant(project.Seed, tfm, configuration, evaluator))).ToArray();
                if (evaluated.Any(instance => instance is null))
                {
                    return [];
                }
                var properties = evaluated.Select(instance => CollectProperties(instance!)).ToArray();
                if (!properties.All(configuration => configuration.IsExecutable) ||
                    ProjectUtilities.IsTestProject(properties[0], CollectPackageReferences(evaluated[0]!)))
                {
                    return [];
                }
                return RidVariantUtilities.ResolveRuntimeIdentifiers(properties[0]) is { Count: > 1 } rids
                    ? rids.SelectMany(rid => configurations.Select(configuration =>
                        (Seed: project.Nodes.First().ProjectInstance, tfm, configuration, rid)))
                    : [];
            })),
            parallelism,
            request => TryEvaluate(() =>
                EvaluateVariant(request.Seed, request.tfm, request.configuration, evaluator, request.rid)));
    }

    private static ProjectInstance? TryEvaluate(Func<ProjectInstance> evaluate)
    {
        try
        {
            return evaluate();
        }
        catch (Exception)
        {
            return null;
        }
    }

    private static bool HasRidVariants(ProjectGraphNode node)
    {
        var properties = CollectProperties(node.ProjectInstance);
        return properties.IsExecutable && RidVariantUtilities.ResolveRuntimeIdentifiers(properties).Count > 1;
    }

    private static List<string> CollectVariantReferenceRoots(
        IEnumerable<ProjectInstance> instances, string projectPath, string workspaceRoot) =>
        instances.SelectMany(instance => CollectProjectReferences(instance, projectPath, workspaceRoot, warnOnMissing: false))
            .Distinct().Order(StringComparer.Ordinal).ToList();

    private static ProjectInstance EvaluateVariant(
        ProjectInstance seed,
        string tfm,
        string configuration,
        VariantEvaluator evaluator,
        string? runtimeIdentifier = null)
    {
        var globals = new Dictionary<string, string>(seed.GlobalProperties, StringComparer.OrdinalIgnoreCase)
        {
            ["TargetFramework"] = tfm,
            ["Configuration"] = configuration
        };
        globals.Remove("EnableDefaultEmbeddedResourceItems");
        globals.Remove("EnableDefaultNoneItems");
        globals.Remove("EnableDefaultContentItems");
        if (runtimeIdentifier is not null)
        {
            globals["RuntimeIdentifier"] = runtimeIdentifier;
        }
        return evaluator.Load(seed.FullPath, globals);
    }

    private static object[] CollectVariantInputs(
        IEnumerable<ProjectInstance> configurations,
        IEnumerable<string> allItemFiles,
        string projectPath,
        string workspaceRoot,
        NxJsonConfig? nxJson,
        Dictionary<string, HashSet<string>> directoryFilesByDir,
        SortedSet<string> evaluationInputs)
    {
        var projectDirectory = Path.GetDirectoryName(projectPath)!;
        var productionInput = nxJson?.NamedInputs?.ContainsKey("production") == true ? "production" : "default";
        var activeFiles = configurations.SelectMany(GetVariantItemFiles).ToHashSet(StringComparer.Ordinal);
        var imports = configurations.SelectMany(instance =>
            {
                var extensions = Path.Combine(projectDirectory, CollectProperties(instance).ProjectExtensionsPath);
                return instance.ImportPaths.Where(path => !ProjectUtilities.IsUnderDirectory(path, extensions));
            })
            .ToArray();
        evaluationInputs.UnionWith(ProjectUtilities.GetWorkspaceRelativePaths(workspaceRoot, imports));
        var sharedInputs = ProjectUtilities.GetDirectoryBuildInputs(projectPath, workspaceRoot, directoryFilesByDir)
            .Concat(ProjectUtilities.GetWorkspaceRelativePaths(workspaceRoot, imports.Append(projectPath))
                .Select(path => $"{{workspaceRoot}}/{path}"))
            .Concat(ProjectUtilities.GetSharedInputs(projectDirectory, workspaceRoot, imports.Concat(activeFiles)));
        var inactiveFiles = ProjectUtilities.GetWorkspaceRelativePaths(workspaceRoot,
            allItemFiles.Except(activeFiles).Where(path => ProjectUtilities.IsUnderDirectory(path, projectDirectory)));
        return
        [
            productionInput,
            $"^{productionInput}",
            .. inactiveFiles.Select(path =>
                $"!{{projectRoot}}/{Path.GetRelativePath(projectDirectory, Path.Combine(workspaceRoot, path)).Replace('\\', '/')}"),
            .. sharedInputs.Distinct().Order(StringComparer.Ordinal),
            new { workingDirectory = "absolute" },
            new { dependentTasksOutputFiles = "**/*" },
            new { env = "NUGET_PACKAGES" }
        ];
    }

    private static IEnumerable<string> GetVariantItemFiles(ProjectInstance instance) =>
        LinkedItemTypes.SelectMany(instance.GetItems)
            .Concat(instance.GetItems("None").Where(item =>
                new[] { "CopyToOutputDirectory", "CopyToPublishDirectory" }.Any(metadata =>
                {
                    var copy = item.GetMetadataValue(metadata);
                    return !string.IsNullOrEmpty(copy) && !copy.Equals("Never", StringComparison.OrdinalIgnoreCase);
                })))
            .Select(item => item.GetMetadataValue("FullPath"))
            .Where(path => !string.IsNullOrWhiteSpace(path))
            .Select(Path.GetFullPath);
}
