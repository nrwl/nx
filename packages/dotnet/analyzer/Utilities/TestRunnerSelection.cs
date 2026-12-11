using System.Text.Json;

namespace MsbuildAnalyzer.Utilities;

/// <summary>
/// Reads which test runner <c>dotnet test</c> will use for a project.
/// </summary>
public static class TestRunnerSelection
{
    private static readonly JsonDocumentOptions GlobalJsonOptions = new()
    {
        AllowTrailingCommas = true,
        CommentHandling = JsonCommentHandling.Skip
    };

    /// <summary>
    /// Whether the <c>global.json</c> governing <paramref name="projectDirectory"/>
    /// sets <c>test.runner</c> to Microsoft.Testing.Platform.
    /// </summary>
    /// <remarks>
    /// The SDK reads the nearest <c>global.json</c> walking up from the
    /// directory <c>dotnet test</c> runs in, which for these targets is the
    /// project root. A file that cannot be read or parsed selects nothing, so
    /// the project keeps its unsplit target.
    /// </remarks>
    public static bool GlobalJsonSelectsTestingPlatform(string projectDirectory)
    {
        for (var directory = new DirectoryInfo(projectDirectory); directory is not null; directory = directory.Parent)
        {
            var path = Path.Combine(directory.FullName, "global.json");
            if (!File.Exists(path))
            {
                continue;
            }

            try
            {
                using var document = JsonDocument.Parse(File.ReadAllText(path), GlobalJsonOptions);
                return document.RootElement.ValueKind == JsonValueKind.Object &&
                       document.RootElement.TryGetProperty("test", out var test) &&
                       test.ValueKind == JsonValueKind.Object &&
                       test.TryGetProperty("runner", out var runner) &&
                       runner.ValueKind == JsonValueKind.String &&
                       string.Equals(runner.GetString(), "Microsoft.Testing.Platform", StringComparison.OrdinalIgnoreCase);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
            {
                return false;
            }
        }

        return false;
    }
}
