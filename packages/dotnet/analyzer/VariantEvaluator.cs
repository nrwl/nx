using System.Collections.Concurrent;
using Microsoft.Build.Definition;
using Microsoft.Build.Evaluation;
using Microsoft.Build.Evaluation.Context;
using Microsoft.Build.Execution;
using MsbuildAnalyzer.Utilities;

namespace MsbuildAnalyzer;

/// <summary>
/// Evaluates variant projects across one analysis run, once per set of global properties.
/// </summary>
internal sealed class VariantEvaluator(InputRecorder? recorder) : IDisposable
{
    private readonly EvaluationContext _context = InputRecorder.CreateContext(recorder);

    private readonly ConcurrentDictionary<string, Lazy<ProjectInstance>> _instances = new(StringComparer.Ordinal);

    private readonly ProjectCollection _collection = new();

    public ProjectInstance Load(string path, IDictionary<string, string> globalProperties)
    {
        var globals = new Dictionary<string, string>(globalProperties, StringComparer.OrdinalIgnoreCase);
        var key = string.Join('\n', globals.OrderBy(pair => pair.Key, StringComparer.OrdinalIgnoreCase)
            .Select(pair => $"{pair.Key.ToLowerInvariant()}={pair.Value}").Prepend(path));
        return _instances.GetOrAdd(key, _ => new Lazy<ProjectInstance>(() =>
        {
            var instance = ProjectInstance.FromFile(path, new ProjectOptions
            {
                GlobalProperties = globals,
                ProjectCollection = _collection,
                EvaluationContext = _context
            });
            recorder?.AddImports(instance);
            return instance;
        })).Value;
    }

    public void Dispose()
    {
        PerfLogger.Note($"analyze workspace > evaluated {_instances.Count} variant project instances");
        _collection.Dispose();
    }
}
