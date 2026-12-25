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
        List<PackageReference> packageRefs,
        EvaluatedProperties properties,
        string projectDirectory,
        string workspaceRoot,
        PluginOptions options,
        NxJsonConfig? nxJson,
        List<string> directoryBuildInputs,
        List<FrameworkVariant>? frameworkVariants = null,
        bool referencedByVariants = false,
        IReadOnlyList<string>? declaredFrameworks = null,
        bool supportsSplitting = false,
        Func<SplitBy, TestDiscoveryResult>? discoverTestUnits = null,
        bool canDiscover = true)
    {
        var targets = new Dictionary<string, Target>();
        Dictionary<string, List<string>>? targetGroups = null;
        var derivedFromSources = false;
        var externalSources = new List<string>();

        // Determine the appropriate input for production builds
        var productionInput = GetProductionInput(nxJson);

        AddBuildTarget(targets, fileName, properties, projectDirectory, workspaceRoot, options, productionInput, directoryBuildInputs);
        AddBuildReleaseTarget(targets, fileName, properties, projectDirectory, workspaceRoot, options, productionInput, directoryBuildInputs);

        if (isTest)
        {
            AddTestTarget(targets, projectName, fileName, packageRefs, properties, projectDirectory, workspaceRoot, options, productionInput, directoryBuildInputs);

            if (options.TestCiTargetName is not null && discoverTestUnits is not null)
            {
                if (!string.Equals(Path.GetExtension(fileName), ".csproj", StringComparison.OrdinalIgnoreCase))
                {
                    Console.Error.WriteLine(
                        $"@nx/dotnet: cannot split tests for '{projectName}'. Test discovery reads C# " +
                        $"sources, and '{fileName}' is not a C# project. {UnsplitNote(options)}");
                }
                else if (!supportsSplitting)
                {
                    Console.Error.WriteLine(
                        $"@nx/dotnet: cannot split tests for '{projectName}'. Splitting needs MSTest on " +
                        "Microsoft.Testing.Platform, with `dotnet test` routed to it. Set EnableMSTestRunner " +
                        "and TestingPlatformDotnetTestSupport, or on the .NET 10 SDK select Microsoft.Testing.Platform " +
                        $"as the test runner in global.json. {UnsplitNote(options)}");
                }
                else if (!canDiscover)
                {
                    // Nothing the project can change, so it is worth saying.
                    Console.Error.WriteLine(
                        $"@nx/dotnet: cannot split tests for '{projectName}'. The .NET SDK in use does " +
                        $"not provide the C# parser the analyzer needs to discover test classes. {UnsplitNote(options)}");
                }
                else
                {
                    try
                    {
                        // Set when discovery runs rather than when it produces
                        // targets. A project that opted in but has no test classes
                        // yet still needs its sources hashed, or the first class
                        // added would not change any input the cache is keyed on.
                        derivedFromSources = true;

                        var discovery = discoverTestUnits(options.TestCiSplitBy);
                        externalSources = discovery.ExternalSources;

                        targetGroups = AddAtomizedTestTargets(
                            targets,
                            discovery,
                            targets[options.TestTargetName],
                            options,
                            properties,
                            projectName,
                            projectDirectory,
                            workspaceRoot,
                            fileName);
                    }
                    catch (Exception ex)
                    {
                        // RoslynResolver only checks that the SDK has a Roslyn build,
                        // not that its API matches what the analyzer compiled against
                        // (it says as much). A mismatch surfaces here, on first real
                        // use, rather than at that check — degrade the same way an
                        // unavailable parser does instead of losing the whole project
                        // to the per-project catch in Analyzer.cs.
                        derivedFromSources = false;
                        Console.Error.WriteLine(
                            $"@nx/dotnet: cannot split tests for '{projectName}'. {UnsplitNote(options)} " +
                            $"Discovering test classes failed: {ex.Message}");
                    }
                }

                // A pipeline that runs the CI target must run every test, so a
                // project that did not split still gets one.
                targetGroups ??= AddUnsplitCiTarget(targets, targets[options.TestTargetName], options, fileName);
            }
        }

        // restore/clean/watch/run intentionally omit Directory.* inputs — they don't declare an
        // Inputs array, and adding one here would narrow Nx's default-input fallback should a
        // user enable caching on them later.
        AddRestoreTarget(targets, fileName, options);
        AddCleanTarget(targets, fileName, options);
        AddWatchTarget(targets, fileName, options);

        if (isExe && !isTest)
        {
            AddPublishTarget(targets, fileName, properties, projectDirectory, workspaceRoot, options, productionInput, directoryBuildInputs);
            AddRunTarget(targets, fileName, options);
        }

        if (!isExe && !isTest)
        {
            AddPackTarget(targets, fileName, properties, projectDirectory, workspaceRoot, options, productionInput, directoryBuildInputs);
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

        if (targetGroups is not null)
        {
            foreach (var group in targetGroups)
            {
                groups.Add(group.Key, group.Value);
            }
        }

        return new BuildTargetsResult
        {
            Targets = targets,
            TargetGroups = groups.Count > 0 ? groups : null,
            DerivedFromSources = derivedFromSources,
            ExternalSources = externalSources
        };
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
