using MsbuildAnalyzer.Models;

namespace MsbuildAnalyzer.Utilities;

/// <summary>
/// Builds Nx target configurations for .NET projects.
/// </summary>
public static partial class TargetBuilder
{
    /// <summary>
    /// Builds all applicable targets for a .NET project.
    /// </summary>
    public static BuildTargetsResult BuildTargets(
        string projectName,
        string fileName,
        bool isTest,
        bool isExe,
        List<string> externalDependencies,
        EvaluatedProperties properties,
        string projectDirectory,
        string workspaceRoot,
        PluginOptions options,
        NxJsonConfig? nxJson,
        List<string> directoryBuildInputs,
        List<FrameworkVariant>? frameworkVariants = null,
        bool referencedByVariants = false,
        IReadOnlyList<string>? declaredFrameworks = null)
    {
        var targets = new Dictionary<string, Target>();

        // Determine the appropriate input for production builds
        var productionInput = GetProductionInput(nxJson);

        AddBuildTarget(targets, fileName, properties, projectDirectory, workspaceRoot, options, productionInput, externalDependencies, directoryBuildInputs);
        AddBuildReleaseTarget(targets, fileName, properties, projectDirectory, workspaceRoot, options, productionInput, externalDependencies, directoryBuildInputs);

        if (isTest)
        {
            AddTestTarget(targets, projectName, fileName, properties, projectDirectory, workspaceRoot, options, productionInput, externalDependencies, directoryBuildInputs);
        }

        // restore/clean/watch/run intentionally omit Directory.* inputs — they don't declare an
        // Inputs array, and adding one here would narrow Nx's default-input fallback should a
        // user enable caching on them later.
        AddRestoreTarget(targets, fileName, options);
        AddCleanTarget(targets, fileName, options);
        AddWatchTarget(targets, fileName, options);

        if (isExe && !isTest)
        {
            AddPublishTarget(targets, fileName, properties, projectDirectory, workspaceRoot, options, productionInput, externalDependencies, directoryBuildInputs);
            AddRunTarget(targets, fileName, options);
        }

        if (!isExe && !isTest)
        {
            AddPackTarget(targets, fileName, properties, projectDirectory, workspaceRoot, options, productionInput, externalDependencies, directoryBuildInputs);
        }

        // A project with one framework gets build variants only when another project's variants
        // build against it; otherwise its variant exists to carry RID variants.
        var multiTargeted = (declaredFrameworks?.Count ?? frameworkVariants?.Count ?? 0) > 1;
        var groups = options.TfmVariants && frameworkVariants is { Count: > 0 } && (multiTargeted || referencedByVariants)
            ? AddFrameworkVariantTargets(targets, projectName, isTest, fileName, frameworkVariants,
                declaredFrameworks ?? frameworkVariants.Select(variant => variant.TargetFramework).ToArray(),
                projectDirectory, workspaceRoot, options, buildOnly: !multiTargeted)
            : new Dictionary<string, List<string>>();
        if (!isTest && options.TfmVariants && options.RidVariants && frameworkVariants is not null)
        {
            foreach (var group in AddRidVariantTargets(targets, fileName, frameworkVariants, projectDirectory, workspaceRoot, options))
            {
                groups.Add(group.Key, group.Value);
            }
        }

        return new BuildTargetsResult { Targets = targets, TargetGroups = groups.Count > 0 ? groups : null };
    }

    /// <summary>
    /// Determines the appropriate input for production builds.
    /// Returns "production" if it exists in nx.json's namedInputs, otherwise "default".
    /// </summary>
    private static string GetProductionInput(NxJsonConfig? nxJson)
    {
        if (nxJson?.NamedInputs != null && nxJson.NamedInputs.ContainsKey("production"))
        {
            return "production";
        }

        return "default";
    }
}
