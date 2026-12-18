namespace MsbuildAnalyzer.Models;

/// <summary>
/// A reference build a variant depends on. A null framework names the reference's base
/// build, for a project that has no variants.
/// </summary>
public sealed record VariantDependency(string ProjectName, string? TargetFramework);
