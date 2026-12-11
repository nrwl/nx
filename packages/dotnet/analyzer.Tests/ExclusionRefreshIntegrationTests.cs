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

    private void WriteApp(string properties = "")
    {
        Directory.CreateDirectory(Path.Combine(workspace, "App"));
        File.WriteAllText(Path.Combine(workspace, "App", "App.csproj"), $"""
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup>
                <TargetFrameworks>net8.0;netstandard2.1</TargetFrameworks>
                {properties}
              </PropertyGroup>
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

    private JsonElement AnalyzeTargets()
    {
        using var document = JsonDocument.Parse(Run("\nApp/App.csproj\n"));
        return document.RootElement.GetProperty("nodesByFile").GetProperty("App/App.csproj").GetProperty("targets").Clone();
    }

    private JsonElement Refresh(string runtimes = "{}")
    {
        using var document = JsonDocument.Parse(
            Run($$"""[{"projectFile":"App/App.csproj","runtimes":{{runtimes}}}]""", "--exclusions"));
        return document.RootElement.GetProperty("exclusions").GetProperty("App/App.csproj").Clone();
    }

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
    public void Refresh_DropsAnExclusionWhenANewSourceFileFlipsAnExistsCondition()
    {
        WriteApp();
        Assert.Contains("!{projectRoot}/Conditional.cs", Exclusions(AnalyzeTargets().GetProperty("build:net8.0")));

        File.WriteAllText(Path.Combine(workspace, "App", "Feature.cs"), "class Feature {}");

        Assert.Empty(Strings(Refresh().GetProperty("net8.0")));
    }
}
