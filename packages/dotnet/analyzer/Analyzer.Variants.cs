using Microsoft.Build.Execution;
using Microsoft.Build.Graph;
using MsbuildAnalyzer.Models;
using MsbuildAnalyzer.Utilities;

namespace MsbuildAnalyzer;

public static partial class Analyzer
{
    private static List<FrameworkVariant>? CollectFrameworkVariants(
        List<ProjectGraphNode> nodes,
        string projectPath,
        string workspaceRoot,
        NxJsonConfig? nxJson,
        Dictionary<string, HashSet<string>> directoryFilesByDir,
        SortedSet<string> evaluationInputs,
        VariantPlan plan,
        VariantEvaluator evaluator)
    {
        if (!plan.Selections.TryGetValue(projectPath, out var selection))
        {
            return null;
        }
        var (seed, frameworks) = selection;

        var instances = frameworks.ToDictionary(tfm => tfm, tfm => new[] { "Debug", "Release" }.ToDictionary(
            configuration => configuration.ToLowerInvariant(),
            configuration => EvaluateVariant(seed, tfm, configuration, evaluator)));

        var allItemFiles = instances.Values.SelectMany(configs => configs.Values)
            .SelectMany(GetVariantItemFiles).ToHashSet(StringComparer.Ordinal);
        var variants = new List<FrameworkVariant>();
        foreach (var (tfm, configurations) in instances)
        {
            var dependencies = ResolveVariantDependencies(configurations, tfm, plan, out var unresolved);
            if (unresolved is not null)
            {
                Console.Error.WriteLine($"Warning: skipping framework variants for '{projectPath}' framework '{tfm}' because the referenced project '{unresolved}' has no framework compatible with it.");
                continue;
            }
            var externalItems = configurations.Values.SelectMany(GetVariantItemFiles)
                .Where(path => !ProjectUtilities.IsUnderDirectory(path, workspaceRoot)).Distinct().ToArray();
            if (externalItems.Length > 0)
            {
                Console.Error.WriteLine($"Warning: disabling cache for '{projectPath}' framework '{tfm}' because evaluated build items are outside the workspace: {string.Join(", ", externalItems)}");
            }
            variants.Add(new FrameworkVariant
            {
                TargetFramework = tfm,
                Configurations = configurations.ToDictionary(pair => pair.Key, pair => CollectProperties(pair.Value)),
                Cacheable = externalItems.Length == 0,
                Dependencies = dependencies,
                ReferenceRoots = CollectVariantReferenceRoots(configurations.Values, projectPath, workspaceRoot),
                Inputs = CollectVariantInputs(configurations.Values, allItemFiles, projectPath, workspaceRoot, nxJson,
                    directoryFilesByDir, evaluationInputs)
            });
        }
        return variants;
    }

    /// <summary>
    /// The frameworks a project gets variants for, and the instance to evaluate them from.
    /// A single framework needs variants when it fans out to RID variants, or when
    /// <paramref name="referenced"/> because another project's variant builds against it.
    /// </summary>
    private static (ProjectInstance Seed, string[] Frameworks)? SelectVariantFrameworks(
        List<ProjectGraphNode> nodes,
        bool ridVariants,
        bool referenced = false)
    {
        var outer = nodes.FirstOrDefault(node =>
            !string.IsNullOrWhiteSpace(node.ProjectInstance.GetPropertyValue("TargetFrameworks")) &&
            string.IsNullOrWhiteSpace(node.ProjectInstance.GetPropertyValue("TargetFramework")));
        var seed = outer ?? nodes.First();

        var frameworks = SplitFrameworks(outer is null
            ? seed.ProjectInstance.GetPropertyValue("TargetFramework")
            : outer.ProjectInstance.GetPropertyValue("TargetFrameworks"));

        if (frameworks.Length == 0 || (frameworks.Length == 1 && !referenced && !(ridVariants &&
            HasRidVariants(nodes.FirstOrDefault(node =>
                node.ProjectInstance.GetPropertyValue("TargetFramework") == frameworks[0]) ?? seed))))
        {
            return null;
        }
        return (seed.ProjectInstance, frameworks);
    }

    private static string[] SplitFrameworks(string value) =>
        value.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal).ToArray();

    /// <summary>
    /// Decides which projects get variants and evaluates them in parallel, following each
    /// variant's references until every referenced project has variants of its own. The
    /// per-project pass then reads each evaluation from the evaluator's cache, so it stays
    /// sequential and keeps its output order. An evaluation that fails here fails again, in
    /// place, during that pass.
    /// </summary>
    private static VariantPlan PlanVariants(
        IReadOnlyDictionary<string, List<ProjectGraphNode>> nodesByPath,
        IReadOnlySet<string> projectPaths,
        bool ridVariants,
        VariantEvaluator evaluator)
    {
        var parallelism = new ParallelOptions { MaxDegreeOfParallelism = Environment.ProcessorCount };
        string[] configurations = ["Debug", "Release"];
        var ordered = projectPaths.Where(nodesByPath.ContainsKey)
            .ToDictionary(path => path, path => OrderNodes(nodesByPath[path]), StringComparer.Ordinal);
        var selections = new Dictionary<string, (ProjectInstance Seed, string[] Frameworks)>(StringComparer.Ordinal);
        var referenced = new HashSet<string>(StringComparer.Ordinal);
        foreach (var (path, nodes) in ordered)
        {
            if (SelectVariantFrameworks(nodes, ridVariants) is { } selection)
            {
                selections[path] = selection;
            }
        }

        // RID evaluations can add references of their own, so they join the closure.
        var pending = selections.Keys.ToList();
        while (pending.Count > 0)
        {
            var instances = EvaluateAll(pending.SelectMany(path => selections[path].Frameworks.SelectMany(tfm =>
                configurations.Select(configuration => (selections[path].Seed, tfm, configuration, (string?)null)))));
            if (ridVariants)
            {
                instances.AddRange(EvaluateAll(pending.SelectMany(path => RidRequests(path, selections[path]))));
            }
            var references = instances
                .SelectMany(instance => instance.GetItems("ProjectReference"))
                .Select(item => item.GetMetadataValue("FullPath"))
                .Where(ordered.ContainsKey)
                .Distinct(StringComparer.Ordinal)
                .ToList();
            referenced.UnionWith(references.Where(selections.ContainsKey));
            pending = references
                .Where(path => !selections.ContainsKey(path) &&
                    SelectVariantFrameworks(ordered[path], ridVariants, referenced: true) is not null)
                .ToList();
            foreach (var path in pending)
            {
                selections[path] = SelectVariantFrameworks(ordered[path], ridVariants, referenced: true)!.Value;
                referenced.Add(path);
            }
        }

        List<ProjectInstance> EvaluateAll(IEnumerable<(ProjectInstance Seed, string Tfm, string Configuration, string? Rid)> requests) =>
            requests.AsParallel().WithDegreeOfParallelism(parallelism.MaxDegreeOfParallelism)
                .Select(request => TryEvaluate(() =>
                    EvaluateVariant(request.Seed, request.Tfm, request.Configuration, evaluator, request.Rid)))
                .OfType<ProjectInstance>()
                .ToList();

        IEnumerable<(ProjectInstance Seed, string Tfm, string Configuration, string? Rid)> RidRequests(
            string path, (ProjectInstance Seed, string[] Frameworks) selection) =>
            selection.Frameworks.SelectMany(tfm =>
            {
                var evaluated = configurations.Select(configuration => TryEvaluate(() =>
                    EvaluateVariant(selection.Seed, tfm, configuration, evaluator))).ToArray();
                if (evaluated.Any(instance => instance is null))
                {
                    return [];
                }
                var properties = evaluated.Select(instance => CollectProperties(instance!)).ToArray();
                if (!properties.All(configuration => configuration.IsExecutable) ||
                    ProjectUtilities.IsTestProject(properties[0], CollectPackageReferences(evaluated[0]!)))
                {
                    return [];
                }
                return RidVariantUtilities.ResolveRuntimeIdentifiers(properties[0]) is { Count: > 1 } rids
                    ? rids.SelectMany(rid => configurations.Select(configuration =>
                        (ordered[path].First().ProjectInstance, tfm, configuration, (string?)rid)))
                    : [];
            });

        return new VariantPlan(selections, referenced, ordered.Keys.ToDictionary(
            path => path, path => ProjectUtilities.GetProjectName(SelectPrimaryNode(ordered[path]).ProjectInstance),
            StringComparer.Ordinal));
    }

    /// <summary>
    /// The framework build each direct reference resolves to, per configuration. An analyzed
    /// project without variants resolves to its base build. References outside the analyzed
    /// projects are not Nx projects and get no dependency.
    /// </summary>
    private static Dictionary<string, List<VariantDependency>> ResolveVariantDependencies(
        IReadOnlyDictionary<string, ProjectInstance> configurations,
        string framework,
        VariantPlan plan,
        out string? unresolved)
    {
        unresolved = null;
        var dependencies = new Dictionary<string, List<VariantDependency>>();
        foreach (var (configuration, instance) in configurations)
        {
            var resolved = new List<VariantDependency>();
            foreach (var item in instance.GetItems("ProjectReference"))
            {
                var path = item.GetMetadataValue("FullPath");
                if (!plan.Selections.TryGetValue(path, out var selection))
                {
                    if (plan.ProjectNames.TryGetValue(path, out var name))
                    {
                        resolved.Add(new VariantDependency(name, null));
                    }
                    continue;
                }
                var referenceFramework = ProjectUtilities.SelectReferenceFramework(
                    framework, selection.Frameworks, item.GetMetadataValue("SetTargetFramework"));
                if (referenceFramework is null)
                {
                    unresolved = path;
                    return dependencies;
                }
                resolved.Add(new VariantDependency(plan.ProjectNames[path], referenceFramework));
            }
            dependencies[configuration] = resolved.Distinct().OrderBy(dependency => dependency.ProjectName, StringComparer.Ordinal).ToList();
        }
        return dependencies;
    }

    private static ProjectInstance? TryEvaluate(Func<ProjectInstance> evaluate)
    {
        try
        {
            return evaluate();
        }
        catch (Exception)
        {
            return null;
        }
    }

    private static bool HasRidVariants(ProjectGraphNode node)
    {
        var properties = CollectProperties(node.ProjectInstance);
        return properties.IsExecutable && RidVariantUtilities.ResolveRuntimeIdentifiers(properties).Count > 1;
    }

    private static List<string> CollectVariantReferenceRoots(
        IEnumerable<ProjectInstance> instances, string projectPath, string workspaceRoot) =>
        instances.SelectMany(instance => CollectProjectReferences(instance, projectPath, workspaceRoot, warnOnMissing: false))
            .Distinct().Order(StringComparer.Ordinal).ToList();

    private static ProjectInstance EvaluateVariant(
        ProjectInstance seed,
        string tfm,
        string configuration,
        VariantEvaluator evaluator,
        string? runtimeIdentifier = null)
    {
        var globals = new Dictionary<string, string>(seed.GlobalProperties, StringComparer.OrdinalIgnoreCase)
        {
            ["TargetFramework"] = tfm,
            ["Configuration"] = configuration
        };
        globals.Remove("EnableDefaultEmbeddedResourceItems");
        globals.Remove("EnableDefaultNoneItems");
        globals.Remove("EnableDefaultContentItems");
        if (runtimeIdentifier is not null)
        {
            globals["RuntimeIdentifier"] = runtimeIdentifier;
        }
        return evaluator.Load(seed.FullPath, globals);
    }

    private static object[] CollectVariantInputs(
        IEnumerable<ProjectInstance> configurations,
        IEnumerable<string> allItemFiles,
        string projectPath,
        string workspaceRoot,
        NxJsonConfig? nxJson,
        Dictionary<string, HashSet<string>> directoryFilesByDir,
        SortedSet<string> evaluationInputs)
    {
        var projectDirectory = Path.GetDirectoryName(projectPath)!;
        var productionInput = nxJson?.NamedInputs?.ContainsKey("production") == true ? "production" : "default";
        var activeFiles = configurations.SelectMany(GetVariantItemFiles).ToHashSet(StringComparer.Ordinal);
        var imports = configurations.SelectMany(instance =>
            {
                var extensions = Path.Combine(projectDirectory, CollectProperties(instance).ProjectExtensionsPath);
                return instance.ImportPaths.Where(path => !ProjectUtilities.IsUnderDirectory(path, extensions));
            })
            .ToArray();
        evaluationInputs.UnionWith(ProjectUtilities.GetWorkspaceRelativePaths(workspaceRoot, imports));
        var sharedInputs = ProjectUtilities.GetDirectoryBuildInputs(projectPath, workspaceRoot, directoryFilesByDir)
            .Concat(ProjectUtilities.GetWorkspaceRelativePaths(workspaceRoot, imports.Append(projectPath))
                .Select(path => $"{{workspaceRoot}}/{ProjectUtilities.EscapeGlob(path)}"))
            .Concat(ProjectUtilities.GetSharedInputs(projectDirectory, workspaceRoot, imports.Concat(activeFiles)));
        return
        [
            productionInput,
            $"^{productionInput}",
            .. VariantExclusions(activeFiles, allItemFiles, projectDirectory, workspaceRoot),
            .. sharedInputs.Distinct().Order(StringComparer.Ordinal),
            new { workingDirectory = "absolute" },
            new { dependentTasksOutputFiles = "**/*" },
            new { env = "NUGET_PACKAGES" }
        ];
    }

    /// <summary>
    /// Negated inputs for the items under the project directory that another variant
    /// builds and this one does not.
    /// </summary>
    private static IEnumerable<string> VariantExclusions(
        IReadOnlySet<string> activeFiles,
        IEnumerable<string> allItemFiles,
        string projectDirectory,
        string workspaceRoot) =>
        ProjectUtilities.GetWorkspaceRelativePaths(workspaceRoot,
                allItemFiles.Except(activeFiles).Where(path => ProjectUtilities.IsUnderDirectory(path, projectDirectory)))
            .Select(path =>
                $"!{{projectRoot}}/{ProjectUtilities.EscapeGlob(Path.GetRelativePath(projectDirectory, Path.Combine(workspaceRoot, path)).Replace('\\', '/'))}");

    private static IEnumerable<string> GetVariantItemFiles(ProjectInstance instance) =>
        LinkedItemTypes.SelectMany(instance.GetItems)
            .Concat(instance.GetItems("None").Where(item =>
                new[] { "CopyToOutputDirectory", "CopyToPublishDirectory" }.Any(metadata =>
                {
                    var copy = item.GetMetadataValue(metadata);
                    return !string.IsNullOrEmpty(copy) && !copy.Equals("Never", StringComparison.OrdinalIgnoreCase);
                })))
            .Select(item => item.GetMetadataValue("FullPath"))
            .Where(path => !string.IsNullOrWhiteSpace(path))
            .Select(Path.GetFullPath);
}
