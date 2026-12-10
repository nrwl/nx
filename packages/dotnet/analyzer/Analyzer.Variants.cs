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
        var outer = nodes.FirstOrDefault(node =>
            !string.IsNullOrWhiteSpace(node.ProjectInstance.GetPropertyValue("TargetFrameworks")) &&
            string.IsNullOrWhiteSpace(node.ProjectInstance.GetPropertyValue("TargetFramework")));
        var seed = outer ?? nodes.First();

        var frameworks = (outer is null
                ? seed.ProjectInstance.GetPropertyValue("TargetFramework")
                : outer.ProjectInstance.GetPropertyValue("TargetFrameworks"))
            .Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToArray();

        // A single framework only needs evaluating when it fans out to RID variants.
        if (frameworks.Length == 0 || (frameworks.Length == 1 && !(ridVariants &&
            HasRidVariants(nodes.FirstOrDefault(node =>
                node.ProjectInstance.GetPropertyValue("TargetFramework") == frameworks[0]) ?? seed))))
        {
            return null;
        }

        var instances = frameworks.ToDictionary(tfm => tfm, tfm => new[] { "Debug", "Release" }.ToDictionary(
            configuration => configuration.ToLowerInvariant(),
            configuration => EvaluateVariant(seed.ProjectInstance, tfm, configuration, evaluator)));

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
