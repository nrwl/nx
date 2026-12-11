using Microsoft.Build.Execution;
using Microsoft.Build.Graph;
using MsbuildAnalyzer.Models;
using MsbuildAnalyzer.Utilities;

namespace MsbuildAnalyzer;

public static partial class Analyzer
{
    private static List<FrameworkVariant> CollectRidVariants(
        List<ProjectGraphNode> nodes,
        List<FrameworkVariant> frameworks,
        string projectPath,
        string workspaceRoot,
        NxJsonConfig? nxJson,
        Dictionary<string, HashSet<string>> directoryFilesByDir,
        SortedSet<string> evaluationInputs,
        VariantEvaluator evaluator,
        IReadOnlyDictionary<string, List<ProjectGraphNode>> nodesByPath,
        VariantPlan plan)
    {
        var seed = nodes.First().ProjectInstance;
        var evaluated = new Dictionary<string, Dictionary<string, Dictionary<string, ProjectInstance>>>();
        foreach (var framework in frameworks)
        {
            if (!framework.Configurations.Values.Any(properties => properties.IsExecutable))
            {
                continue;
            }
            if (!framework.Configurations.Values.All(properties => properties.IsExecutable))
            {
                Console.Error.WriteLine(
                    $"Warning: skipping RID variants for '{framework.TargetFramework}' " +
                    "because OutputType is not executable in both Debug and Release.");
                continue;
            }
            var rids = RidVariantUtilities.ResolveRuntimeIdentifiers(framework.Properties);
            if (rids.Count < 2)
            {
                continue;
            }
            var runtimes = new Dictionary<string, Dictionary<string, ProjectInstance>>();
            foreach (var rid in rids)
            {
                runtimes[rid] = framework.Configurations.ToDictionary(
                    pair => pair.Key,
                    pair => EvaluateVariant(
                        seed, framework.TargetFramework, pair.Value.Configuration!, evaluator, rid));
            }
            var ridSpecific = FindRidSpecificReference(runtimes.Values.SelectMany(pair => pair.Values), nodesByPath);
            if (ridSpecific is not null)
            {
                Console.Error.WriteLine(
                    $"Warning: skipping RID variants for '{framework.TargetFramework}' because the referenced project " +
                    $"'{Path.GetRelativePath(workspaceRoot, ridSpecific)}' is not RID-agnostic, so its build output does not cover a RID build.");
                continue;
            }
            evaluated[framework.TargetFramework] = runtimes;
        }

        if (evaluated.Count == 0)
        {
            return frameworks;
        }

        var selection = plan.Selections[projectPath];
        var allItemFiles = selection.Frameworks
            .SelectMany(tfm => new[] { "Debug", "Release" }.Select(configuration =>
                EvaluateVariant(selection.Seed, tfm, configuration, evaluator)))
            .SelectMany(GetVariantItemFiles)
            .Concat(evaluated.Values.SelectMany(runtimes => runtimes.Values).SelectMany(configurations => configurations.Values)
                .SelectMany(GetVariantItemFiles))
            .ToHashSet(StringComparer.Ordinal);
        return frameworks.Select(framework =>
        {
            if (!evaluated.TryGetValue(framework.TargetFramework, out var runtimes))
            {
                return framework;
            }
            return framework with
            {
                RidVariants = runtimes.SelectMany(runtime =>
                {
                    var dependencies = ResolveVariantDependencies(runtime.Value, framework.TargetFramework, plan, out var unresolved);
                    if (unresolved is not null)
                    {
                        Console.Error.WriteLine(
                            $"Warning: skipping RID variant '{runtime.Key}' of '{projectPath}' framework '{framework.TargetFramework}' " +
                            $"because the referenced project '{unresolved}' has no framework compatible with it.");
                        return Array.Empty<RidVariant>();
                    }
                    var instances = runtime.Value.Values.ToArray();
                    var externalItems = instances.SelectMany(GetVariantItemFiles)
                        .Where(path => !ProjectUtilities.IsUnderDirectory(path, workspaceRoot)).Distinct().ToArray();
                    if (externalItems.Length > 0)
                    {
                        Console.Error.WriteLine(
                            $"Warning: disabling cache for '{projectPath}' framework '{framework.TargetFramework}' RID '{runtime.Key}' " +
                            $"because evaluated build items are outside the workspace: {string.Join(", ", externalItems)}");
                    }
                    return new[]
                    {
                        new RidVariant
                        {
                            RuntimeIdentifier = runtime.Key,
                            Dependencies = dependencies,
                            Configurations = runtime.Value.ToDictionary(
                                pair => pair.Key, pair => CollectProperties(pair.Value)),
                            Cacheable = externalItems.Length == 0 && framework.Cacheable,
                            ReferenceRoots = CollectVariantReferenceRoots(instances, projectPath, workspaceRoot),
                            Inputs = CollectVariantInputs(instances, allItemFiles, projectPath, workspaceRoot, nxJson,
                                directoryFilesByDir, evaluationInputs)
                        }
                    };
                }).ToList()
            };
        }).ToList();
    }

    /// <summary>
    /// RID builds pass <c>--no-dependencies</c>, and a reference's base build has no RID output,
    /// so a reference that is not RID-agnostic cannot be built against.
    /// </summary>
    private static string? FindRidSpecificReference(
        IEnumerable<ProjectInstance> instances,
        IReadOnlyDictionary<string, List<ProjectGraphNode>> nodesByPath) =>
        instances.SelectMany(instance => instance.GetItems("ProjectReference"))
            .Select(item => item.GetMetadataValue("FullPath"))
            .Distinct(StringComparer.Ordinal)
            .FirstOrDefault(path => nodesByPath.TryGetValue(path, out var referenced) && referenced.Any(node =>
                node.ProjectInstance.GetPropertyValue("IsRidAgnostic").Equals("false", StringComparison.OrdinalIgnoreCase)));
}
