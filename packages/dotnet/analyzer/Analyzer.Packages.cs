using System.Text.Json;
using Microsoft.Build.Execution;
using Microsoft.Build.Graph;
using MsbuildAnalyzer.Models;

namespace MsbuildAnalyzer;

public static partial class Analyzer
{
    private const string UnspecifiedVersion = "unspecified";

    private sealed record ResolvedPackage(string Id, string Version, bool Direct);

    /// <summary>
    /// A project's external node names, and the state of the restore they were read from.
    /// </summary>
    private sealed record ProjectPackages(
        List<string> Direct,
        List<string> All,
        string ExtensionsDirectory,
        string AssetsFile,
        long? AssetsModified);

    /// <summary>
    /// Resolves the packages of every project and names their external nodes. A package the
    /// workspace resolves to one version is <c>nuget:&lt;id&gt;</c>; otherwise each version is
    /// <c>nuget:&lt;id&gt;@&lt;version&gt;</c>.
    /// </summary>
    private static (Dictionary<string, ProjectPackages> ByProject, SortedDictionary<string, ExternalNode> Nodes) CollectPackages(
        IReadOnlyDictionary<string, List<ProjectGraphNode>> nodesByPath)
    {
        var resolved = nodesByPath.ToDictionary(pair => pair.Key, pair =>
        {
            var primary = SelectPrimaryNode(OrderNodes(pair.Value)).ProjectInstance;
            var extensionsDirectory = Path.GetFullPath(Path.Combine(
                Path.GetDirectoryName(pair.Key)!, CollectProperties(primary).ProjectExtensionsPath));
            var assets = new FileInfo(Path.Combine(extensionsDirectory, "project.assets.json"));
            // Read before the contents, so a restore that lands in between leaves the analysis stale.
            long? modified = assets.Exists
                ? new DateTimeOffset(assets.LastWriteTimeUtc).ToUnixTimeMilliseconds()
                : null;
            // The outer build of a multi-targeted project has no TargetFramework, so conditions
            // on it admit packages that no framework references.
            var frameworkNodes = pair.Value
                .Where(node => !string.IsNullOrEmpty(node.ProjectInstance.GetPropertyValue("TargetFramework")))
                .ToList();
            var packages = ResolvePackages(
                (frameworkNodes.Count > 0 ? frameworkNodes : pair.Value)
                    .SelectMany(node => CollectPackageReferences(node.ProjectInstance)),
                assets.Exists ? ReadRestoredPackages(assets.FullName) : []);
            return (Packages: packages, ExtensionsDirectory: extensionsDirectory, AssetsFile: assets.FullName, Modified: modified);
        });

        var nodes = new SortedDictionary<string, ExternalNode>(StringComparer.Ordinal);
        var names = new Dictionary<(string Id, string Version), string>();
        foreach (var group in resolved.Values.SelectMany(project => project.Packages)
            .GroupBy(package => package.Id, StringComparer.OrdinalIgnoreCase))
        {
            // Package ids are case-insensitive, and projects can spell one differently.
            var packageName = $"nuget:{group.Select(package => package.Id).Min(StringComparer.Ordinal)}";
            var versions = group.Select(package => package.Version).Distinct().ToList();
            foreach (var version in versions)
            {
                var name = versions.Count == 1 ? packageName : $"{packageName}@{version}";
                nodes[name] = new ExternalNode
                {
                    Name = name,
                    Data = new ExternalNodeData { Version = version, PackageName = packageName }
                };
                names[(group.Key.ToLowerInvariant(), version)] = name;
            }
        }

        List<string> NamesOf(IEnumerable<ResolvedPackage> packages) =>
            packages.Select(package => names[(package.Id.ToLowerInvariant(), package.Version)])
                .Distinct().Order(StringComparer.Ordinal).ToList();

        return (resolved.ToDictionary(pair => pair.Key, pair => new ProjectPackages(
            NamesOf(pair.Value.Packages.Where(package => package.Direct)),
            NamesOf(pair.Value.Packages),
            pair.Value.ExtensionsDirectory,
            pair.Value.AssetsFile,
            pair.Value.Modified)), nodes);
    }

    /// <summary>
    /// The restored packages, plus each direct reference the restore does not cover.
    /// </summary>
    private static List<ResolvedPackage> ResolvePackages(
        IEnumerable<PackageReference> references,
        List<(string Id, string Version)> restored)
    {
        var direct = references.Where(reference => reference.Include.Length > 0).ToList();
        var directIds = direct.Select(reference => reference.Include).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var restoredIds = restored.Select(package => package.Id).ToHashSet(StringComparer.OrdinalIgnoreCase);
        return restored
            .Select(package => new ResolvedPackage(package.Id, package.Version, directIds.Contains(package.Id)))
            .Concat(direct
                .Where(reference => !restoredIds.Contains(reference.Include))
                .Select(reference => new ResolvedPackage(reference.Include, reference.Version ?? UnspecifiedVersion, true)))
            .ToList();
    }

    private static List<(string Id, string Version)> ReadRestoredPackages(string assetsFile)
    {
        try
        {
            using var stream = File.OpenRead(assetsFile);
            using var document = JsonDocument.Parse(stream);
            return document.RootElement.GetProperty("libraries").EnumerateObject()
                .Where(library => library.Value.GetProperty("type").GetString() == "package")
                .Select(library => library.Name.Split('/', 2))
                .Select(parts => (parts[0], parts[1]))
                .ToList();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException
            or KeyNotFoundException or InvalidOperationException or IndexOutOfRangeException)
        {
            Console.Error.WriteLine(
                $"Warning: using only direct package references because '{assetsFile}' could not be read: {ex.Message}");
            return [];
        }
    }

    /// <summary>
    /// The evaluated package references. Under Central Package Management the version is on
    /// the matching <c>PackageVersion</c> item unless the reference overrides it.
    /// </summary>
    private static List<PackageReference> CollectPackageReferences(ProjectInstance project)
    {
        var central = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        var centrallyManaged = project.GetPropertyValue("ManagePackageVersionsCentrally")
            .Equals("true", StringComparison.OrdinalIgnoreCase);
        if (centrallyManaged)
        {
            foreach (var item in project.GetItems("PackageVersion"))
            {
                central[item.EvaluatedInclude] = item.GetMetadataValue("Version");
            }
        }

        return project.GetItems("PackageReference").Select(item => new PackageReference
        {
            Include = item.EvaluatedInclude,
            Version = new[]
            {
                centrallyManaged ? item.GetMetadataValue("VersionOverride") : null,
                item.GetMetadataValue("Version"),
                central.GetValueOrDefault(item.EvaluatedInclude)
            }.FirstOrDefault(version => !string.IsNullOrEmpty(version))
        }).ToList();
    }
}
