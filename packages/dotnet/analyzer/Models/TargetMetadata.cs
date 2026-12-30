namespace MsbuildAnalyzer.Models;

/// <summary>
/// Metadata about a target.
/// </summary>
public record TargetMetadata
{
    public string? RuntimeIdentifier { get; init; }

    public string? TargetFramework { get; init; }

    public string? Configuration { get; init; }

    public string? VariantOf { get; init; }

    /// <summary>
    /// The single command an aggregate replaces. The plugin restores it when a target the
    /// aggregate runs is removed, and drops it from the project graph otherwise.
    /// </summary>
    public Target? SingleCommand { get; init; }

    /// <summary>
    /// Human-readable description of what the target does.
    /// </summary>
    public string? Description { get; init; }

    /// <summary>
    /// Technologies used by this target.
    /// </summary>
    public List<string>? Technologies { get; init; }

    /// <summary>
    /// Set on the no-op parent of an atomized target group, naming the ordinary
    /// (non-split) target that runs the same tests in one task. Nx core keys the
    /// Nx Cloud requirement, .env resolution and target-defaults matching off it.
    /// </summary>
    public string? NonAtomizedTarget { get; init; }
}
