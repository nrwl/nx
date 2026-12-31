namespace MsbuildAnalyzer.Models;

public sealed record RidVariant
{
    public required string RuntimeIdentifier { get; init; }

    public required Dictionary<string, EvaluatedProperties> Configurations { get; init; }

    public required object[] Inputs { get; init; }

    public List<string> ReferenceRoots { get; init; } = new();

    /// <summary>The framework build of each referenced project, per configuration.</summary>
    public Dictionary<string, List<VariantDependency>> Dependencies { get; init; } = new();

    public bool Cacheable { get; init; } = true;
}
