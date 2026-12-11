namespace MsbuildAnalyzer.Models;

/// <summary>
/// Result of analyzing a workspace containing .NET projects.
/// </summary>
public record AnalysisResult
{
    /// <summary>
    /// Maps project file path (relative to workspace root) to node configuration.
    /// </summary>
    public Dictionary<string, NxProjectGraphNode> NodesByFile { get; init; } = new();

    /// <summary>
    /// Maps project root (relative to workspace root) to referenced project roots.
    /// </summary>
    public Dictionary<string, ReferencesInfo> ReferencesByRoot { get; init; } = new();

    /// <summary>
    /// Every workspace file MSBuild read while evaluating the projects, relative to the
    /// workspace root. The plugin hashes these to decide whether a cached analysis is
    /// still valid; it cannot know them up front, since an arbitrary import is only
    /// discovered by evaluating.
    /// </summary>
    public List<string> EvaluationInputs { get; init; } = new();

    /// <summary>
    /// Each project's absolute <c>project.assets.json</c> path, and whether the evaluation
    /// imported restore output. Restoring changes evaluated properties such as
    /// <c>OutputType</c>, so the plugin treats a cached analysis as stale once a marker's
    /// existence no longer matches what the evaluation saw.
    /// </summary>
    public List<RestoreMarker> RestoreMarkers { get; init; } = new();

    /// <summary>
    /// Each project's variant fingerprints, keyed like an exclusion refresh. A refresh whose
    /// fingerprints differ means more than the exclusions changed.
    /// </summary>
    public Dictionary<string, Dictionary<string, string>> VariantFingerprints { get; init; } = new();
}

public record RestoreMarker
{
    public string Path { get; init; } = "";
    public bool Restored { get; init; }
}

public record ReferencesInfo
{
    public List<string> Refs { get; init; } = new();
    public string? SourceConfigFile { get; set; }
}
