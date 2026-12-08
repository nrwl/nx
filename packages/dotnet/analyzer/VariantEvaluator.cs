using System.Collections.Concurrent;
using System.Runtime.CompilerServices;
using Microsoft.Build.Construction;
using Microsoft.Build.Definition;
using Microsoft.Build.Evaluation;
using Microsoft.Build.Evaluation.Context;
using Microsoft.Build.Execution;
using MsbuildAnalyzer.Utilities;

namespace MsbuildAnalyzer;

/// <summary>
/// Evaluates projects for variant graphs across one analysis run. Each project is
/// evaluated once per set of global properties, so a project referenced by many
/// variant roots is not re-evaluated for each of them.
/// </summary>
internal sealed class VariantEvaluator : IDisposable
{
    private readonly EvaluationContext _context = EvaluationContext.Create(EvaluationContext.SharingPolicy.Shared);

    // ProjectGraph calls its factory from several threads at once.
    private readonly ConcurrentDictionary<string, Lazy<ProjectInstance>> _instances = new(StringComparer.Ordinal);

    public ProjectCollection Collection { get; } = new();

    public ConditionalWeakTable<ProjectInstance, DependencyInputs> DependencyInputs { get; } = new();

    public ProjectInstance Load(string path, IDictionary<string, string> globalProperties)
    {
        var globals = new Dictionary<string, string>(globalProperties, StringComparer.OrdinalIgnoreCase);
        var key = string.Join('\n', globals.OrderBy(pair => pair.Key, StringComparer.OrdinalIgnoreCase)
            .Select(pair => $"{pair.Key.ToLowerInvariant()}={pair.Value}").Prepend(path));
        return _instances.GetOrAdd(key, _ => new Lazy<ProjectInstance>(() => File.Exists(path)
            ? ProjectInstance.FromFile(path, new ProjectOptions
            {
                GlobalProperties = globals,
                ProjectCollection = Collection,
                EvaluationContext = _context
            })
            // A dangling ProjectReference gets an empty stand-in, as in the main graph.
            : new ProjectInstance(ProjectRootElement.Create(path, Collection), globals, null, Collection))).Value;
    }

    public void Dispose()
    {
        PerfLogger.Note($"analyze workspace > evaluated {_instances.Count} variant project instances");
        Collection.Dispose();
    }
}

internal sealed record DependencyInputs(string[] Inputs, string[] EvaluationInputs);
