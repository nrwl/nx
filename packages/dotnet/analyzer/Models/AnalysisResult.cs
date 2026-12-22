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
    /// Maps project root (relative to workspace root) to referenced project roots and packages.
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
    /// <c>OutputType</c>, and the file lists the resolved packages, so the plugin treats a
    /// cached analysis as stale once a marker no longer matches what the evaluation saw.
    /// </summary>
    public List<RestoreMarker> RestoreMarkers { get; init; } = new();

    /// <summary>
    /// The NuGet packages the projects resolve, keyed by external node name.
    /// </summary>
    public SortedDictionary<string, ExternalNode> ExternalNodes { get; init; } = new();
}

public record RestoreMarker
{
    public string Path { get; init; } = "";
    public bool Restored { get; init; }

    /// <summary>When the file was last written, in Unix milliseconds, or null when it is missing.</summary>
    public long? Modified { get; init; }
}

public record ReferencesInfo
{
    public List<string> Refs { get; init; } = new();

    /// <summary>The external nodes of the packages the project references directly.</summary>
    public List<string> Packages { get; init; } = new();
    public string? SourceConfigFile { get; set; }
}
