namespace MsbuildAnalyzer.Models;

/// <summary>
/// An Nx external node for a NuGet package.
/// </summary>
public record ExternalNode
{
    public string Type { get; init; } = "nuget";

    public required string Name { get; init; }

    public required ExternalNodeData Data { get; init; }
}

public record ExternalNodeData
{
    public required string Version { get; init; }

    /// <summary>
    /// <c>nuget:&lt;id&gt;</c>, shared by every version of the package. Nx falls back to this
    /// when no node has the requested name, and the prefix keeps it from matching npm packages.
    /// </summary>
    public required string PackageName { get; init; }
}
