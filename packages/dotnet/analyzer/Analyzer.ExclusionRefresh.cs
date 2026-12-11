using System.Reflection;
using System.Security.Cryptography;
using System.Text;
using Microsoft.Build.Execution;
using MsbuildAnalyzer.Models;
using MsbuildAnalyzer.Utilities;

namespace MsbuildAnalyzer;

public static partial class Analyzer
{
    private static readonly PropertyInfo[] ModeledProperties = typeof(EvaluatedProperties)
        .GetProperties(BindingFlags.Public | BindingFlags.Instance)
        .OrderBy(property => property.Name, StringComparer.Ordinal)
        .ToArray();

    /// <summary>
    /// Re-evaluates projects whose source paths changed. A project's exclusions depend only
    /// on its own variant evaluations, so no project graph is built. The fingerprints let
    /// the caller confirm nothing else its targets were built from changed.
    /// </summary>
    public static ExclusionRefreshResult RefreshExclusions(List<ExclusionRequest> requests, string workspaceRoot)
    {
        using var evaluator = new VariantEvaluator();
        var exclusions = new Dictionary<string, Dictionary<string, List<string>>>();
        var fingerprints = new Dictionary<string, Dictionary<string, string>>();
        foreach (var request in requests)
        {
            var projectPath = Path.GetFullPath(Path.Combine(workspaceRoot, request.ProjectFile));
            try
            {
                var seed = evaluator.Load(projectPath, GraphGlobalProperties);
                var outer = !string.IsNullOrWhiteSpace(seed.GetPropertyValue("TargetFrameworks")) &&
                    string.IsNullOrWhiteSpace(seed.GetPropertyValue("TargetFramework"));
                var frameworks = SplitFrameworks(seed.GetPropertyValue(outer ? "TargetFrameworks" : "TargetFramework"));
                var facts = EvaluateVariantFacts(seed, frameworks, request.Runtimes, projectPath, workspaceRoot, evaluator);
                exclusions[request.ProjectFile] = facts.Exclusions;
                fingerprints[request.ProjectFile] = facts.Fingerprints;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"Error refreshing exclusions for {projectPath}: {ex.Message}");
            }
        }
        return new ExclusionRefreshResult { Exclusions = exclusions, Fingerprints = fingerprints };
    }

    /// <summary>
    /// Each variant's exclusions and fingerprint, keyed by framework or <c>framework|rid</c>.
    /// The full analysis and the refresh both call this, so their results line up.
    /// </summary>
    private static (Dictionary<string, List<string>> Exclusions, Dictionary<string, string> Fingerprints) EvaluateVariantFacts(
        ProjectInstance seed,
        IEnumerable<string> frameworks,
        IReadOnlyDictionary<string, List<string>> runtimes,
        string projectPath,
        string workspaceRoot,
        VariantEvaluator evaluator)
    {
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

        var exclusions = frameworkInstances.ToDictionary(pair => pair.Key, pair => Exclusions(pair.Value, frameworkItems));
        var fingerprints = frameworkInstances.ToDictionary(pair => pair.Key, pair => VariantFingerprint(pair.Value, projectDirectory));
        foreach (var (key, instances) in runtimeInstances)
        {
            exclusions[key] = Exclusions(instances, allItems);
            fingerprints[key] = VariantFingerprint(instances, projectDirectory);
        }
        return (exclusions, fingerprints);
    }

    /// <summary>
    /// A hash of what a variant's targets are built from besides its exclusions: the modeled
    /// properties, project references, imports and items outside the project directory.
    /// </summary>
    private static string VariantFingerprint(ProjectInstance[] instances, string projectDirectory)
    {
        var text = new StringBuilder();
        foreach (var instance in instances)
        {
            var properties = CollectProperties(instance);
            foreach (var property in ModeledProperties)
            {
                text.Append(property.Name).Append('=').Append(property.GetValue(properties)).Append('\n');
            }
            var extensions = Path.Combine(projectDirectory, properties.ProjectExtensionsPath);
            var facts = instance.GetItems("ProjectReference")
                .Select(item => $"reference={item.GetMetadataValue("FullPath")}|{item.GetMetadataValue("SetTargetFramework")}")
                .Concat(instance.ImportPaths
                    .Where(path => !ProjectUtilities.IsUnderDirectory(path, extensions))
                    .Select(path => $"import={path}"))
                .Concat(GetVariantItemFiles(instance)
                    .Where(path => !ProjectUtilities.IsUnderDirectory(path, projectDirectory))
                    .Select(path => $"item={path}"))
                .Order(StringComparer.Ordinal);
            foreach (var fact in facts)
            {
                text.Append(fact).Append('\n');
            }
            text.Append("--\n");
        }
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text.ToString())));
    }
}
