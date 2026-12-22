using System.Text.Json;
using MsbuildAnalyzer.Models;
using Xunit;

namespace MsbuildAnalyzer.Tests;

public class ExternalDependenciesTests : IDisposable
{
    private readonly string _workspaceRoot = Path.Combine(
        Path.GetTempPath(), "nx-dotnet-externals-" + Guid.NewGuid().ToString("N"));

    public ExternalDependenciesTests() => Directory.CreateDirectory(_workspaceRoot);

    public void Dispose()
    {
        try
        {
            Directory.Delete(_workspaceRoot, recursive: true);
        }
        catch (IOException)
        {
        }
    }

    private void Write(string path, string contents)
    {
        var absolute = Path.Combine(_workspaceRoot, path);
        Directory.CreateDirectory(Path.GetDirectoryName(absolute)!);
        File.WriteAllText(absolute, contents);
    }

    private void WriteProject(string name, string items, string properties = "<TargetFramework>net8.0</TargetFramework>") =>
        Write($"{name}/{name}.csproj", $"""
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup>{properties}</PropertyGroup>
              <ItemGroup>{items}</ItemGroup>
            </Project>
            """);

    private void WriteCentralVersions(string items) =>
        Write("Directory.Packages.props", $"""
            <Project>
              <PropertyGroup><ManagePackageVersionsCentrally>true</ManagePackageVersionsCentrally></PropertyGroup>
              <ItemGroup>{items}</ItemGroup>
            </Project>
            """);

    private void WriteAssets(string project, params string[] libraries) =>
        Write($"{project}/obj/project.assets.json", JsonSerializer.Serialize(new
        {
            libraries = libraries.ToDictionary(library => library, _ => new { type = "package" })
                .Append(new("Sibling/1.0.0", new { type = "project" }))
                .ToDictionary(pair => pair.Key, pair => pair.Value)
        }));

    private AnalysisResult Analyze(params string[] projects) =>
        Analyzer.AnalyzeWorkspace(
            projects.Select(project => $"{project}/{project}.csproj").ToList(),
            File.Exists(Path.Combine(_workspaceRoot, "Directory.Packages.props"))
                ? new List<string> { "Directory.Packages.props" }
                : new List<string>(),
            _workspaceRoot,
            new PluginOptions());

    private static string[] Externals(AnalysisResult result, string project, string target)
    {
        var inputs = JsonSerializer.SerializeToElement(
            result.NodesByFile[$"{project}/{project}.csproj"].Targets[target].Inputs);
        var declared = Assert.Single(inputs.EnumerateArray(), input =>
            input.ValueKind == JsonValueKind.Object && input.TryGetProperty("externalDependencies", out _));
        return declared.GetProperty("externalDependencies").EnumerateArray().Select(name => name.GetString()!).ToArray();
    }

    private static Dictionary<string, string> Versions(AnalysisResult result) =>
        result.ExternalNodes.ToDictionary(node => node.Key, node => node.Value.Data.Version);

    [Fact]
    public void CentrallyManagedVersion_IsOnTheNodeOfTheProjectThatReferencesIt()
    {
        WriteCentralVersions("""<PackageVersion Include="Newtonsoft.Json" Version="13.0.1" />""");
        WriteProject("Uses", """
            <PackageReference Include="Newtonsoft.Json" />
            <PackageReference Include="Microsoft.NET.Test.Sdk" Version="17.11.1" />
            """);
        WriteProject("Plain", "");

        var result = Analyze("Uses", "Plain");

        Assert.Equal("13.0.1", Versions(result)["nuget:Newtonsoft.Json"]);
        Assert.Equal("nuget", result.ExternalNodes["nuget:Newtonsoft.Json"].Type);
        foreach (var target in new[] { "build", "build:release", "test" })
        {
            Assert.Equal(new[] { "nuget:Microsoft.NET.Test.Sdk", "nuget:Newtonsoft.Json" }, Externals(result, "Uses", target));
        }
        Assert.Equal(new[] { "nuget:Microsoft.NET.Test.Sdk", "nuget:Newtonsoft.Json" }, result.ReferencesByRoot["Uses"].Packages);

        Assert.Empty(Externals(result, "Plain", "build"));
        Assert.Empty(Externals(result, "Plain", "pack"));
        Assert.False(result.ReferencesByRoot.ContainsKey("Plain"));
    }

    [Fact]
    public void GlobalPackageReference_TakesItsCentralVersion()
    {
        WriteCentralVersions("""<GlobalPackageReference Include="Nerdbank.GitVersioning" Version="3.6.133" />""");
        WriteProject("Lib", "");

        Assert.Equal(
            new Dictionary<string, string> { ["nuget:Nerdbank.GitVersioning"] = "3.6.133" },
            Versions(Analyze("Lib")));
    }

    [Fact]
    public void DifferentVersions_GetVersionedNodesThatShareAPackageName()
    {
        WriteCentralVersions("""<PackageVersion Include="Serilog" Version="4.0.0" />""");
        WriteProject("Central", """<PackageReference Include="serilog" />""");
        WriteProject("Pinned", """<PackageReference Include="Serilog" VersionOverride="3.1.0" />""");

        var result = Analyze("Central", "Pinned");

        Assert.Equal(new[] { "nuget:Serilog@4.0.0" }, Externals(result, "Central", "build"));
        Assert.Equal(new[] { "nuget:Serilog@3.1.0" }, Externals(result, "Pinned", "build"));
        Assert.Equal(new[] { "nuget:Serilog@3.1.0", "nuget:Serilog@4.0.0" }, result.ExternalNodes.Keys);
        Assert.All(result.ExternalNodes.Values, node => Assert.Equal("nuget:Serilog", node.Data.PackageName));
    }

    [Fact]
    public void RestoredProject_HashesItsTransitivePackagesAtTheirResolvedVersions()
    {
        WriteProject("Lib", """
            <PackageReference Include="serilog.sinks.console" Version="4.*" />
            <PackageReference Include="AddedSinceRestore" Version="1.0.0" />
            """);
        WriteAssets("Lib", "Serilog/2.10.0", "Serilog.Sinks.Console/4.1.0");

        var result = Analyze("Lib");

        Assert.Equal(new Dictionary<string, string>
        {
            ["nuget:AddedSinceRestore"] = "1.0.0",
            ["nuget:Serilog"] = "2.10.0",
            ["nuget:Serilog.Sinks.Console"] = "4.1.0",
        }, Versions(result));
        Assert.Equal(result.ExternalNodes.Keys, Externals(result, "Lib", "build"));
        Assert.Equal(new[] { "nuget:AddedSinceRestore", "nuget:Serilog.Sinks.Console" }, result.ReferencesByRoot["Lib"].Packages);

        var assets = Path.Combine(_workspaceRoot, "Lib", "obj", "project.assets.json");
        Assert.Equal(
            new DateTimeOffset(File.GetLastWriteTimeUtc(assets)).ToUnixTimeMilliseconds(),
            Assert.Single(result.RestoreMarkers).Modified);
    }

    [Theory]
    [InlineData("{ \"libraries\": ")]
    [InlineData("{}")]
    [InlineData("{ \"libraries\": { \"NoVersion\": { \"type\": \"package\" } } }")]
    public void UnreadableAssets_FallBackToDirectReferences(string assets)
    {
        WriteProject("Lib", """<PackageReference Include="Serilog" Version="4.0.0" />""");
        Write("Lib/obj/project.assets.json", assets);

        Assert.Equal(new[] { "nuget:Serilog" }, Externals(Analyze("Lib"), "Lib", "build"));
    }

    [Fact]
    public void MultiTargetedProject_UnionsFrameworkReferencesOnBaseAndVariantTargets()
    {
        WriteProject("App", """
            <PackageReference Include="Old" Version="1.0.0" Condition="'$(TargetFramework)' == 'net8.0'" />
            <PackageReference Include="New" Version="1.0.0" Condition="'$(TargetFramework)' == 'net9.0'" />
            """, "<TargetFrameworks>net8.0;net9.0</TargetFrameworks><OutputType>Exe</OutputType>");

        var result = Analyze("App");

        foreach (var target in new[] { "build", "build:net8.0", "publish:net9.0" })
        {
            Assert.Equal(new[] { "nuget:New", "nuget:Old" }, Externals(result, "App", target));
        }
    }

    [Fact]
    public void MultiTargetedProject_IgnoresPackagesOnlyTheOuterBuildReferences()
    {
        WriteProject("App", """
            <PackageReference Include="PerFramework" Version="$(PerFrameworkVersion)" />
            <PackageReference Include="Neither" Version="1.0.0" Condition="'$(TargetFramework)' != 'net8.0' and '$(TargetFramework)' != 'net9.0'" />
            """, """
            <TargetFrameworks>net8.0;net9.0</TargetFrameworks>
            <PerFrameworkVersion Condition="'$(TargetFramework)' == 'net8.0'">8.0.0</PerFrameworkVersion>
            <PerFrameworkVersion Condition="'$(TargetFramework)' == 'net9.0'">9.0.0</PerFrameworkVersion>
            """);

        var result = Analyze("App");

        var expected = new[] { "nuget:PerFramework@8.0.0", "nuget:PerFramework@9.0.0" };
        Assert.Equal(expected, result.ExternalNodes.Keys);
        Assert.Equal(expected, result.ReferencesByRoot["App"].Packages);
        Assert.Equal(expected, Externals(result, "App", "build"));
    }
}
