using System.Text.RegularExpressions;
using MsbuildAnalyzer.Models;

namespace MsbuildAnalyzer.Utilities;

/// <summary>
/// Path helper methods for TargetBuilder.
///
/// Path helpers return fully-qualified output paths prefixed with a location
/// token Nx understands: <c>{projectRoot}/…</c> for paths inside the project
/// directory (the MSBuild default) and <c>{workspaceRoot}/…</c> for paths that
/// escape the project directory but remain inside the workspace (for example
/// a centralized <c>dist/</c> folder configured via <c>Directory.Build.props</c>).
/// Paths that escape the workspace cannot be expressed as Nx outputs, so the
/// helpers return <c>null</c> for that case and callers filter them out.
/// </summary>
public static partial class TargetBuilder
{
    /// <summary>
    /// Resolves a raw MSBuild path string to an Nx-prefixed output path.
    /// - Relative paths are treated as project-relative (MSBuild convention)
    ///   and returned with a <c>{projectRoot}/</c> prefix.
    /// - Absolute paths under the project directory are returned relative to
    ///   the project directory with a <c>{projectRoot}/</c> prefix.
    /// - Absolute paths elsewhere in the workspace are returned relative to
    ///   the workspace root with a <c>{workspaceRoot}/</c> prefix.
    /// - Absolute paths outside the workspace cannot be expressed as Nx
    ///   outputs and return <c>null</c> so callers can drop them.
    /// </summary>
    private static string? ResolvePath(string path, string projectDirectory, string workspaceRoot)
    {
        if (string.IsNullOrEmpty(path))
        {
            return null;
        }

        // Relative paths are project-relative (MSBuild convention). Anchor them
        // and fall through so `.` and `..` normalize like absolute paths.
        if (!Path.IsPathRooted(path))
        {
            path = Path.Combine(projectDirectory, path.Replace('\\', '/'));
        }

        var normalizedPath = Path.GetFullPath(path);
        var normalizedProject = Path.GetFullPath(projectDirectory);
        var normalizedWorkspace = Path.GetFullPath(workspaceRoot);

        if (IsUnder(normalizedPath, normalizedProject))
        {
            var relative = Path.GetRelativePath(normalizedProject, normalizedPath)
                .Replace('\\', '/').TrimEnd('/');
            return relative == "." || string.IsNullOrEmpty(relative)
                ? "{projectRoot}"
                : $"{{projectRoot}}/{relative}";
        }

        if (IsUnder(normalizedPath, normalizedWorkspace))
        {
            var relative = Path.GetRelativePath(normalizedWorkspace, normalizedPath)
                .Replace('\\', '/').TrimEnd('/');
            return relative == "." || string.IsNullOrEmpty(relative)
                ? "{workspaceRoot}"
                : $"{{workspaceRoot}}/{relative}";
        }

        // Absolute path outside the workspace cannot be tokenized as an Nx
        // output. Drop it rather than emit something Nx can't honour.
        return null;
    }

    /// <summary>
    /// Compares resolved directories case-insensitively, as Windows and macOS resolve them, so
    /// an ownership check never treats two spellings of one directory as separate.
    /// </summary>
    private static bool IsSameOrUnder(string path, string directory) =>
        path.Equals(directory, StringComparison.OrdinalIgnoreCase) ||
        path.StartsWith($"{directory}/", StringComparison.OrdinalIgnoreCase);

    /// <summary>
    /// Returns true when <paramref name="candidate"/> is the same as, or a
    /// descendant of, <paramref name="parent"/>. Uses path-aware comparison so
    /// a prefix like <c>/foo</c> does not match <c>/foobar</c>.
    /// </summary>
    private static bool IsUnder(string candidate, string parent)
    {
        if (candidate.Equals(parent, StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        var parentWithSep = parent.EndsWith(Path.DirectorySeparatorChar) || parent.EndsWith(Path.AltDirectorySeparatorChar)
            ? parent
            : parent + Path.DirectorySeparatorChar;

        return candidate.StartsWith(parentWithSep, StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// Gets the artifacts root path relative to the workspace root (defaults to "artifacts").
    /// Used when constructing paths under the artifacts output layout. Returns
    /// <c>null</c> when the configured path lives outside the workspace, since
    /// Nx outputs must be expressible relative to <c>{workspaceRoot}</c>.
    /// </summary>
    private static string? GetArtifactsRelativePath(EvaluatedProperties properties, string workspaceRoot)
    {
        var artifactsPath = properties.ArtifactsPath ?? "artifacts";
        if (!Path.IsPathRooted(artifactsPath))
        {
            return artifactsPath.Replace('\\', '/').TrimEnd('/');
        }

        var normalizedPath = Path.GetFullPath(artifactsPath);
        var normalizedWorkspaceRoot = Path.GetFullPath(workspaceRoot);

        if (IsUnder(normalizedPath, normalizedWorkspaceRoot))
        {
            return Path.GetRelativePath(normalizedWorkspaceRoot, normalizedPath)
                .Replace('\\', '/').TrimEnd('/');
        }

        return null;
    }

    /// <summary>
    /// Strips common configuration names from the end of a path segment.
    /// Handles Debug/Release as magic strings for configuration-agnostic caching.
    /// </summary>
    private static string StripConfiguration(string path)
    {
        if (string.IsNullOrEmpty(path))
        {
            return path;
        }

        // Normalize path separators
        var normalizedPath = path.Replace('\\', '/').TrimEnd('/');
        var segments = normalizedPath.Split('/');

        // Check if the last segment is a configuration name
        if (segments.Length > 0)
        {
            var lastSegment = segments[^1];
            if (lastSegment.Equals("Debug", StringComparison.OrdinalIgnoreCase) ||
                lastSegment.Equals("Release", StringComparison.OrdinalIgnoreCase))
            {
                // Remove the configuration segment
                return string.Join("/", segments[..^1]);
            }
        }

        return normalizedPath;
    }

    /// <summary>
    /// Builds an artifacts-layout subdirectory from the names MSBuild evaluated,
    /// rather than hard-coding them: every segment
    /// (<c>ArtifactsPath</c>, the output name, <c>ArtifactsProjectName</c>) is
    /// overridable, and <c>ArtifactsProjectName</c> defaults to
    /// <c>MSBuildProjectName</c>, which is not the Nx project name.
    /// The pivot segment is deliberately omitted so one output covers every
    /// configuration. Returns <c>null</c> when the path escapes the workspace.
    /// </summary>
    private static string? GetArtifactsSubdirectory(
        EvaluatedProperties properties,
        string workspaceRoot,
        string outputName,
        bool includeProjectName)
    {
        var artifactsPath = GetArtifactsRelativePath(properties, workspaceRoot);
        if (artifactsPath is null)
        {
            return null;
        }

        var path = $"{{workspaceRoot}}/{artifactsPath}/{outputName}";

        if (!includeProjectName)
        {
            return path;
        }

        var artifactsProjectName = properties.ArtifactsProjectName
            ?? properties.MSBuildProjectName;

        return string.IsNullOrEmpty(artifactsProjectName) ? path : $"{path}/{artifactsProjectName}";
    }

    /// <summary>
    /// Gets the output directory path for build outputs, as a fully-qualified
    /// Nx-prefixed string. Handles both traditional and artifacts layouts.
    /// Returns <c>null</c> when the path lives outside the workspace.
    /// </summary>
    private static string? GetOutputPath(EvaluatedProperties properties, string projectDirectory, string workspaceRoot)
    {
        var baseOutputPath = properties.BaseOutputPath;
        if (!string.IsNullOrEmpty(baseOutputPath))
        {
            return ResolvePath(baseOutputPath, projectDirectory, workspaceRoot);
        }

        var outputPath = properties.OutputPath
            ?? properties.OutDir
            ?? "bin";

        var resolved = ResolvePath(outputPath, projectDirectory, workspaceRoot);
        return resolved is null ? null : StripConfiguration(resolved);
    }

    /// <summary>
    /// Gets the intermediate output directory path (obj), as a fully-qualified
    /// Nx-prefixed string. Returns <c>null</c> when the path lives outside the
    /// workspace.
    /// </summary>
    private static string? GetIntermediateOutputPath(EvaluatedProperties properties, string projectDirectory, string workspaceRoot)
    {
        var baseIntermediatePath = properties.BaseIntermediateOutputPath;
        if (!string.IsNullOrEmpty(baseIntermediatePath))
        {
            return ResolvePath(baseIntermediatePath, projectDirectory, workspaceRoot);
        }

        var intermediatePath = properties.IntermediateOutputPath ?? "obj";

        var resolved = ResolvePath(intermediatePath, projectDirectory, workspaceRoot);
        return resolved is null ? null : StripConfiguration(resolved);
    }

    /// <summary>
    /// Outputs for the intermediate directory minus the files only
    /// <c>dotnet restore</c> writes: project.assets.json, project.nuget.cache,
    /// project.packagespec.json, and the per-project *.nuget.g.props, *.nuget.g.targets
    /// and *.nuget.dgspec.json. restore is not cached and runs outside the task chain,
    /// so build, publish and pack must not capture them: a cache hit would replay
    /// another machine's project.assets.json, absolute packages path and all, over the
    /// local restore. They are matched at any depth because NuGet writes them to
    /// RestoreOutputPath, which defaults to MSBuildProjectExtensionsPath and can be
    /// pointed at a subdirectory of obj. That keeps nested products out of the
    /// dependent-output hash; the cache copy drops them only at the obj root,
    /// because expandOutputs hands a matched directory to the copier and the copy
    /// re-applies no globs. Everything else under obj, including the
    /// per-configuration and per-framework build output, stays captured.
    /// The directory is declared as a glob, not a bare path, because of how Nx
    /// hashes dependent outputs: a bare directory is walked wholesale with nothing
    /// subtracted, and a negated literal path is treated as a root of its own and
    /// added back. Exclusions with a wildcard segment partition to the same root as
    /// the glob and are the one shape that path honours.
    /// </summary>
    private static string[] GetIntermediateOutputs(string? intermediatePath)
    {
        if (intermediatePath is null)
        {
            return [];
        }

        var obj = intermediatePath.TrimEnd('/');
        return
        [
            $"{obj}/**/*",
            $"!{obj}/**/project.assets.json",
            $"!{obj}/**/project.nuget.cache",
            $"!{obj}/**/project.packagespec.json",
            $"!{obj}/**/*.nuget.dgspec.json",
            $"!{obj}/**/*.nuget.g.props",
            $"!{obj}/**/*.nuget.g.targets",
        ];
    }

    /// <summary>
    /// Gets the publish output directory path, as a fully-qualified Nx-prefixed
    /// string. Returns <c>null</c> when the path lives outside the workspace.
    /// </summary>
    private static string? GetPublishDir(EvaluatedProperties properties, string? defaultConfiguration, string projectDirectory, string workspaceRoot)
    {
        if (properties.UsesArtifactsOutput)
        {
            // PublishDir carries the pivot (…/publish/<project>/debug), which is
            // per-configuration. Declare its parent so one output covers every
            // configuration, as the bin and obj outputs do.
            return GetArtifactsSubdirectory(
                properties,
                workspaceRoot,
                properties.ArtifactsPublishOutputName ?? "publish",
                includeProjectName: true);
        }

        // PublishDir (e.g. "bin/Debug/publish") is evaluated by MSBuild at the
        // project's default Configuration, but the publish target runs with the
        // Configuration in `properties` (Release). Rewrite the configuration
        // segment so the declared output matches where the publish actually lands.
        var publishDir = properties.PublishDir;
        if (!string.IsNullOrEmpty(publishDir))
        {
            var resolved = ResolvePath(publishDir, projectDirectory, workspaceRoot);
            return ApplyConfiguration(resolved, defaultConfiguration, properties.Configuration);
        }

        var outputPath = GetOutputPath(properties, projectDirectory, workspaceRoot);
        return outputPath is null ? null : $"{outputPath.TrimEnd('/')}/publish";
    }

    /// <summary>
    /// Rewrites the segments MSBuild produced from <paramref name="defaultConfiguration"/>
    /// to <paramref name="targetConfiguration"/>. Used for paths (like PublishDir) that
    /// MSBuild evaluates at the project's default configuration but a target consumes at
    /// another. Matching the evaluated default exactly, rather than any Debug/Release
    /// segment, leaves a directory that merely happens to be named `release` alone.
    /// A no-op when either configuration is unknown.
    /// </summary>
    private static string? ApplyConfiguration(string? path, string? defaultConfiguration, string? targetConfiguration)
    {
        if (string.IsNullOrEmpty(path)
            || string.IsNullOrEmpty(defaultConfiguration)
            || string.IsNullOrEmpty(targetConfiguration))
        {
            return path;
        }

        // Segment 0 is the {projectRoot}/{workspaceRoot} token every ResolvePath
        // result carries, and a Configuration value could otherwise match it.
        var segments = path.Split('/');
        for (var i = 1; i < segments.Length; i++)
        {
            if (segments[i].Equals(defaultConfiguration, StringComparison.Ordinal))
            {
                segments[i] = targetConfiguration;
            }
        }

        return string.Join('/', segments);
    }

    /// <summary>
    /// Gets the package output directory path, as a fully-qualified Nx-prefixed
    /// string. Returns <c>null</c> when the path lives outside the workspace.
    /// </summary>
    private static string? GetPackageOutputPath(EvaluatedProperties properties, string? defaultConfiguration, string projectDirectory, string workspaceRoot)
    {
        if (properties.UsesArtifactsOutput)
        {
            // The package layout has no per-project segment.
            return GetArtifactsSubdirectory(
                properties,
                workspaceRoot,
                properties.ArtifactsPackageOutputName ?? "package",
                includeProjectName: false);
        }

        // PackageOutputPath is evaluated at the project's default Configuration,
        // but pack runs at the Configuration in `properties` (Release). Rewrite
        // the configuration segment so the declared output matches where the
        // .nupkg lands, as GetPublishDir does for PublishDir.
        var packageOutputPath = properties.PackageOutputPath;
        if (!string.IsNullOrEmpty(packageOutputPath))
        {
            var resolved = ResolvePath(packageOutputPath, projectDirectory, workspaceRoot);
            return ApplyConfiguration(resolved, defaultConfiguration, properties.Configuration);
        }

        return GetOutputPath(properties, projectDirectory, workspaceRoot);
    }

    /// <summary>
    /// Gets the directory Microsoft.Extensions.ApiDescription.Server writes the
    /// generated OpenAPI documents to, as a fully-qualified Nx-prefixed string.
    /// The property may point anywhere, so it resolves under the same rules as
    /// the other outputs. Returns <c>null</c> when the property is unset or the
    /// path lives outside the workspace.
    /// </summary>
    private static string? GetOpenApiDocumentsDirectory(EvaluatedProperties properties, string projectDirectory, string workspaceRoot)
    {
        var openApiDocumentsDirectory = properties.OpenApiDocumentsDirectory;
        return string.IsNullOrEmpty(openApiDocumentsDirectory)
            ? null
            : ResolvePath(openApiDocumentsDirectory, projectDirectory, workspaceRoot);
    }

    /// <summary>
    /// Gets globs matching the OpenAPI documents dotnet-getdocument writes for
    /// this project: <c>&lt;stem&gt;.json</c> for the default document and
    /// <c>&lt;stem&gt;_&lt;document&gt;.json</c> for every other registered one, where
    /// the stem comes from <see cref="GetOpenApiDocumentFileName"/>.
    /// Globs rather than the directory: the directory may be the project root
    /// (the value the ASP.NET Core docs recommend) or shared with other projects.
    /// Two globs rather than <c>&lt;stem&gt;*.json</c>: the latter would also claim
    /// siblings that merely share the prefix, and a declared output is removed
    /// and rewritten on cache restore.
    /// Returns an empty array when the directory is already covered by an output.
    /// </summary>
    private static string[] GetOpenApiDocumentsOutputs(
        EvaluatedProperties properties,
        string fileName,
        string projectDirectory,
        string workspaceRoot,
        params string?[] coveredDirectories)
    {
        var directory = GetOpenApiDocumentsDirectory(properties, projectDirectory, workspaceRoot);
        if (directory is null || coveredDirectories.Contains(directory))
        {
            return [];
        }

        var stem = GetOpenApiDocumentFileName(properties, fileName);
        return [$"{directory}/{stem}.json", $"{directory}/{stem}_*.json"];
    }

    /// <summary>
    /// Matches the <c>--file-name</c> option inside
    /// <c>$(OpenApiGenerateDocumentsOptions)</c>, which the package appends to the
    /// dotnet-getdocument command verbatim. The tool accepts
    /// <c>--file-name v</c>, <c>--file-name=v</c> and <c>--file-name:v</c>, and
    /// rejects any value outside <c>[A-Za-z0-9_-]</c>, so the value never has
    /// spaces to quote around.
    /// </summary>
    private static readonly Regex OpenApiFileNameOption = new(
        @"--file-name[=:\s]\s*""?(?<name>[^\s""]+)""?",
        RegexOptions.Compiled);

    /// <summary>
    /// Gets the file name stem dotnet-getdocument writes documents under:
    /// <c>&lt;stem&gt;.json</c> for the default document and
    /// <c>&lt;stem&gt;_&lt;document&gt;.json</c> for the rest. The stem is the project
    /// name unless <c>$(OpenApiGenerateDocumentsOptions)</c> overrides it with
    /// <c>--file-name</c>.
    /// </summary>
    private static string GetOpenApiDocumentFileName(EvaluatedProperties properties, string fileName)
    {
        var options = properties.OpenApiGenerateDocumentsOptions;
        if (!string.IsNullOrWhiteSpace(options))
        {
            var match = OpenApiFileNameOption.Match(options);
            if (match.Success)
            {
                return match.Groups["name"].Value;
            }
        }

        return Path.GetFileNameWithoutExtension(fileName);
    }

    /// <summary>
    /// Gets the test results directory path, as a fully-qualified Nx-prefixed
    /// string. Returns <c>null</c> when the path lives outside the workspace.
    /// </summary>
    private static string? GetTestResultsDirectory(EvaluatedProperties properties, string projectName, string projectDirectory, string workspaceRoot)
    {
        if (properties.UsesArtifactsOutput)
        {
            var artifactsPath = GetArtifactsRelativePath(properties, workspaceRoot);
            return artifactsPath is null ? null : $"{{workspaceRoot}}/{artifactsPath}/TestResults/{projectName}";
        }

        var testResultsDir = properties.TestResultsDirectory;
        if (!string.IsNullOrEmpty(testResultsDir))
        {
            return ResolvePath(testResultsDir, projectDirectory, workspaceRoot);
        }

        return "{projectRoot}/TestResults";
    }

    /// <summary>
    /// Gets the shared base every split test task's results directory is
    /// built from, as both the Nx-prefixed output path and the path to
    /// resolve <c>--results-directory</c> against. Each task appends its own
    /// unit id to these.
    /// </summary>
    /// <remarks>
    /// Each task needs its own subdirectory. If they all shared the project's
    /// TestResults directory, every task would declare the whole directory as
    /// its output and replaying one from cache would restore the others' results
    /// too.
    ///
    /// The two paths differ because the CLI argument is resolved against the
    /// task's working directory (the project root) while the Nx output may be
    /// anchored at the workspace root — which is what the artifacts-output and
    /// custom-TestResultsDirectory layouts produce.
    ///
    /// Returns null when the base results directory lies outside the workspace,
    /// matching <see cref="GetTestResultsDirectory"/>. This is a property of the
    /// project, not any individual unit — resolved once here rather than
    /// recomputed (and always agreeing with itself) once per unit.
    /// </remarks>
    private static (string NxBaseDirectory, string CwdRelativeBase)? GetAtomizedTestResultsBase(
        EvaluatedProperties properties,
        string projectName,
        string projectDirectory,
        string workspaceRoot)
    {
        var baseDirectory = GetTestResultsDirectory(properties, projectName, projectDirectory, workspaceRoot);
        if (baseDirectory is null)
        {
            return null;
        }

        // The common case: results live under the project, so the argument is
        // just the tail of the same path.
        if (TryStripRootToken(baseDirectory, "{projectRoot}", out var underProject))
        {
            return (baseDirectory, AsCwdRelative(underProject));
        }

        // Otherwise the directory is workspace-anchored; walk back up to the
        // workspace root from the project directory to reach it.
        if (TryStripRootToken(baseDirectory, "{workspaceRoot}", out var underWorkspace))
        {
            var projectRelativeToWorkspace = Path
                .GetRelativePath(workspaceRoot, projectDirectory)
                .Replace('\\', '/');
            var upToWorkspaceRoot = projectRelativeToWorkspace is "." or ""
                ? string.Empty
                : string.Concat(Enumerable.Repeat("../", projectRelativeToWorkspace.Split('/').Length));

            return (baseDirectory, AsCwdRelative($"{upToWorkspaceRoot}{underWorkspace}"));
        }

        return null;
    }

    /// <summary>
    /// Whether a resolved results directory is a root token followed only by
    /// ordinary path segments, with no traversal and nothing a shell would
    /// reinterpret.
    /// </summary>
    /// <remarks>
    /// The value is interpolated into <c>--results-directory</c>, which Nx joins
    /// into a command string and runs through a shell, so one this builder
    /// cannot express safely is refused rather than escaped — the same
    /// fail-closed choice <c>AddAtomizedTestTargets</c> makes for a unit id it
    /// cannot use.
    ///
    /// A space is allowed because the argument is emitted already quoted, so it
    /// cannot split the value; the rejected characters are the ones a shell
    /// would still act on inside those quotes.
    /// </remarks>
    private static bool IsPlainResultsDirectory(string nxBaseDirectory)
    {
        var segments = nxBaseDirectory.Split('/');

        if (segments[0] is not ("{projectRoot}" or "{workspaceRoot}"))
        {
            return false;
        }

        return segments.Skip(1).All(segment =>
            segment.Length > 0 &&
            segment != ".." &&
            segment.All(c => char.IsAsciiLetterOrDigit(c) || c is '.' or '_' or '-' or ' '));
    }

    /// <summary>
    /// Strips a leading <c>{projectRoot}</c>/<c>{workspaceRoot}</c> token,
    /// matching the bare token as well as one followed by a path segment.
    /// </summary>
    /// <remarks>
    /// <see cref="ResolvePath"/> emits the bare form when the results directory
    /// resolves to the project or workspace root itself.
    /// </remarks>
    private static bool TryStripRootToken(string path, string token, out string remainder)
    {
        if (string.Equals(path, token, StringComparison.Ordinal))
        {
            remainder = string.Empty;
            return true;
        }

        if (path.StartsWith($"{token}/", StringComparison.Ordinal))
        {
            remainder = path[(token.Length + 1)..];
            return true;
        }

        remainder = string.Empty;
        return false;
    }

    /// <summary>
    /// Normalizes a path the task's <c>--results-directory</c> is resolved
    /// against, so that callers can append <c>/{unit id}</c> to it.
    /// </summary>
    /// <remarks>
    /// An empty string would make that append absolute, and a trailing slash
    /// would double it.
    /// </remarks>
    private static string AsCwdRelative(string path)
    {
        var trimmed = path.TrimEnd('/');
        return trimmed.Length == 0 ? "." : trimmed;
    }
}
