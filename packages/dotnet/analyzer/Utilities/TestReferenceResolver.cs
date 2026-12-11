using System.Collections.Concurrent;
using System.Text.Json;
using Microsoft.Build.Execution;
using Microsoft.CodeAnalysis;

namespace MsbuildAnalyzer.Utilities;

/// <summary>
/// Rebuilds a project's compile-time references from evaluation output, so
/// test attributes can be resolved by type without running a build.
/// </summary>
/// <remarks>
/// <c>ReferencePath</c> only exists once the resolve targets run. Evaluation
/// does expose the restore output, the targeting pack location and the
/// project's global usings, which together cover what attribute binding needs.
/// </remarks>
public static class TestReferenceResolver
{
    /// <summary>
    /// Shared across projects for the life of the analyzer process, since most
    /// test projects reference the same framework pack and test framework.
    /// </summary>
    private static readonly ConcurrentDictionary<string, MetadataReference> Cache =
        new(StringComparer.OrdinalIgnoreCase);

    /// <returns>
    /// Null when the project has no restore output for its target framework,
    /// such as an outer multi-targeting build or a project not yet restored.
    /// </returns>
    public static List<MetadataReference>? Resolve(ProjectInstance project)
    {
        var paths = ResolvePaths(project);
        return paths?.Select(path => Cache.GetOrAdd(path, p => MetadataReference.CreateFromFile(p))).ToList();
    }

    /// <summary>
    /// The project's <c>Using</c> items as source. The SDK writes them to
    /// <c>GlobalUsings.g.cs</c> during a build, and without them a bare
    /// <c>[TestClass]</c> does not bind.
    /// </summary>
    public static string GlobalUsings(ProjectInstance project) =>
        string.Join('\n', project.GetItems("Using").Select(item =>
        {
            var alias = item.GetMetadataValue("Alias");
            var isStatic = string.Equals(item.GetMetadataValue("Static"), "true", StringComparison.OrdinalIgnoreCase);

            return !string.IsNullOrEmpty(alias)
                ? $"global using {alias} = global::{item.EvaluatedInclude};"
                : isStatic
                    ? $"global using static global::{item.EvaluatedInclude};"
                    : $"global using global::{item.EvaluatedInclude};";
        }));

    internal static List<string>? ResolvePaths(ProjectInstance project)
    {
        var targetFramework = project.GetPropertyValue("TargetFramework");
        var assetsPath = project.GetPropertyValue("ProjectAssetsFile");
        if (string.IsNullOrEmpty(targetFramework) || string.IsNullOrEmpty(assetsPath) || !File.Exists(assetsPath))
        {
            return null;
        }

        using var assets = JsonDocument.Parse(File.ReadAllBytes(assetsPath));
        var paths = PackageCompileAssets(
            assets.RootElement,
            targetFramework,
            project.GetPropertyValue("TargetFrameworkMoniker"));
        if (paths is null)
        {
            return null;
        }

        if (FindTargetingPack(project, targetFramework, assets.RootElement) is { } pack)
        {
            paths.AddRange(Directory.EnumerateFiles(pack, "*.dll"));
        }

        foreach (var reference in project.GetItems("Reference"))
        {
            var hintPath = reference.GetMetadataValue("HintPath");
            if (!string.IsNullOrEmpty(hintPath))
            {
                var fullPath = Path.GetFullPath(Path.Combine(project.Directory, hintPath));
                if (File.Exists(fullPath))
                {
                    paths.Add(fullPath);
                }
            }
        }

        return [.. paths.Distinct(StringComparer.OrdinalIgnoreCase)];
    }

    /// <summary>
    /// The compile assets restore chose for one target framework.
    /// </summary>
    /// <remarks>
    /// <c>targets</c> keys are the framework alias in current assets files and
    /// the framework moniker in older ones, with a <c>/rid</c> suffix on
    /// runtime-specific entries. ProjectReferences are skipped: their output
    /// does not exist before a build.
    /// </remarks>
    internal static List<string>? PackageCompileAssets(
        JsonElement assets,
        string targetFramework,
        string targetFrameworkMoniker)
    {
        if (!assets.TryGetProperty("targets", out var targets) ||
            !assets.TryGetProperty("libraries", out var libraries) ||
            !assets.TryGetProperty("packageFolders", out var packageFolders))
        {
            return null;
        }

        var target = targets.EnumerateObject()
            .Where(entry => !entry.Name.Contains('/'))
            .FirstOrDefault(entry =>
                string.Equals(entry.Name, targetFramework, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(entry.Name, targetFrameworkMoniker, StringComparison.OrdinalIgnoreCase));
        if (target.Value.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        var folders = packageFolders.EnumerateObject().Select(folder => folder.Name).ToList();
        var paths = new List<string>();

        foreach (var library in target.Value.EnumerateObject())
        {
            if (library.Value.TryGetProperty("type", out var type) && type.GetString() == "project")
            {
                continue;
            }

            if (!library.Value.TryGetProperty("compile", out var compile) ||
                !libraries.TryGetProperty(library.Name, out var libraryInfo) ||
                !libraryInfo.TryGetProperty("path", out var libraryPath) ||
                libraryPath.GetString() is not { } relativePath)
            {
                continue;
            }

            foreach (var asset in compile.EnumerateObject())
            {
                // NuGet's marker for "this package has nothing to compile against".
                if (asset.Name.EndsWith("_._", StringComparison.Ordinal))
                {
                    continue;
                }

                var fullPath = folders
                    .Select(folder => Path.Combine(folder, relativePath, asset.Name))
                    .FirstOrDefault(File.Exists);
                if (fullPath is not null)
                {
                    paths.Add(fullPath);
                }
            }
        }

        return paths;
    }

    /// <summary>
    /// The <c>packs</c> directory of the SDK that ran restore, which need not be
    /// the one MSBuildLocator chose for evaluation.
    /// </summary>
    private static string? RestoreSdkPacks(JsonElement assets)
    {
        if (!assets.TryGetProperty("project", out var project) ||
            !project.TryGetProperty("frameworks", out var frameworks))
        {
            return null;
        }

        foreach (var framework in frameworks.EnumerateObject())
        {
            // <dotnet>/sdk/<version>/PortableRuntimeIdentifierGraph.json
            if (framework.Value.TryGetProperty("runtimeIdentifierGraphPath", out var graphPath) &&
                graphPath.GetString() is { } path &&
                Path.GetDirectoryName(Path.GetDirectoryName(Path.GetDirectoryName(path))) is { } dotnetRoot)
            {
                return Path.Combine(dotnetRoot, "packs");
            }
        }

        return null;
    }

    /// <remarks>
    /// Searches the evaluating SDK, the SDK that ran restore, and the package
    /// folders, where restore downloads a pack the SDK does not ship.
    /// </remarks>
    private static string? FindTargetingPack(ProjectInstance project, string targetFramework, JsonElement assets)
    {
        var version = project.GetItems("KnownFrameworkReference")
            .FirstOrDefault(item =>
                item.EvaluatedInclude == "Microsoft.NETCore.App" &&
                string.Equals(item.GetMetadataValue("TargetFramework"), targetFramework, StringComparison.OrdinalIgnoreCase))
            ?.GetMetadataValue("TargetingPackVersion");

        var packageFolders = assets.TryGetProperty("packageFolders", out var folders)
            ? folders.EnumerateObject().Select(folder => Path.Combine(folder.Name, "microsoft.netcore.app.ref"))
            : [];

        var roots = new[]
            {
                project.GetPropertyValue("NetCoreTargetingPackRoot"),
                RestoreSdkPacks(assets)
            }
            .Where(root => !string.IsNullOrEmpty(root))
            .Select(root => Path.Combine(root!, "Microsoft.NETCore.App.Ref"))
            .Concat(packageFolders)
            .Where(Directory.Exists)
            .ToList();

        if (!string.IsNullOrEmpty(version))
        {
            var exact = roots
                .Select(root => Path.Combine(root, version, "ref", targetFramework))
                .FirstOrDefault(Directory.Exists);
            if (exact is not null)
            {
                return exact;
            }
        }

        // Any pack for the same framework binds attributes the same way.
        return roots
            .SelectMany(Directory.EnumerateDirectories)
            .Select(directory => Path.Combine(directory, "ref", targetFramework))
            .Where(Directory.Exists)
            .OrderByDescending(directory => directory, StringComparer.Ordinal)
            .FirstOrDefault();
    }
}
