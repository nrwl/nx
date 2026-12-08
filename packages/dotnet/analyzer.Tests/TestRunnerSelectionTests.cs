using MsbuildAnalyzer.Utilities;
using Xunit;

namespace MsbuildAnalyzer.Tests;

public sealed class TestRunnerSelectionTests : IDisposable
{
    private readonly string root =
        Path.Combine(Path.GetTempPath(), "nx-dotnet-runner-" + Guid.NewGuid().ToString("n"));

    private readonly string project;

    public TestRunnerSelectionTests()
    {
        project = Path.Combine(root, "apps", "Tests");
        Directory.CreateDirectory(project);
    }

    public void Dispose() => Directory.Delete(root, recursive: true);

    private void WriteGlobalJson(string directory, string content) =>
        File.WriteAllText(Path.Combine(directory, "global.json"), content);

    [Fact]
    public void PlatformRunner_IsSelected()
    {
        WriteGlobalJson(root, """{ "test": { "runner": "Microsoft.Testing.Platform" } }""");

        Assert.True(TestRunnerSelection.GlobalJsonSelectsTestingPlatform(project));
    }

    [Fact]
    public void CommentsAndTrailingCommas_AreAccepted()
    {
        WriteGlobalJson(root, """
            {
              // the SDK tolerates both
              "test": { "runner": "Microsoft.Testing.Platform", },
            }
            """);

        Assert.True(TestRunnerSelection.GlobalJsonSelectsTestingPlatform(project));
    }

    [Fact]
    public void VSTestRunner_IsNotSelected()
    {
        WriteGlobalJson(root, """{ "test": { "runner": "VSTest" } }""");

        Assert.False(TestRunnerSelection.GlobalJsonSelectsTestingPlatform(project));
    }

    [Fact]
    public void NearestGlobalJson_Wins()
    {
        WriteGlobalJson(root, """{ "test": { "runner": "Microsoft.Testing.Platform" } }""");
        WriteGlobalJson(project, """{ "sdk": { "version": "10.0.100" } }""");

        Assert.False(TestRunnerSelection.GlobalJsonSelectsTestingPlatform(project));
    }

    [Theory]
    [InlineData("""{ "sdk": { "version": "10.0.100" } }""")]
    [InlineData("""{ "test": "Microsoft.Testing.Platform" }""")]
    [InlineData("""{ "test": { "runner": 1 } }""")]
    [InlineData("[]")]
    [InlineData("not json")]
    public void AnythingElse_IsNotSelected(string content)
    {
        WriteGlobalJson(root, content);

        Assert.False(TestRunnerSelection.GlobalJsonSelectsTestingPlatform(project));
    }
}
