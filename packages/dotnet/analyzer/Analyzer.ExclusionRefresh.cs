using Microsoft.Build.Execution;
using MsbuildAnalyzer.Models;

namespace MsbuildAnalyzer;

public static partial class Analyzer
{
    /// <summary>
    /// Recomputes the variant exclusions of projects whose source paths changed. A project's
    /// exclusions depend only on its own variant evaluations, so no project graph is built.
    /// </summary>
    public static ExclusionRefreshResult RefreshExclusions(List<ExclusionRequest> requests, string workspaceRoot)
    {
        using var evaluator = new VariantEvaluator();
        var exclusions = new Dictionary<string, Dictionary<string, List<string>>>();
        foreach (var request in requests)
        {
            var projectPath = Path.GetFullPath(Path.Combine(workspaceRoot, request.ProjectFile));
            try
            {
                exclusions[request.ProjectFile] = RefreshProjectExclusions(projectPath, request.Runtimes, workspaceRoot, evaluator);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"Error refreshing exclusions for {projectPath}: {ex.Message}");
            }
        }
        return new ExclusionRefreshResult { Exclusions = exclusions };
    }

    private static Dictionary<string, List<string>> RefreshProjectExclusions(
        string projectPath,
        Dictionary<string, List<string>> runtimes,
        string workspaceRoot,
        VariantEvaluator evaluator)
    {
        var seed = evaluator.Load(projectPath, GraphGlobalProperties);
        var outer = !string.IsNullOrWhiteSpace(seed.GetPropertyValue("TargetFrameworks")) &&
            string.IsNullOrWhiteSpace(seed.GetPropertyValue("TargetFramework"));
        var frameworks = SplitFrameworks(seed.GetPropertyValue(outer ? "TargetFrameworks" : "TargetFramework"));

        string[] configurations = ["Debug", "Release"];
        ProjectInstance[] Evaluate(string tfm, string? rid) =>
            configurations.Select(configuration => EvaluateVariant(seed, tfm, configuration, evaluator, rid)).ToArray();
        var frameworkInstances = frameworks.ToDictionary(tfm => tfm, tfm => Evaluate(tfm, null));
        var runtimeInstances = runtimes
            .SelectMany(pair => pair.Value.Select(rid => (Key: $"{pair.Key}|{rid}", Instances: Evaluate(pair.Key, rid))))
            .ToList();

        var frameworkItems = frameworkInstances.Values.SelectMany(instances => instances)
            .SelectMany(GetVariantItemFiles).ToHashSet(StringComparer.Ordinal);
        var allItems = frameworkItems
            .Concat(runtimeInstances.SelectMany(runtime => runtime.Instances).SelectMany(GetVariantItemFiles))
            .ToHashSet(StringComparer.Ordinal);
        var projectDirectory = Path.GetDirectoryName(projectPath)!;
        List<string> Exclusions(ProjectInstance[] instances, IEnumerable<string> items) =>
            VariantExclusions(instances.SelectMany(GetVariantItemFiles).ToHashSet(StringComparer.Ordinal), items,
                projectDirectory, workspaceRoot).ToList();

        var result = frameworkInstances.ToDictionary(pair => pair.Key, pair => Exclusions(pair.Value, frameworkItems));
        foreach (var (key, instances) in runtimeInstances)
        {
            result[key] = Exclusions(instances, allItems);
        }
        return result;
    }
}
