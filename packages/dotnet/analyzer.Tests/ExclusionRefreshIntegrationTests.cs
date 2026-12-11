using System.Diagnostics;
using System.Text.Json;
using Xunit;

namespace MsbuildAnalyzer.Tests;

public class ExclusionRefreshIntegrationTests : IDisposable
{
    private readonly string workspace = Path.Combine(
        Path.GetTempPath(), "nx-dotnet-exclusions-" + Guid.NewGuid().ToString("n"));

    public void Dispose()
    {
        if (Directory.Exists(workspace))
        {
            Directory.Delete(workspace, recursive: true);
        }
        GC.SuppressFinalize(this);
    }

    private void WriteApp(string properties = "", string outputPath = "")
    {
        Directory.CreateDirectory(Path.Combine(workspace, "App"));
        File.WriteAllText(Path.Combine(workspace, "App", "App.csproj"), $"""
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup>
                <TargetFrameworks>net8.0;netstandard2.1</TargetFrameworks>
                {properties}
              </PropertyGroup>
              {outputPath}
              <ItemGroup>
                <Compile Remove="Conditional.cs" Condition="'$(TargetFramework)' == 'net8.0' And !Exists('Feature.cs')" />
              </ItemGroup>
            </Project>
            """);
        File.WriteAllText(Path.Combine(workspace, "App", "Conditional.cs"), "class Conditional {}");
        File.WriteAllText(Path.Combine(workspace, "nx.json"), "{}");
    }

    private string Run(string stdin, params string[] extraArgs)
    {
        var start = new ProcessStartInfo("dotnet")
        {
            ArgumentList = { Path.Combine(AppContext.BaseDirectory, "MsbuildAnalyzer.dll"), workspace },
            WorkingDirectory = workspace,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        foreach (var arg in extraArgs)
        {
            start.ArgumentList.Add(arg);
        }
        using var process = Process.Start(start)!;
        process.StandardInput.Write(stdin);
        process.StandardInput.Close();
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        Assert.True(process.WaitForExit(180_000), "Analyzer timed out");
        Assert.True(process.ExitCode == 0, $"Analyzer failed: {stderr.GetAwaiter().GetResult()}");
        return stdout.GetAwaiter().GetResult();
    }

    private (JsonElement Targets, JsonElement Fingerprints) Analyze()
    {
        using var document = JsonDocument.Parse(Run("\nApp/App.csproj\n"));
        return (
            document.RootElement.GetProperty("nodesByFile").GetProperty("App/App.csproj").GetProperty("targets").Clone(),
            document.RootElement.GetProperty("variantFingerprints").GetProperty("App/App.csproj").Clone());
    }

    private JsonElement AnalyzeTargets() => Analyze().Targets;

    private (JsonElement Exclusions, JsonElement Fingerprints) RefreshFacts(string runtimes = "{}")
    {
        using var document = JsonDocument.Parse(
            Run($$"""[{"projectFile":"App/App.csproj","runtimes":{{runtimes}}}]""", "--exclusions"));
        return (
            document.RootElement.GetProperty("exclusions").GetProperty("App/App.csproj").Clone(),
            document.RootElement.GetProperty("fingerprints").GetProperty("App/App.csproj").Clone());
    }

    private JsonElement Refresh(string runtimes = "{}") => RefreshFacts(runtimes).Exclusions;

    private static Dictionary<string, string> Map(JsonElement fingerprints) =>
        fingerprints.EnumerateObject().ToDictionary(pair => pair.Name, pair => pair.Value.GetString()!);

    private static string[] Exclusions(JsonElement target) =>
        target.GetProperty("inputs").EnumerateArray()
            .Where(input => input.ValueKind == JsonValueKind.String && input.GetString()!.StartsWith("!{projectRoot}/"))
            .Select(input => input.GetString()!).ToArray();

    private static string[] Strings(JsonElement array) =>
        array.EnumerateArray().Select(value => value.GetString()!).ToArray();

    [Fact]
    public void Refresh_MatchesTheFullAnalysisForFrameworkAndRidVariants()
    {
        WriteApp("<OutputType>Exe</OutputType><RuntimeIdentifiers>linux-x64;win-x64</RuntimeIdentifiers>");
        var targets = AnalyzeTargets();

        var refreshed = Refresh("""{"net8.0":["linux-x64","win-x64"]}""");

        Assert.Equal(["!{projectRoot}/Conditional.cs"], Exclusions(targets.GetProperty("build:net8.0")));
        Assert.Equal(Exclusions(targets.GetProperty("build:net8.0")), Strings(refreshed.GetProperty("net8.0")));
        Assert.Equal(Exclusions(targets.GetProperty("build:netstandard2.1")), Strings(refreshed.GetProperty("netstandard2.1")));
        Assert.Equal(Exclusions(targets.GetProperty("build:net8.0:linux-x64")), Strings(refreshed.GetProperty("net8.0|linux-x64")));
        Assert.Equal(Exclusions(targets.GetProperty("build:net8.0:win-x64")), Strings(refreshed.GetProperty("net8.0|win-x64")));
    }

    [Fact]
    public void Refresh_FingerprintsMatchTheFullAnalysisWhenNothingChanged()
    {
        WriteApp("<OutputType>Exe</OutputType><RuntimeIdentifiers>linux-x64;win-x64</RuntimeIdentifiers>");
        var (_, fingerprints) = Analyze();

        var refreshed = Map(RefreshFacts("""{"net8.0":["linux-x64","win-x64"]}""").Fingerprints);

        Assert.Equal(["net8.0", "net8.0|linux-x64", "net8.0|win-x64", "netstandard2.1"], refreshed.Keys.Order(StringComparer.Ordinal));
        var full = Map(fingerprints);
        Assert.All(refreshed, pair => Assert.Equal(full[pair.Key], pair.Value));
    }

    [Fact]
    public void Refresh_KeepsTheFingerprintWhenOnlyAnExclusionChanged()
    {
        WriteApp();
        var (_, fingerprints) = Analyze();

        File.WriteAllText(Path.Combine(workspace, "App", "Feature.cs"), "class Feature {}");

        Assert.Equal(Map(fingerprints), Map(RefreshFacts().Fingerprints));
    }

    [Fact]
    public void Refresh_ChangesTheFingerprintWhenAnExistsConditionMovesTheOutput()
    {
        WriteApp(outputPath: """
            <PropertyGroup>
              <OutputPath Condition="Exists('Feature.cs')">bin/feature/$(Configuration)/</OutputPath>
            </PropertyGroup>
            """);
        var (_, fingerprints) = Analyze();

        File.WriteAllText(Path.Combine(workspace, "App", "Feature.cs"), "class Feature {}");

        Assert.NotEqual(Map(fingerprints)["net8.0"], Map(RefreshFacts().Fingerprints)["net8.0"]);
    }

    [Fact]
    public void Refresh_DropsAnExclusionWhenANewSourceFileFlipsAnExistsCondition()
    {
        WriteApp();
        Assert.Contains("!{projectRoot}/Conditional.cs", Exclusions(AnalyzeTargets().GetProperty("build:net8.0")));

        File.WriteAllText(Path.Combine(workspace, "App", "Feature.cs"), "class Feature {}");

        Assert.Empty(Strings(Refresh().GetProperty("net8.0")));
    }
}
