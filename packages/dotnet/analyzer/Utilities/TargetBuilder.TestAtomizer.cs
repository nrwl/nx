using MsbuildAnalyzer.Models;

namespace MsbuildAnalyzer.Utilities;

/// <summary>
/// Splits a test target into one target per test unit, plus a no-op parent that
/// depends on all of them.
/// </summary>
public static partial class TargetBuilder
{
    /// <summary>
    /// Adds the split targets for a project, or nothing at all when the project
    /// declares no test units.
    /// </summary>
    /// <returns>The target group, or null when nothing was added.</returns>
    private static Dictionary<string, List<string>>? AddAtomizedTestTargets(
        Dictionary<string, Target> targets,
        TestDiscoveryResult discovery,
        Target baseTestTarget,
        PluginOptions options,
        EvaluatedProperties properties,
        string projectName,
        string projectDirectory,
        string workspaceRoot,
        string fileName)
    {
        var ciTargetName = options.TestCiTargetName!;

        // Every unit appends only its id to this base, so whether it can be
        // expressed as an Nx path is a property of the project, not the unit.
        // Resolved before any exclusion summary: when the directory rules out
        // splitting, nothing was left out — splitting never started.
        var resultsBase = GetAtomizedTestResultsBase(properties, projectName, projectDirectory, workspaceRoot);
        if (resultsBase is null)
        {
            Console.Error.WriteLine(
                $"@nx/dotnet: cannot split tests for '{projectName}'. Its test results directory " +
                "resolves outside the workspace, so per-class results cannot be declared as Nx outputs. " +
                UnsplitNote(options));
            return null;
        }

        var (nxBaseDirectory, cwdRelativeBase) = resultsBase.Value;

        // The base reaches a command string, so a value this builder cannot
        // express safely is refused rather than escaped.
        if (!IsPlainResultsDirectory(nxBaseDirectory))
        {
            Console.Error.WriteLine(
                $"@nx/dotnet: cannot split tests for '{projectName}'. Its test results directory " +
                "is not a plain path, so it is not safe to use in the test command. " +
                UnsplitNote(options));
            return null;
        }

        var units = AcceptedUnits(discovery.Units, projectName);

        // Anything discovered but not split would run under no CI target.
        if (!ReportExclusions(discovery, units.Count, discovery.Units.Count - units.Count, projectName, options))
        {
            return null;
        }

        var technologies = ProjectUtilities.GetTechnologies(fileName);
        var groupName = options.TestCiGroupName!;
        var dependsOn = new List<object>();
        var groupMembers = new List<string>();

        // Merged into the caller's `targets` only once the parent is built, so
        // throwing partway through cannot leave leaves without a parent.
        var atomizedTargets = new Dictionary<string, Target>();

        foreach (var unit in units)
        {
            var targetName = $"{ciTargetName}--{unit.Id}";
            var nxOutputPath = $"{nxBaseDirectory}/{unit.Id}";
            var cwdRelativePath = $"{cwdRelativeBase}/{unit.Id}";

            atomizedTargets[targetName] = baseTestTarget with
            {
                Options = new TargetOptions
                {
                    Cwd = baseTestTarget.Options?.Cwd,
                    Args = BuildAtomizedArgs(baseTestTarget.Options?.Args ?? [], unit, cwdRelativePath)
                },
                Configurations = baseTestTarget.Configurations?.ToDictionary(
                    configuration => configuration.Key,
                    configuration => new TargetConfiguration
                    {
                        Args = BuildAtomizedArgs(configuration.Value.Args ?? [], unit, cwdRelativePath)
                    }),
                Outputs = [nxOutputPath],
                Parallelism = unit.DoNotParallelize ? false : null,
                Metadata = new TargetMetadata
                {
                    Description = $"Run .NET tests in {unit.Id}",
                    Technologies = technologies
                }
            };

            dependsOn.Add(new TargetDependency
            {
                Target = targetName,
                Params = "forward",
                Options = "forward"
            });
            groupMembers.Add(targetName);
        }

        atomizedTargets[ciTargetName] = new Target
        {
            Executor = "nx:noop",
            Cache = baseTestTarget.Cache,
            Inputs = baseTestTarget.Inputs,
            Outputs = baseTestTarget.Outputs,
            DependsOn = [.. dependsOn],
            Parallelism = units.All(unit => unit.DoNotParallelize) ? false : null,
            Metadata = new TargetMetadata
            {
                Description = "Run .NET tests in CI",
                Technologies = technologies,
                NonAtomizedTarget = options.TestTargetName
            }
        };

        groupMembers.Insert(0, ciTargetName);

        foreach (var (name, target) in atomizedTargets)
        {
            targets[name] = target;
        }

        return new Dictionary<string, List<string>> { [groupName] = groupMembers };
    }

    /// <summary>
    /// Explains what discovery left out, and decides whether the split can go
    /// ahead.
    /// </summary>
    /// <returns>
    /// False when a test would run under the unsplit target but under no split
    /// one, or when nothing was found to split.
    /// </returns>
    /// <remarks>
    /// Ignored, non-public and empty classes run under no target at all, so
    /// they are reported without blocking the split.
    /// </remarks>
    private static bool ReportExclusions(
        TestDiscoveryResult discovery,
        int splitCount,
        int rejectedCount,
        string projectName,
        PluginOptions options)
    {
        var unsplitReasons = new List<string>();

        if (discovery.SkippedNested > 0)
        {
            unsplitReasons.Add(Count(discovery.SkippedNested, "nested test class", "nested test classes"));
        }

        if (discovery.SkippedGeneric > 0)
        {
            unsplitReasons.Add(Count(discovery.SkippedGeneric, "generic test class or method", "generic test classes or methods"));
        }

        if (discovery.SkippedInherited > 0)
        {
            unsplitReasons.Add(Count(
                discovery.SkippedInherited,
                "test class that may inherit tests it cannot see",
                "test classes that may inherit tests they cannot see"));
        }

        if (rejectedCount > 0)
        {
            unsplitReasons.Add(Count(
                rejectedCount,
                "test name that is not a plain identifier",
                "test names that are not plain identifiers"));
        }

        if (unsplitReasons.Count > 0)
        {
            var reasonsText = unsplitReasons.Count == 1
                ? unsplitReasons[0]
                : string.Join(", ", unsplitReasons.Take(unsplitReasons.Count - 1)) + " and " + unsplitReasons[^1];

            Console.Error.WriteLine(
                $"@nx/dotnet: cannot split tests for '{projectName}'. The split cannot cover its " +
                $"{reasonsText}. {UnsplitNote(options)}");
            return false;
        }

        if (splitCount == 0)
        {
            Console.Error.WriteLine(
                $"@nx/dotnet: cannot split tests for '{projectName}'. No [TestClass] with tests was found. " +
                UnsplitNote(options));
        }

        if (discovery.SkippedUnrunnable > 0)
        {
            var classWord = discovery.SkippedUnrunnable == 1 ? "class" : "classes";

            Console.Error.WriteLine(
                $"@nx/dotnet: left out {discovery.SkippedUnrunnable} ignored, non-public, or empty test " +
                $"{classWord} in '{projectName}'. MSTest would not run " +
                $"{(discovery.SkippedUnrunnable == 1 ? "it" : "them")} under any target.");
        }

        return splitCount > 0;
    }

    private static string Count(int count, string singular, string plural) =>
        $"{count} {(count == 1 ? singular : plural)}";

    private static string UnsplitNote(PluginOptions options) =>
        $"'{options.TestCiTargetName}' runs the whole suite as one task instead.";

    /// <summary>
    /// Adds the CI target as a copy of the test target, for a project whose
    /// tests are not split.
    /// </summary>
    private static Dictionary<string, List<string>>? AddUnsplitCiTarget(
        Dictionary<string, Target> targets,
        Target baseTestTarget,
        PluginOptions options,
        string fileName)
    {
        var ciTargetName = options.TestCiTargetName!;

        targets[ciTargetName] = baseTestTarget with
        {
            Metadata = new TargetMetadata
            {
                Description = "Run .NET tests in CI",
                Technologies = ProjectUtilities.GetTechnologies(fileName)
            }
        };

        return options.TestCiGroupName is { } groupName
            ? new Dictionary<string, List<string>> { [groupName] = [ciTargetName] }
            : null;
    }

    /// <summary>
    /// The units whose id can safely become a target name, a filter and a
    /// results-directory path. Discovery should already guarantee this.
    /// </summary>
    private static List<TestUnit> AcceptedUnits(IReadOnlyList<TestUnit> units, string projectName)
    {
        var accepted = new List<TestUnit>(units.Count);

        foreach (var unit in units)
        {
            if (IsDottedIdentifierSequence(unit.Id))
            {
                accepted.Add(unit);
                continue;
            }

            Console.Error.WriteLine(
                $"@nx/dotnet: skipping '{unit.Id}' while splitting '{projectName}'. Its name is not " +
                "a plain dotted identifier sequence, so it is not safe to use as a target name.");
        }

        return accepted;
    }

    /// <summary>
    /// Whether <paramref name="id"/> is a dot-separated sequence of ordinary
    /// identifiers, with nothing else mixed in.
    /// </summary>
    private static bool IsDottedIdentifierSequence(string id) =>
        id.Length > 0 && id.Split('.').All(IsIdentifier);

    private static bool IsIdentifier(string segment) =>
        segment.Length > 0 &&
        (char.IsLetter(segment[0]) || segment[0] == '_') &&
        segment.Skip(1).All(c => char.IsLetterOrDigit(c) || c == '_');

    /// <summary>
    /// Builds the argument list for a single split test task.
    /// </summary>
    /// <remarks>
    /// Argument order matters. Nx assembles the command as
    /// <c>&lt;command&gt; &lt;unknownOptions&gt; &lt;options.args&gt;
    /// &lt;__unparsed__&gt;</c>, so flags forwarded from the parent land before
    /// the <c>--</c> and reach the SDK, while anything after <c>nx … --</c>
    /// lands after it and reaches the test platform.
    ///
    /// The same arguments work under the VSTest bridge and under .NET 10's
    /// platform runner, so there is no branch on which is in use.
    ///
    /// <paramref name="sdkArgs"/> are the unsplit target's arguments for the
    /// same configuration. Nx applies a configuration by replacing
    /// <c>args</c> outright, so every configuration needs the split arguments
    /// appended too.
    /// </remarks>
    private static string[] BuildAtomizedArgs(
        IEnumerable<string> sdkArgs,
        TestUnit unit,
        string cwdRelativeResultsPath)
    {
        var args = new List<string>(sdkArgs) { "--" };

        args.AddRange(unit.FilterArgs);

        // Per-task directory so restoring one task from cache cannot overwrite
        // another's results. No reporter is enabled: --report-trx comes from an
        // extension the project may not reference, and is an "Unknown option"
        // failure when it does not.
        args.AddRange(["--results-directory", $"\"{cwdRelativeResultsPath}\""]);

        // Without this a filter matching nothing exits zero, so a discovery
        // gap would pass silently.
        args.AddRange(["--minimum-expected-tests", "1"]);

        return [.. args];
    }
}
