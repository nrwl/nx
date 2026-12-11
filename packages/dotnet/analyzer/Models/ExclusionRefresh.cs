namespace MsbuildAnalyzer.Models;

/// <summary>
/// A project whose source paths changed since its analysis, with the RIDs each of its
/// frameworks has RID targets for.
/// </summary>
public record ExclusionRequest
{
    public string ProjectFile { get; init; } = "";

    public Dictionary<string, List<string>> Runtimes { get; init; } = new();
}

/// <summary>
/// Each project's variant exclusions and fingerprints, keyed by framework, or by
/// <c>framework|rid</c> for a RID variant. A project whose evaluation failed is left out.
/// </summary>
public record ExclusionRefreshResult
{
    public Dictionary<string, Dictionary<string, List<string>>> Exclusions { get; init; } = new();

    public Dictionary<string, Dictionary<string, string>> Fingerprints { get; init; } = new();
}
