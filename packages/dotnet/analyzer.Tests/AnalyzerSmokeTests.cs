using System.Diagnostics;
using System.Text.Json;
using Xunit;

namespace MsbuildAnalyzer.Tests;

/// <summary>
/// End-to-end checks that run the analyzer the way the plugin does: as a
/// process, against a real project, with MSBuild doing the evaluation.
///
/// The rest of the suite hands <see cref="Utilities.TargetBuilder.BuildTargets"/>
/// a hand-built property dictionary, which cannot catch a wrong assumption about
/// what MSBuild actually evaluates - the fixture simply asserts whatever the
/// author believed. Two real defects reached review that way: a package whose
/// props default OpenApiDocumentsDirectory to $(BaseIntermediateOutputPath), and
/// PackageOutputPath always being set to a Debug path the pack target never
/// writes to. These tests cover that seam; they are deliberately few, since each
/// one pays for a process launch and a full MSBuild evaluation.
/// </summary>
public class AnalyzerSmokeTests : IDisposable
{
    private readonly string _workspaceRoot =
        Path.Combine(Path.GetTempPath(), "nx-dotnet-smoke-" + Guid.NewGuid().ToString("n"));

    public void Dispose()
    {
        if (Directory.Exists(_workspaceRoot))
        {
            Directory.Delete(_workspaceRoot, recursive: true);
        }
        GC.SuppressFinalize(this);
    }

    private string WriteProject(string projectName, string propertyGroup, string? directoryBuildProps = null)
    {
        var projectDirectory = Path.Combine(_workspaceRoot, "apps", projectName);
        Directory.CreateDirectory(projectDirectory);

        if (directoryBuildProps is not null)
        {
            File.WriteAllText(
                Path.Combine(_workspaceRoot, "Directory.Build.props"),
                $"<Project><PropertyGroup>{directoryBuildProps}</PropertyGroup></Project>");
        }

        var projectFile = Path.Combine(projectDirectory, $"{projectName}.csproj");
        File.WriteAllText(projectFile, $"""
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup>
                <TargetFramework>net8.0</TargetFramework>
                {propertyGroup}
              </PropertyGroup>
            </Project>
            """);

        return projectFile;
    }

    /// <summary>
    /// Runs the analyzer over one project and returns that project's targets.
    /// The analyzer registers MSBuildLocator itself, so it has to run out of
    /// process - registering in the test host would fight the runner over which
    /// MSBuild assemblies get loaded.
    /// </summary>
    private JsonElement AnalyzeWorkspace(params string[] projectFiles) =>
        AnalyzeWorkspaceWithOptions(null, projectFiles);

    private JsonElement AnalyzeWorkspaceWithOptions(string? options, params string[] projectFiles) =>
        RunAnalyzer(options, perfLogging: false, projectFiles).Result;

    private (string[] Paths, string[] Directories) ReportInputs(params string[] projectFiles)
    {
        var report = RunAnalyzer(null, perfLogging: false, projectFiles, "--report-inputs").Result.GetProperty("reportedInputs");
        string[] Strings(string name) => report.GetProperty(name).EnumerateArray().Select(e => e.GetString()!).ToArray();
        return (Strings("paths"), Strings("directories"));
    }

    private (JsonElement Result, string Stderr) RunAnalyzer(string? options, bool perfLogging, string[] projectFiles, params string[] extraArguments)
    {
        // Both MsbuildAnalyzer.dll and its runtimeconfig.json land next to the
        // test assembly via the project reference.
        var analyzer = Path.Combine(AppContext.BaseDirectory, "MsbuildAnalyzer.dll");
        Assert.True(File.Exists(analyzer), $"Analyzer not found at {analyzer}");

        var startInfo = new ProcessStartInfo("dotnet")
        {
            ArgumentList = { analyzer, _workspaceRoot },
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        foreach (var argument in extraArguments)
        {
            startInfo.ArgumentList.Add(argument);
        }
        if (perfLogging)
        {
            startInfo.Environment["NX_PERF_LOGGING"] = "true";
        }

        using var process = Process.Start(startInfo)!;
        // First stdin line is the plugin-options slot; empty means defaults.
        process.StandardInput.WriteLine(options ?? string.Empty);
        foreach (var projectFile in projectFiles)
        {
            process.StandardInput.WriteLine(projectFile);
        }
        process.StandardInput.Close();

        var stdout = process.StandardOutput.ReadToEnd();
        var stderr = process.StandardError.ReadToEnd();
        Assert.True(process.WaitForExit(milliseconds: 180_000), "Analyzer timed out");
        Assert.True(process.ExitCode == 0, $"Analyzer exited {process.ExitCode}. stderr:\n{stderr}");

        return (JsonDocument.Parse(stdout).RootElement, stderr);
    }

    private Dictionary<string, JsonElement> Analyze(string projectFile)
    {
        var relativeProjectFile = Path.GetRelativePath(_workspaceRoot, projectFile).Replace('\\', '/');

        return AnalyzeWorkspace(projectFile)
            .GetProperty("nodesByFile")
            .GetProperty(relativeProjectFile)
            .GetProperty("targets")
            .EnumerateObject()
            .ToDictionary(p => p.Name, p => p.Value);
    }

    [Fact]
    public void MultiTfmExe_ConfigurationIsStableAndFollowsTheFirstDeclaredFramework()
    {
        var projectFile = WriteProject("Multi", "");
        File.WriteAllText(projectFile, """
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup>
                <TargetFrameworks>net8.0;net10.0</TargetFrameworks>
                <OutputType>Library</OutputType>
                <OutputType Condition="'$(TargetFramework)' == 'net8.0'">Exe</OutputType>
              </PropertyGroup>
            </Project>
            """);

        var first = AnalyzeWorkspace(projectFile).GetRawText();
        Assert.Equal(first, AnalyzeWorkspace(projectFile).GetRawText());

        var targets = JsonDocument.Parse(first).RootElement
            .GetProperty("nodesByFile").GetProperty("apps/Multi/Multi.csproj").GetProperty("targets");

        // Only the net8.0 inner build is executable, so run exists only if it was primary.
        Assert.True(targets.TryGetProperty("run", out _));
        Assert.Equal("nx:noop", targets.GetProperty("publish").GetProperty("executor").GetString());
        foreach (var name in new[] { "build", "build:release" })
        {
            Assert.DoesNotContain(targets.GetProperty(name).GetProperty("outputs").EnumerateArray(),
                output => output.GetString()!.Contains("net8.0") || output.GetString()!.Contains("net10.0"));
        }
    }

    [Fact]
    public void MultiTfm_UsesEvaluatedItemsAndConfigurationPaths()
    {
        var projectFile = WriteProject("Debug", "<TargetFramework /><TargetFrameworks>net10.0;netstandard2.1</TargetFrameworks>");
        var directory = Path.GetDirectoryName(projectFile)!;
        File.WriteAllText(Path.Combine(directory, "Shared.cs"), "class Shared {}");
        File.WriteAllText(Path.Combine(directory, "Modern.cs"), "class Modern {}");
        File.WriteAllText(Path.Combine(directory, "Portable.cs"), "class Portable {}");
        File.WriteAllText(projectFile, """
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup>
                <TargetFrameworks>net10.0;netstandard2.1</TargetFrameworks>
                <OutputPath>$(MSBuildProjectDirectory)/products/$(Configuration)/</OutputPath>
              </PropertyGroup>
              <ItemGroup Condition="'$(TargetFramework)' == 'net10.0'">
                <Compile Remove="Portable.cs" />
                <NxTag Include="tfm:modern" />
              </ItemGroup>
              <ItemGroup Condition="'$(TargetFramework)' == 'netstandard2.1'">
                <Compile Remove="Modern.cs" />
                <NxTag Include="tfm:portable" />
              </ItemGroup>
            </Project>
            """);
        var node = AnalyzeWorkspace(projectFile).GetProperty("nodesByFile").GetProperty("apps/Debug/Debug.csproj");
        var targets = node.GetProperty("targets").EnumerateObject().ToDictionary(property => property.Name, property => property.Value);
        Assert.Equal(new[] { "tfm:modern", "tfm:portable" },
            node.GetProperty("tags").EnumerateArray().Select(tag => tag.GetString()).ToArray());
        Assert.Equal("dotnet build", targets["build"].GetProperty("command").GetString());
        Assert.Equal("dotnet build", targets["build:release"].GetProperty("command").GetString());
        var modern = targets["build:net10.0"];
        var portable = targets["build:netstandard2.1"];
        Assert.DoesNotContain(StringInputs(targets, "build:net10.0"), input => input.StartsWith('!'));
        Assert.DoesNotContain(StringInputs(targets, "build:netstandard2.1"), input => input.StartsWith('!'));
        Assert.False(modern.TryGetProperty("configurations", out _));
        var releaseOutputs = targets["build:net10.0:release"].GetProperty("options").GetProperty("nxOutputs")
            .EnumerateObject().Select(property => property.Value.GetString()).ToArray();
        Assert.Contains("apps/Debug/products/Release/net10.0/**/*", releaseOutputs);
        Assert.DoesNotContain(releaseOutputs, path => path!.Contains("products/Debug"));
        Assert.Equal("build", portable.GetProperty("metadata").GetProperty("variantOf").GetString());
        var disabled = AnalyzeWorkspaceWithOptions("""{"tfmVariants":false}""", projectFile)
            .GetProperty("nodesByFile").GetProperty("apps/Debug/Debug.csproj").GetProperty("targets");
        Assert.False(disabled.TryGetProperty("build:net10.0", out _));
        Assert.Equal("dotnet build", disabled.GetProperty("build").GetProperty("command").GetString());
    }

    [Fact]
    public void MultiTfm_ReleaseOnlyReferenceGetsAFrameworkBuildToDependOn()
    {
        var projectFile = WriteProject("App", "");
        var common = Path.Combine(_workspaceRoot, "apps", "Common");
        Directory.CreateDirectory(common);
        Directory.CreateDirectory(Path.Combine(_workspaceRoot, "shared"));
        File.WriteAllText(Path.Combine(_workspaceRoot, "shared", "Linked.cs"), "public class Linked {}");
        File.WriteAllText(Path.Combine(_workspaceRoot, "shared", "Linked.txt"), "linked copy");
        File.WriteAllText(Path.Combine(common, "Common.csproj"), """
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup><TargetFramework>netstandard2.1</TargetFramework></PropertyGroup>
              <ItemGroup>
                <Compile Include="../../shared/Linked.cs" Link="Linked.cs" />
                <None Include="../../shared/Linked.txt" Link="Linked.txt" CopyToOutputDirectory="PreserveNewest" />
              </ItemGroup>
            </Project>
            """);
        File.WriteAllText(projectFile, """
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup><TargetFrameworks>net10.0;netstandard2.1</TargetFrameworks></PropertyGroup>
              <ItemGroup Condition="'$(Configuration)' == 'Release'">
                <ProjectReference Include="../Common/Common.csproj" />
              </ItemGroup>
            </Project>
            """);
        var result = AnalyzeWorkspace(projectFile, Path.Combine(common, "Common.csproj"));
        var project = result.GetProperty("nodesByFile").GetProperty("apps/App/App.csproj");
        var leaf = project.GetProperty("targets").GetProperty("build:net10.0");
        var release = project.GetProperty("targets").GetProperty("build:net10.0:release");
        Assert.Equal("""[{"projects":["Common"],"target":"build:netstandard2.1:release"}]""",
            release.GetProperty("dependsOn").GetRawText());
        Assert.Equal(0, leaf.GetProperty("dependsOn").GetArrayLength());
        Assert.True(result.GetProperty("nodesByFile").GetProperty("apps/Common/Common.csproj")
            .GetProperty("targets").TryGetProperty("build:netstandard2.1:release", out _));
        foreach (var target in new[] { leaf, release })
        {
            Assert.DoesNotContain(target.GetProperty("options").GetProperty("nxOutputs").EnumerateObject(),
                output => output.Value.GetString()!.Contains("apps/Common"));
            Assert.DoesNotContain(target.GetProperty("inputs").EnumerateArray(),
                input => input.ValueKind == JsonValueKind.String && input.GetString()!.Contains("shared/Linked"));
        }
        Assert.Contains(result.GetProperty("referencesByRoot").GetProperty("apps/App").GetProperty("refs").EnumerateArray(),
            reference => reference.GetString() == "apps/Common");
    }

    private static string[] StringInputs(Dictionary<string, JsonElement> targets, string targetName) =>
        [.. targets[targetName].GetProperty("inputs").EnumerateArray()
            .Where(i => i.ValueKind == JsonValueKind.String)
            .Select(i => i.GetString()!)];

    /// <summary>
    /// The paths a target captures: the obj glob suffix dropped and the restore-only
    /// exclusions that every obj-declaring target carries left out (covered in
    /// <see cref="TargetBuilderRestoreOutputsTests"/>).
    /// </summary>
    private static string[] Outputs(Dictionary<string, JsonElement> targets, string targetName) =>
        [.. targets[targetName].GetProperty("outputs").EnumerateArray()
            .Select(o => o.GetString()!)
            .Where(o => !o.StartsWith('!'))
            .Select(o => o.EndsWith("/**/*") ? o[..^5] : o)];

    [Fact]
    public void DefaultProject_DeclaresBinAndObj()
    {
        var result = AnalyzeWorkspace(WriteProject("MyLib", ""));
        var project = result.GetProperty("nodesByFile").GetProperty("apps/MyLib/MyLib.csproj");
        var targets = project.GetProperty("targets").EnumerateObject().ToDictionary(p => p.Name, p => p.Value);

        Assert.Equal(new[] { "{projectRoot}/bin", "{projectRoot}/obj" }, Outputs(targets, "build"));
        var metadata = project.GetProperty("metadata");
        Assert.Equal("""["dotnet","C#"]""", metadata.GetProperty("technologies").GetRawText());
        Assert.False(metadata.TryGetProperty("targetGroups", out _));
    }

    [Fact]
    public void OpenApiDocumentsDirectory_DeclaresTheDocumentGlobs()
    {
        var projectFile = WriteProject(
            "MyApi",
            "<OpenApiDocumentsDirectory>$(MSBuildProjectDirectory)/openapi</OpenApiDocumentsDirectory>");

        var targets = Analyze(projectFile);

        Assert.Equal(
            new[]
            {
                "{projectRoot}/bin",
                "{projectRoot}/obj",
                "{projectRoot}/openapi/MyApi.json",
                "{projectRoot}/openapi/MyApi_*.json",
            },
            Outputs(targets, "build"));
    }

    [Fact]
    public void Pack_DeclaresTheReleasePackageDirectory()
    {
        // MSBuild always evaluates PackageOutputPath, and does so at the default
        // Debug configuration, while pack runs --configuration Release. No
        // hand-built fixture caught this because none of them set the property.
        var targets = Analyze(WriteProject("MyLib", ""));

        Assert.Equal(
            new[] { "{projectRoot}/bin/Release/*.nupkg", "{projectRoot}/obj" },
            Outputs(targets, "pack"));
    }

    [Fact]
    public void ArtifactsLayout_DeclaresTheMSBuildProjectNameNotTheNxName()
    {
        // ArtifactsProjectName defaults to MSBuildProjectName. Naming the project
        // something else for Nx must not move the declared output.
        var projectFile = WriteProject(
            "Renamed",
            "<Nx><Name>my-renamed-api</Name></Nx>",
            directoryBuildProps: "<UseArtifactsOutput>true</UseArtifactsOutput>");

        var targets = Analyze(projectFile);

        Assert.Equal(
            new[]
            {
                "{workspaceRoot}/artifacts/bin/Renamed",
                "{workspaceRoot}/artifacts/obj/Renamed",
            },
            Outputs(targets, "build"));
    }

    [Fact]
    public void TestingPlatformApplication_GetsATestTarget()
    {
        // Set directly rather than restoring a real MTP package, which would
        // need the network. The property is what the analyzer reads either way.
        var targets = Analyze(WriteProject("MyTests", """
            <OutputType>Exe</OutputType>
            <IsTestingPlatformApplication>true</IsTestingPlatformApplication>
            """));

        Assert.Contains("test", targets.Keys);
    }

    [Fact]
    public void PlainExecutable_GetsNoTestTarget()
    {
        var targets = Analyze(WriteProject("MyApp", "<OutputType>Exe</OutputType>"));

        Assert.DoesNotContain("test", targets.Keys);
        Assert.Contains("run", targets.Keys);
    }

    [Theory]
    [InlineData("Exe", null, "application", true)]
    [InlineData("WinExe", null, "application", true)]
    [InlineData("winexe", null, "application", true)]
    [InlineData("Library", null, "library", false)]
    [InlineData("library", "IsTestProject", "library", false)]
    [InlineData("Exe", "IsTestProject", null, true)]
    [InlineData("WinExe", "IsTestProject", null, true)]
    [InlineData("Exe", "IsTestingPlatformApplication", null, true)]
    [InlineData("AppContainerExe", null, null, false)]
    public void Classification_PreservesTestAndExecutableTargets(
        string outputType, string? testProperty, string? expectedType, bool isExecutable)
    {
        var marker = testProperty is null ? "" : $"<{testProperty}>True</{testProperty}>";
        var node = AnalyzeNode(WriteProject("Classified", $"<OutputType>{outputType}</OutputType>{marker}"));
        var targets = node.GetProperty("targets");

        Assert.Equal(expectedType is not null, node.TryGetProperty("projectType", out var type));
        if (expectedType is not null)
            Assert.Equal(expectedType, type.GetString());
        Assert.Equal(isExecutable && testProperty is null, targets.TryGetProperty("run", out _));
        Assert.Equal(isExecutable && testProperty is null, targets.TryGetProperty("publish", out _));
        Assert.Equal(testProperty is not null, targets.TryGetProperty("test", out _));
        Assert.Equal(new[] { "dotnet", "C#" },
            node.GetProperty("metadata").GetProperty("technologies").EnumerateArray().Select(t => t.GetString()));
    }

    [Theory]
    [InlineData("Exe", "WinExe", null, "application")]
    [InlineData("Library", "library", null, "library")]
    [InlineData("Exe", "Library", null, null)]
    [InlineData("Library", "Exe", null, null)]
    [InlineData("Exe", "AppContainerExe", null, null)]
    [InlineData("Exe", "Exe", "IsTestProject", null)]
    [InlineData("Exe", "Exe", "IsTestingPlatformApplication", null)]
    [InlineData("Library", "Library", "IsTestProject", "library")]
    public void Classification_RequiresInnerBuildConsensus(
        string firstOutput, string secondOutput, string? testProperty, string? expectedType)
    {
        var marker = testProperty is null ? "" :
            $"<{testProperty} Condition=\"'$(TargetFramework)' == 'net9.0'\">true</{testProperty}>";
        var projectFile = WriteProject("MultiTarget", "");
        File.WriteAllText(projectFile, $"""
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup>
                <TargetFrameworks>net8.0;net9.0</TargetFrameworks>
                <OutputType>AppContainerExe</OutputType>
                <OutputType Condition="'$(TargetFramework)' == 'net8.0'">{firstOutput}</OutputType>
                <OutputType Condition="'$(TargetFramework)' == 'net9.0'">{secondOutput}</OutputType>
                {marker}
              </PropertyGroup>
            </Project>
            """);

        var node = AnalyzeNode(projectFile);

        Assert.Equal(expectedType is not null, node.TryGetProperty("projectType", out var type));
        if (expectedType is not null)
            Assert.Equal(expectedType, type.GetString());
    }

    [Theory]
    [InlineData(null)]
    [InlineData("")]
    [InlineData("AppContainerExe")]
    public void Classification_LeavesMissingAndUnknownOutputUnset(string? outputType)
    {
        var values = new Dictionary<string, string>();
        if (outputType is not null)
            values["OutputType"] = outputType;
        var unknown = new Models.EvaluatedProperties(values);
        var executable = new Models.EvaluatedProperties(new Dictionary<string, string> { ["OutputType"] = "Exe" });

        Assert.Null(Utilities.ProjectUtilities.InferProjectType([], false));
        Assert.Null(Utilities.ProjectUtilities.InferProjectType([unknown], false));
        Assert.Null(Utilities.ProjectUtilities.InferProjectType(
            [executable, unknown], false));
    }

    [Fact]
    public void WebSdkClassification_KeepsBaselineTechnologies()
    {
        var projectFile = WriteProject("WebApp", "");
        File.WriteAllText(projectFile, File.ReadAllText(projectFile)
            .Replace("Microsoft.NET.Sdk\"", "Microsoft.NET.Sdk.Web\""));
        var node = AnalyzeNode(projectFile);

        Assert.Equal("application", node.GetProperty("projectType").GetString());
        Assert.Equal(new[] { "dotnet", "C#" },
            node.GetProperty("metadata").GetProperty("technologies").EnumerateArray().Select(t => t.GetString()));
    }

    private JsonElement AnalyzeNode(string projectFile) =>
        AnalyzeWorkspace(projectFile).GetProperty("nodesByFile")
            .GetProperty(Path.GetRelativePath(_workspaceRoot, projectFile).Replace('\\', '/'));

    [Fact]
    public void LibraryReferencingATestFramework_KeepsPackAndGetsNoTestTarget()
    {
        // A helper library referencing xunit is not runnable by `dotnet test`,
        // and pack is gated on the project not being a test project, so a wrong
        // answer here costs it the pack target.
        var projectFile = WriteProject("MyHelpers", "<IsTestProject>false</IsTestProject>");
        File.WriteAllText(projectFile, """
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup>
                <TargetFramework>net8.0</TargetFramework>
                <IsTestProject>false</IsTestProject>
              </PropertyGroup>
              <ItemGroup>
                <PackageReference Include="xunit.abstractions" Version="2.0.3" />
              </ItemGroup>
            </Project>
            """);

        var targets = Analyze(projectFile);

        Assert.DoesNotContain("test", targets.Keys);
        Assert.Contains("pack", targets.Keys);
    }

    [Fact]
    public void EvaluatedImportsAndLinkedFiles_AreInputsOnBuild()
    {
        Directory.CreateDirectory(Path.Combine(_workspaceRoot, "build"));
        Directory.CreateDirectory(Path.Combine(_workspaceRoot, "shared"));
        Directory.CreateDirectory(Path.Combine(_workspaceRoot, "config"));
        File.WriteAllText(
            Path.Combine(_workspaceRoot, "Directory.Build.props"),
            """<Project><Import Project="$(MSBuildThisFileDirectory)build/Common.Build.props" /></Project>""");
        File.WriteAllText(Path.Combine(_workspaceRoot, "build", "Common.Build.props"), "<Project />");
        File.WriteAllText(Path.Combine(_workspaceRoot, "shared", "Shared.cs"), "class Shared {}");
        File.WriteAllText(Path.Combine(_workspaceRoot, "config", "stylecop.json"), "{}");
        File.WriteAllText(Path.Combine(_workspaceRoot, "global.json"), """{ "sdk": { "rollForward": "latestMajor" } }""");

        var projectFile = WriteProject("MyLib", "");
        File.WriteAllText(projectFile, """
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup>
                <TargetFramework>net8.0</TargetFramework>
              </PropertyGroup>
              <ItemGroup>
                <Compile Include="../../shared/Shared.cs" Link="Shared.cs" />
                <AdditionalFiles Include="../../config/stylecop.json" />
              </ItemGroup>
            </Project>
            """);

        var targets = Analyze(projectFile);
        var inputs = StringInputs(targets, "build");

        Assert.Contains("{workspaceRoot}/Directory.Build.props", inputs);
        Assert.Contains("{workspaceRoot}/build/Common.Build.props", inputs);
        Assert.Contains("{workspaceRoot}/shared/Shared.cs", inputs);
        Assert.Contains("{workspaceRoot}/config/stylecop.json", inputs);
        Assert.DoesNotContain(inputs, i => i.Contains("Microsoft.Common", StringComparison.Ordinal));
        Assert.DoesNotContain(inputs, i => i.Contains("MyLib.csproj", StringComparison.Ordinal));
    }

    [Fact]
    public void EvaluationInputs_ListEveryWorkspaceFileMSBuildImported()
    {
        Directory.CreateDirectory(Path.Combine(_workspaceRoot, "build"));
        File.WriteAllText(
            Path.Combine(_workspaceRoot, "Directory.Build.props"),
            """<Project><Import Project="$(MSBuildThisFileDirectory)build/Common.Build.props" /></Project>""");
        File.WriteAllText(Path.Combine(_workspaceRoot, "build", "Common.Build.props"), "<Project />");

        var result = AnalyzeWorkspace(WriteProject("MyLib", ""));
        var evaluationInputs = result.GetProperty("evaluationInputs").EnumerateArray().Select(e => e.GetString()!).ToArray();

        Assert.Contains("Directory.Build.props", evaluationInputs);
        Assert.Contains("build/Common.Build.props", evaluationInputs);
        Assert.Contains("apps/MyLib/MyLib.csproj", evaluationInputs);
        Assert.DoesNotContain(evaluationInputs, i => i.Contains("Microsoft.Common", StringComparison.Ordinal));
    }

    [Fact]
    public void EvaluationInputs_ExcludeRestoreGeneratedImports()
    {
        // NuGet writes <obj>/<project>.nuget.g.props and MSBuild imports it when
        // present. It embeds the absolute packages folder, so hashing it would
        // make the analyzer cache machine-specific for nothing.
        var projectFile = WriteProject("MyLib", "");
        var obj = Path.Combine(Path.GetDirectoryName(projectFile)!, "obj");
        Directory.CreateDirectory(obj);
        File.WriteAllText(Path.Combine(obj, "MyLib.csproj.nuget.g.props"), "<Project />");

        var result = AnalyzeWorkspace(projectFile);
        var evaluationInputs = result.GetProperty("evaluationInputs").EnumerateArray().Select(e => e.GetString()!).ToArray();
        var buildInputs = result.GetProperty("nodesByFile").GetProperty("apps/MyLib/MyLib.csproj").GetProperty("targets").GetProperty("build")
            .GetProperty("inputs").EnumerateArray().Where(i => i.ValueKind == JsonValueKind.String).Select(i => i.GetString()!).ToArray();

        Assert.Contains("apps/MyLib/MyLib.csproj", evaluationInputs);
        Assert.DoesNotContain(evaluationInputs, i => i.Contains("nuget.g.props", StringComparison.Ordinal));
        Assert.DoesNotContain(buildInputs, i => i.Contains("nuget.g.props", StringComparison.Ordinal));
    }

    [Fact]
    public void ReportedInputs_CoverWhatEvaluationReadCheckedAndListed()
    {
        var outside = Directory.CreateTempSubdirectory("nx-dotnet-outside-").FullName;
        try
        {
            var outsideProps = Path.Combine(outside, "Shared.props");
            File.WriteAllText(outsideProps, "<Project />");
            var projectFile = WriteProject("MyLib", "");
            var projectDirectory = Path.GetDirectoryName(projectFile)!;
            Directory.CreateDirectory(Path.Combine(projectDirectory, "obj"));
            var restored = Path.Combine(projectDirectory, "obj", "MyLib.csproj.nuget.g.props");
            File.WriteAllText(restored, "<Project />");
            var dangling = Path.Combine(_workspaceRoot, "apps", "Gone", "Gone.csproj");
            File.WriteAllText(projectFile, $"""
                <Project Sdk="Microsoft.NET.Sdk">
                  <PropertyGroup>
                    <TargetFramework>net8.0</TargetFramework>
                    <Flag Condition="Exists('$(MSBuildThisFileDirectory)../flag.txt')">on</Flag>
                  </PropertyGroup>
                  <Import Project="{outsideProps}" />
                  <ItemGroup><ProjectReference Include="../Gone/Gone.csproj" /></ItemGroup>
                </Project>
                """);

            var (paths, directories) = ReportInputs(projectFile);

            Assert.Contains(projectFile, paths);
            Assert.Contains(outsideProps, paths);
            Assert.Contains(restored, paths);
            Assert.Contains(dangling, paths);
            Assert.Contains(Path.Combine(_workspaceRoot, "nx.json"), paths);
            Assert.Contains(Path.Combine(_workspaceRoot, "apps", "flag.txt"), paths);
            Assert.Contains(Path.Combine(_workspaceRoot, "Directory.Build.props"), paths);
            Assert.Contains(Path.Combine(_workspaceRoot, "global.json"), paths);
            Assert.Contains(paths, path => Path.GetFileName(path) == "Microsoft.Common.props");
            Assert.Contains(projectDirectory, directories);
            Assert.Contains(directories, path => Path.GetFileName(path) == "sdk");
            Assert.All(paths.Concat(directories), path => Assert.Equal(Path.GetFullPath(path), path));
        }
        finally
        {
            Directory.Delete(outside, recursive: true);
        }
    }

    [Fact]
    public void ReportedInputs_AreLeftOutUnlessAskedFor()
    {
        Assert.False(AnalyzeWorkspace(WriteProject("MyLib", "")).TryGetProperty("reportedInputs", out _));
    }

    [Fact]
    public void VariantEvaluation_EvaluatesOnlyTheProjectItself()
    {
        string Write(string name, params string[] references)
        {
            var file = WriteProject(name, "");
            File.WriteAllText(file, $"""
                <Project Sdk="Microsoft.NET.Sdk">
                  <PropertyGroup><TargetFrameworks>net8.0;netstandard2.1</TargetFrameworks></PropertyGroup>
                  <ItemGroup>
                    {string.Concat(references.Select(reference => $"<ProjectReference Include=\"../{reference}/{reference}.csproj\" />"))}
                  </ItemGroup>
                </Project>
                """);
            return file;
        }
        var core = Write("Core");
        var mid = Write("Mid", "Core");
        var app = Write("App", "Mid", "Core");

        var (_, stderr) = RunAnalyzer(null, perfLogging: true, [core, mid, app]);

        // Core, Mid and App each evaluate once per framework and configuration.
        Assert.Contains("evaluated 12 variant project instances", stderr);
    }

    [Fact]
    public void VariantReferences_AreDirectOnly()
    {
        string Write(string name, string? reference)
        {
            var file = WriteProject(name, "");
            File.WriteAllText(file, $"""
                <Project Sdk="Microsoft.NET.Sdk">
                  <PropertyGroup><TargetFrameworks>net8.0;netstandard2.1</TargetFrameworks></PropertyGroup>
                  <ItemGroup>{(reference is null ? "" : $"<ProjectReference Include=\"../{reference}/{reference}.csproj\" />")}</ItemGroup>
                </Project>
                """);
            return file;
        }

        var result = AnalyzeWorkspace(Write("Core", null), Write("Mid", "Core"), Write("App", "Mid"));

        Assert.Equal(new[] { "apps/Mid" }, result.GetProperty("referencesByRoot").GetProperty("apps/App")
            .GetProperty("refs").EnumerateArray().Select(reference => reference.GetString()));
    }

    [Fact]
    public void FrameworkBuilds_DependOnTheFrameworkBuildEachReferenceCompilesAgainst()
    {
        string Write(string name, string frameworks, string? reference)
        {
            var file = WriteProject(name, "");
            File.WriteAllText(file, $"""
                <Project Sdk="Microsoft.NET.Sdk">
                  <PropertyGroup>{frameworks}</PropertyGroup>
                  <ItemGroup>{(reference is null ? "" : $"<ProjectReference Include=\"../{reference}/{reference}.csproj\" />")}</ItemGroup>
                </Project>
                """);
            return file;
        }

        var result = AnalyzeWorkspace(
            Write("Core", "<TargetFramework>netstandard2.0</TargetFramework>", null),
            Write("Lib", "<TargetFrameworks>netstandard2.0;net8.0</TargetFrameworks>", "Core"),
            Write("App", "<TargetFrameworks>net8.0;net9.0</TargetFrameworks>", "Lib"));
        var nodes = result.GetProperty("nodesByFile");
        string DependsOn(string project, string target) =>
            nodes.GetProperty($"apps/{project}/{project}.csproj").GetProperty("targets").GetProperty(target)
                .GetProperty("dependsOn").GetRawText();

        Assert.Equal("""[{"projects":["Lib"],"target":"build:net8.0"}]""", DependsOn("App", "build:net9.0"));
        Assert.Equal("""[{"projects":["Lib"],"target":"build:net8.0:release"}]""", DependsOn("App", "build:net9.0:release"));
        Assert.Equal("""[{"projects":["Core"],"target":"build:netstandard2.0"}]""", DependsOn("Lib", "build:net8.0"));
        Assert.Equal("[]", DependsOn("Core", "build:netstandard2.0"));
        Assert.False(nodes.GetProperty("apps/Core/Core.csproj").GetProperty("targets").TryGetProperty("pack:netstandard2.0", out _));
    }

    [Fact]
    public void DuplicateTargetFrameworks_KeepTheProject()
    {
        var project = WriteProject("Dupes", "<TargetFramework /><TargetFrameworks>net8.0;netstandard2.1;net8.0</TargetFrameworks>");

        var result = AnalyzeWorkspace(project);

        var targets = result.GetProperty("nodesByFile").GetProperty("apps/Dupes/Dupes.csproj").GetProperty("targets");
        Assert.True(targets.TryGetProperty("build:net8.0", out _));
        Assert.True(targets.TryGetProperty("build:netstandard2.1", out _));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void RestoreMarkers_RecordWhetherEvaluationImportedRestoreOutput(bool restored)
    {
        var projectFile = WriteProject("MyLib", "");
        var obj = Path.Combine(Path.GetDirectoryName(projectFile)!, "obj");
        if (restored)
        {
            Directory.CreateDirectory(obj);
            File.WriteAllText(Path.Combine(obj, "MyLib.csproj.nuget.g.props"), "<Project />");
        }

        var marker = Assert.Single(AnalyzeWorkspace(projectFile).GetProperty("restoreMarkers").EnumerateArray());

        Assert.Equal(Path.Combine(obj, "project.assets.json"), marker.GetProperty("path").GetString());
        Assert.Equal(restored, marker.GetProperty("restored").GetBoolean());
    }

    [Theory]
    [InlineData("<TargetFramework>net8.0</TargetFramework>", null)]
    [InlineData("<TargetFrameworks>net8.0;netstandard2.1</TargetFrameworks>", "build:net8.0")]
    [InlineData("<TargetFramework>net8.0</TargetFramework><OutputType>Exe</OutputType><RuntimeIdentifiers>linux-x64;win-x64</RuntimeIdentifiers>", "build:net8.0:linux-x64")]
    public void MissingProjectReference_IsSkippedWithoutFailingTheWorkspace(string frameworks, string? variant)
    {
        var core = WriteProject("Shop.Core", "");
        var tests = WriteProject("Shop.Tests", "");
        File.WriteAllText(tests, $"""
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup>
                {frameworks}
              </PropertyGroup>
              <ItemGroup>
                <ProjectReference Include="..\Shop.Core\Shop.Core.csproj" />
                <ProjectReference Include="..\..\src\Shop.Missing\Shop.Missing.csproj" />
              </ItemGroup>
            </Project>
            """);

        var result = AnalyzeWorkspace(core, tests);

        var projects = result.GetProperty("nodesByFile").EnumerateObject().Select(p => p.Name).Order().ToArray();
        Assert.Equal(new[] { "apps/Shop.Core/Shop.Core.csproj", "apps/Shop.Tests/Shop.Tests.csproj" }, projects);

        var refs = result.GetProperty("referencesByRoot").GetProperty("apps/Shop.Tests").GetProperty("refs")
            .EnumerateArray().Select(r => r.GetString()!).ToArray();
        Assert.Equal(new[] { "apps/Shop.Core" }, refs);

        if (variant is not null)
        {
            var target = result.GetProperty("nodesByFile").GetProperty("apps/Shop.Tests/Shop.Tests.csproj")
                .GetProperty("targets").GetProperty(variant);
            var outputs = target.GetProperty("options").GetProperty("nxOutputs").GetRawText();
            Assert.DoesNotContain("Shop.Core", outputs, StringComparison.Ordinal);
            Assert.DoesNotContain("Shop.Missing", outputs, StringComparison.Ordinal);
            Assert.Equal("""[{"projects":["Shop.Core"],"target":"build:net8.0"}]""",
                target.GetProperty("dependsOn").GetRawText());
        }
    }
}
