using Microsoft.Build.Execution;

namespace MsbuildAnalyzer.Models;

/// <summary>
/// The projects that get framework variants, keyed by project path. A project referenced by
/// another project's variant gets them too, even with one framework, so that variant can
/// depend on the framework build it compiles against. <c>ProjectNames</c> covers every
/// analyzed project, including those without variants.
/// </summary>
public sealed record VariantPlan(
    IReadOnlyDictionary<string, (ProjectInstance Seed, string[] Frameworks)> Selections,
    IReadOnlySet<string> Referenced,
    IReadOnlyDictionary<string, string> ProjectNames);
