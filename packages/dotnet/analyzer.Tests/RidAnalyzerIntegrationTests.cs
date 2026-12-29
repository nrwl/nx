using System.Diagnostics;
using System.Text.Json;
using Xunit;

namespace MsbuildAnalyzer.Tests;

public class RidAnalyzerIntegrationTests : IDisposable
{
    private readonly string workspace = Path.Combine(
        Path.GetTempPath(), "nx-dotnet-rid-" + Guid.NewGuid().ToString("n"));

    private JsonElement nodesByFile;

    public void Dispose()
    {
        if (Directory.Exists(workspace))
        {
            Directory.Delete(workspace, recursive: true);
        }
        GC.SuppressFinalize(this);
    }

    private (JsonElement Project, string Warnings) Analyze(
        string properties = "",
        string options = "{}",
        string frameworks = "<TargetFrameworks>net8.0;netstandard2.1</TargetFrameworks>",
        string items = "",
        params string[] alsoAnalyze)
    {
        Directory.CreateDirectory(Path.Combine(workspace, "App"));
        File.WriteAllText(Path.Combine(workspace, "App", "App.csproj"), $"""
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup>
                {frameworks}
                <OutputType>Exe</OutputType>
                <RuntimeIdentifiers>linux-x64;win-x64</RuntimeIdentifiers>
                {properties}
              </PropertyGroup>
              {items}
            </Project>
            """);
        File.WriteAllText(Path.Combine(workspace, "nx.json"), "{}");
        var start = new ProcessStartInfo("dotnet")
        {
            ArgumentList = { Path.Combine(AppContext.BaseDirectory, "MsbuildAnalyzer.dll"), workspace },
            WorkingDirectory = workspace,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        using var process = Process.Start(start)!;
        process.StandardInput.WriteLine(options);
        process.StandardInput.WriteLine("App/App.csproj");
        foreach (var path in alsoAnalyze)
        {
            process.StandardInput.WriteLine(path);
        }
        process.StandardInput.Close();
        var stdout = process.StandardOutput.ReadToEndAsync();
        var stderr = process.StandardError.ReadToEndAsync();
        Assert.True(process.WaitForExit(180_000), "Analyzer timed out");
        var warnings = stderr.GetAwaiter().GetResult();
        Assert.True(process.ExitCode == 0, $"Analyzer failed: {warnings}");
        using var document = JsonDocument.Parse(stdout.GetAwaiter().GetResult());
        nodesByFile = document.RootElement.GetProperty("nodesByFile").Clone();
        return (nodesByFile.GetProperty("App/App.csproj"), warnings);
    }

    private static string[] Args(JsonElement target) =>
        target.GetProperty("options").GetProperty("args").EnumerateArray().Select(value => value.GetString()!).ToArray();

    [Fact]
    public void DefaultOn_EmitsOneTargetPerConfigurationWithPinnedPublishChains()
    {
        var (project, warnings) = Analyze();
        var targets = project.GetProperty("targets");

        Assert.DoesNotContain("skipping RID variants", warnings);
        foreach (var (configuration, build, publish) in new[]
        {
            ("Debug", "build:net8.0:linux-x64", "publish:net8.0:linux-x64:debug"),
            ("Release", "build:net8.0:linux-x64:release", "publish:net8.0:linux-x64")
        })
        {
            var buildTarget = targets.GetProperty(build);
            var publishTarget = targets.GetProperty(publish);
            Assert.False(buildTarget.TryGetProperty("configurations", out _));
            Assert.False(publishTarget.TryGetProperty("configurations", out _));
            Assert.Equal(
                new[] { "--no-restore", "--no-dependencies", "--framework", "net8.0", "--runtime", "linux-x64", "--configuration", configuration },
                Args(buildTarget));
            Assert.Equal(new[] { build }, publishTarget.GetProperty("dependsOn").EnumerateArray().Select(value => value.GetString()));
            Assert.Contains("--no-build", Args(publishTarget));
            Assert.Contains(configuration, Args(publishTarget));
            Assert.Contains("rmSync", publishTarget.GetProperty("command").GetString());
            Assert.Equal($"bin/{configuration}/net8.0/linux-x64/publish",
                publishTarget.GetProperty("options").GetProperty("env").GetProperty("NX_DOTNET_PUBLISH_DIRECTORY").GetString());
            Assert.Equal(configuration.ToLowerInvariant(),
                publishTarget.GetProperty("metadata").GetProperty("configuration").GetString());
            Assert.Equal(0, buildTarget.GetProperty("dependsOn").GetArrayLength());
            Assert.False(buildTarget.GetProperty("parallelism").GetBoolean());
            Assert.Equal("build", buildTarget.GetProperty("metadata").GetProperty("variantOf").GetString());
            Assert.Equal("publish", publishTarget.GetProperty("metadata").GetProperty("variantOf").GetString());
            Assert.Equal("linux-x64", publishTarget.GetProperty("metadata").GetProperty("runtimeIdentifier").GetString());
        }
        Assert.DoesNotContain(targets.EnumerateObject(), target => target.Name.EndsWith("-release"));
        Assert.DoesNotContain(
            targets.GetProperty("publish").GetProperty("dependsOn").EnumerateArray(),
            dependency => dependency.GetString()!.Contains("linux-x64"));
    }

    [Theory]
    [InlineData("""{"ridVariants":false}""")]
    [InlineData("""{"tfmVariants":false,"ridVariants":true}""")]
    public void ExplicitOptOut_SuppressesRidVariants(string options)
    {
        var (project, _) = Analyze(options: options);

        Assert.DoesNotContain(
            project.GetProperty("targets").EnumerateObject(),
            target => target.Name.Contains("linux-x64") || target.Name.Contains("win-x64"));
    }

    [Fact]
    public void SingleFramework_GetsFrameworkQualifiedRidTargetsOnly()
    {
        var (project, _) = Analyze(frameworks: "<TargetFramework>net8.0</TargetFramework>");
        var targets = project.GetProperty("targets");

        Assert.True(targets.TryGetProperty("build:net8.0:linux-x64", out _));
        Assert.True(targets.TryGetProperty("publish:net8.0:win-x64", out _));
        Assert.False(targets.TryGetProperty("build:net8.0", out _));
        Assert.Equal("dotnet publish", targets.GetProperty("publish").GetProperty("command").GetString());
    }

    [Fact]
    public void SingleRuntime_GetsNoRidTargets()
    {
        var (project, _) = Analyze("<RuntimeIdentifiers>linux-x64</RuntimeIdentifiers>");

        Assert.True(project.GetProperty("targets").TryGetProperty("build:net8.0", out _));
        Assert.DoesNotContain(project.GetProperty("targets").EnumerateObject(),
            target => target.Name.Contains("linux-x64"));
    }

    [Theory]
    [InlineData("IsTestProject")]
    [InlineData("IsTestingPlatformApplication")]
    public void ExecutableTestProject_DoesNotGetRidDistributionTargets(string testProperty)
    {
        var (project, _) = Analyze($"<{testProperty}>true</{testProperty}>");
        var targets = project.GetProperty("targets");

        Assert.True(targets.TryGetProperty("test", out _));
        Assert.True(targets.TryGetProperty("build:net8.0", out _));
        Assert.DoesNotContain(targets.EnumerateObject(),
            target => target.Name.Contains("linux-x64") || target.Name.Contains("win-x64"));
        Assert.False(targets.TryGetProperty("publish", out _));
        Assert.False(targets.TryGetProperty("run", out _));
    }

    [Theory]
    [InlineData("Exe")]
    [InlineData("WinExe")]
    public void Executability_IsEvaluatedPerFrameworkWithTheSharedPredicate(string outputType)
    {
        var (project, _) = Analyze($"""
            <OutputType>Library</OutputType>
            <OutputType Condition="'$(TargetFramework)' == 'net8.0'">{outputType}</OutputType>
            """);
        var targets = project.GetProperty("targets");

        Assert.True(targets.TryGetProperty("publish:net8.0:linux-x64", out _));
        Assert.False(targets.TryGetProperty("publish:netstandard2.1:linux-x64", out _));
        Assert.False(targets.TryGetProperty("build:netstandard2.1:linux-x64", out _));
    }

    [Theory]
    [InlineData("<AppendTargetFrameworkToOutputPath>false</AppendTargetFrameworkToOutputPath>", "overlap those of 'netstandard2.1'/'linux-x64'")]
    [InlineData("<AppendRuntimeIdentifierToOutputPath>false</AppendRuntimeIdentifierToOutputPath>", "overlap those of 'net8.0'/'win-x64'")]
    [InlineData("<PublishDir>dist/publish</PublishDir>", "directories overlap")]
    [InlineData("<OutputPath>dist/custom/</OutputPath>", "in release")]
    [InlineData("<OutDir>dist/custom/</OutDir>", "directories overlap")]
    [InlineData("<PublishDir>bin/$(Configuration)/$(TargetFramework)/$(RuntimeIdentifier)/</PublishDir>", "publish directory is or contains its output")]
    [InlineData("<PublishDir>BIN/$(Configuration)/$(TargetFramework)/$(RuntimeIdentifier)/</PublishDir>", "publish directory is or contains its output")]
    [InlineData("<OpenApiDocumentsDirectory>api-spec</OpenApiDocumentsDirectory>", "OpenApiDocumentsDirectory")]
    [InlineData("<OpenApiDocumentsDirectory>bin/$(Configuration)/$(TargetFramework)/$(RuntimeIdentifier)/publish</OpenApiDocumentsDirectory>", "OpenApiDocumentsDirectory")]
    public void UnsupportedLayouts_WarnAndSkipRidTargets(string properties, string expectedWarning)
    {
        var (project, warnings) = Analyze(properties);

        Assert.DoesNotContain(
            project.GetProperty("targets").EnumerateObject(),
            target => target.Name.Contains("linux-x64") || target.Name.Contains("win-x64"));
        Assert.Contains(expectedWarning, warnings);
    }

    [Fact]
    public void RuntimeWithAnOutsideDirectory_IsSkippedWithoutDroppingItsSiblings()
    {
        var (project, warnings) = Analyze(
            "<PublishDir Condition=\"'$(RuntimeIdentifier)' == 'linux-x64'\">/outside-the-workspace/</PublishDir>",
            frameworks: "<TargetFramework>net8.0</TargetFramework>");
        var targets = project.GetProperty("targets");

        Assert.False(targets.TryGetProperty("build:net8.0:linux-x64", out _));
        Assert.True(targets.TryGetProperty("build:net8.0:win-x64", out _));
        Assert.Contains("outside the workspace", warnings);
    }

    [Fact]
    public void ArtifactsOutput_UsesTheEvaluatedRuntimeDirectories()
    {
        Directory.CreateDirectory(workspace);
        File.WriteAllText(Path.Combine(workspace, "Directory.Build.props"),
            "<Project><PropertyGroup><UseArtifactsOutput>true</UseArtifactsOutput></PropertyGroup></Project>");

        var (project, warnings) = Analyze(frameworks: "<TargetFrameworks>net8.0;net9.0</TargetFrameworks>");
        var targets = project.GetProperty("targets");

        Assert.DoesNotContain("skipping RID variants", warnings);
        Assert.Equal(
            new[] { "artifacts/bin/App/debug_net8.0_linux-x64/**/*", "artifacts/obj/App/debug_net8.0_linux-x64/**/*" },
            Outputs(targets.GetProperty("build:net8.0:linux-x64")).Where(output => !output.StartsWith('!')));
        var publish = targets.GetProperty("publish:net8.0:linux-x64");
        Assert.Contains("artifacts/publish/App/release_net8.0_linux-x64/**/*", Outputs(publish));
        Assert.Equal("../artifacts/publish/App/release_net8.0_linux-x64",
            publish.GetProperty("options").GetProperty("env").GetProperty("NX_DOTNET_PUBLISH_DIRECTORY").GetString());
    }

    [Fact]
    public void CustomPublishDirectory_IsUsedWhenEachRuntimeHasItsOwn()
    {
        var (project, warnings) = Analyze(
            "<PublishDir>dist/$(Configuration)/$(TargetFramework)/$(RuntimeIdentifier)/</PublishDir>");
        var targets = project.GetProperty("targets");

        Assert.DoesNotContain("skipping RID variants", warnings);
        Assert.Contains("App/dist/Release/net8.0/linux-x64/**/*", Outputs(targets.GetProperty("publish:net8.0:linux-x64")));
        Assert.DoesNotContain(Outputs(targets.GetProperty("build:net8.0:linux-x64:release")), output => output.Contains("publish"));
    }

    [Fact]
    public void FrameworkBuild_ExcludesTheEvaluatedRuntimeAndPublishDirectoriesInsideIt()
    {
        var (project, _) = Analyze();
        var outputs = Outputs(project.GetProperty("targets").GetProperty("build:net8.0"));

        Assert.Contains("!App/bin/Debug/net8.0/linux-x64/**/*", outputs);
        Assert.Contains("!App/bin/Debug/net8.0/win-x64/**/*", outputs);
        Assert.Contains("!App/bin/Debug/net8.0/publish/**/*", outputs);
        Assert.Contains("!App/obj/Debug/net8.0/linux-x64/**/*", outputs);
        Assert.DoesNotContain("!App/bin/Debug/net8.0/linux-x64/publish/**/*", outputs);
    }

    [Fact]
    public void FrameworkBuild_ExcludesTheDefaultDirectoriesOfRuntimesWithoutTargets()
    {
        var (project, _) = Analyze("<OutputType>Library</OutputType>");
        var outputs = Outputs(project.GetProperty("targets").GetProperty("build:net8.0"));

        Assert.Contains("!App/bin/Debug/net8.0/linux-x64/**/*", outputs);
        Assert.Contains("!App/obj/Debug/net8.0/win-x64/**/*", outputs);
    }

    private static string[] Outputs(JsonElement target) =>
        target.GetProperty("options").GetProperty("nxOutputs").EnumerateObject()
            .Select(output => (output.Name.StartsWith("exclude") ? "!" : "") + output.Value.GetString()).ToArray();

    [Fact]
    public void PluralIdentifiers_ReplaceAnUnrelatedImplicitSingularInEveryOutput()
    {
        var (project, _) = Analyze("<RuntimeIdentifier>osx-arm64</RuntimeIdentifier>");
        var targets = project.GetProperty("targets");

        Assert.False(targets.TryGetProperty("build:net8.0:osx-arm64", out _));
        foreach (var name in new[] { "build:net8.0:linux-x64", "build:net8.0:linux-x64:release" })
        {
            var outputs = targets.GetProperty(name).GetProperty("options")
                .GetProperty("nxOutputs").EnumerateObject().Select(output => output.Value.GetString()!).ToArray();
            Assert.Contains(outputs, output => output.Contains("/net8.0/linux-x64/"));
            Assert.DoesNotContain(outputs, output => output.Contains("osx-arm64"));
        }
    }

    [Theory]
    [InlineData("<PublishDir Condition=\"'$(RuntimeIdentifier)' == 'linux-x64'\">dist/publish</PublishDir>", "directories overlap")]
    [InlineData("<OutputPath Condition=\"'$(RuntimeIdentifier)' == 'linux-x64'\">dist/custom/</OutputPath>", "in release")]
    public void RidConditionedLayouts_AreEvaluatedBeforeDeclaringOutputs(string properties, string expectedWarning)
    {
        var (project, warnings) = Analyze(properties);
        var targets = project.GetProperty("targets");

        Assert.False(targets.TryGetProperty("build:net8.0:linux-x64", out _));
        Assert.False(targets.TryGetProperty("publish:net8.0:linux-x64", out _));
        Assert.True(targets.TryGetProperty("build:net8.0:win-x64", out _));
        Assert.Contains(expectedWarning, warnings);
    }

    [Theory]
    [InlineData("", true)]
    [InlineData("<RuntimeIdentifiers>linux-x64;win-x64</RuntimeIdentifiers>", false)]
    public void References_MustBeRidAgnosticBecauseRidBuildsSkipDependencies(string libraryProperties, bool ridAgnostic)
    {
        Directory.CreateDirectory(Path.Combine(workspace, "Lib"));
        File.WriteAllText(Path.Combine(workspace, "Lib", "Lib.csproj"), $"""
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup><TargetFramework>net8.0</TargetFramework>{libraryProperties}</PropertyGroup>
            </Project>
            """);

        var (project, warnings) = Analyze(
            frameworks: "<TargetFramework>net8.0</TargetFramework>",
            items: """<ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup>""");

        Assert.Equal(ridAgnostic, project.GetProperty("targets").TryGetProperty("build:net8.0:linux-x64", out _));
        Assert.Equal(!ridAgnostic, warnings.Contains("'Lib/Lib.csproj' is not RID-agnostic"));
    }

    [Fact]
    public void RuntimeConditionedReference_GetsAFrameworkBuildToDependOn()
    {
        Directory.CreateDirectory(Path.Combine(workspace, "Lib"));
        File.WriteAllText(Path.Combine(workspace, "Lib", "Lib.csproj"), """
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup><TargetFramework>netstandard2.0</TargetFramework></PropertyGroup>
            </Project>
            """);

        var (project, _) = Analyze(
            frameworks: "<TargetFramework>net8.0</TargetFramework>",
            items: """<ItemGroup><ProjectReference Include="../Lib/Lib.csproj" Condition="'$(RuntimeIdentifier)' == 'linux-x64'" /></ItemGroup>""",
            alsoAnalyze: "Lib/Lib.csproj");
        var targets = project.GetProperty("targets");

        Assert.Equal(
            """[{"projects":["Lib"],"target":"build:netstandard2.0"}]""",
            targets.GetProperty("build:net8.0:linux-x64").GetProperty("dependsOn").GetRawText());
        Assert.Equal(0, targets.GetProperty("build:net8.0:win-x64").GetProperty("dependsOn").GetArrayLength());
        Assert.True(nodesByFile.GetProperty("Lib/Lib.csproj").GetProperty("targets").TryGetProperty("build:netstandard2.0", out _));
    }

    [Fact]
    public void SingleFrameworkRidExecutable_GetsAFrameworkBuildForAMultiTargetedConsumer()
    {
        Directory.CreateDirectory(Path.Combine(workspace, "Consumer"));
        File.WriteAllText(Path.Combine(workspace, "Consumer", "Consumer.csproj"), """
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup><TargetFrameworks>net8.0;net9.0</TargetFrameworks></PropertyGroup>
              <ItemGroup><ProjectReference Include="../App/App.csproj" /></ItemGroup>
            </Project>
            """);

        var (project, warnings) = Analyze(
            frameworks: "<TargetFramework>net8.0</TargetFramework>",
            alsoAnalyze: "Consumer/Consumer.csproj");
        var targets = project.GetProperty("targets");
        var consumer = nodesByFile.GetProperty("Consumer/Consumer.csproj").GetProperty("targets");

        Assert.True(targets.TryGetProperty("build:net8.0", out _));
        Assert.True(targets.TryGetProperty("build:net8.0:release", out _));
        Assert.True(targets.TryGetProperty("build:net8.0:linux-x64", out _));
        Assert.Equal(
            """[{"projects":["App"],"target":"build:net8.0"}]""",
            consumer.GetProperty("build:net9.0").GetProperty("dependsOn").GetRawText());
        Assert.Equal(
            """[{"projects":["App"],"target":"build:net8.0:release"}]""",
            consumer.GetProperty("build:net9.0:release").GetProperty("dependsOn").GetRawText());
        Assert.DoesNotContain("skipping framework variants", warnings);
    }

    [Fact]
    public void ReleaseOnlyEvaluationFailure_KeepsTheProjectAndItsBaseTargets()
    {
        var (project, warnings) = Analyze(
            items: """<Import Project="ReleaseOnly.props" Condition="'$(Configuration)' == 'Release'" />""");
        var targets = project.GetProperty("targets");

        Assert.Contains("skipping framework targets for 'App/App.csproj'", warnings);
        Assert.Equal("dotnet build", targets.GetProperty("build").GetProperty("command").GetString());
        Assert.False(targets.TryGetProperty("build:net8.0", out _));
        Assert.False(targets.TryGetProperty("build:net8.0:linux-x64", out _));
    }

    [Fact]
    public void RuntimeOnlyEvaluationFailure_KeepsTheFrameworkTargets()
    {
        var (project, warnings) = Analyze(
            items: """<Import Project="LinuxOnly.props" Condition="'$(RuntimeIdentifier)' == 'linux-x64'" />""");
        var targets = project.GetProperty("targets");

        Assert.Contains("skipping RID targets for 'App/App.csproj'", warnings);
        Assert.True(targets.TryGetProperty("build:net8.0", out _));
        Assert.False(targets.TryGetProperty("build:net8.0:linux-x64", out _));
    }

    [Fact]
    public void RuntimeConditionedIncompatibleReference_SkipsOnlyThatRuntime()
    {
        Directory.CreateDirectory(Path.Combine(workspace, "Lib"));
        File.WriteAllText(Path.Combine(workspace, "Lib", "Lib.csproj"), """
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup>
            </Project>
            """);

        var (project, warnings) = Analyze(
            frameworks: "<TargetFramework>net8.0</TargetFramework>",
            items: """<ItemGroup><ProjectReference Include="../Lib/Lib.csproj" Condition="'$(RuntimeIdentifier)' == 'linux-x64'" /></ItemGroup>""",
            alsoAnalyze: "Lib/Lib.csproj");
        var targets = project.GetProperty("targets");

        Assert.Contains("skipping RID variant 'linux-x64'", warnings);
        Assert.False(targets.TryGetProperty("build:net8.0:linux-x64", out _));
        Assert.True(targets.TryGetProperty("build:net8.0:win-x64", out _));
    }

    [Fact]
    public void ReferenceWithoutVariants_IsBuiltByItsBaseBuildOfTheSameConfiguration()
    {
        Directory.CreateDirectory(Path.Combine(workspace, "Legacy"));
        File.WriteAllText(Path.Combine(workspace, "Legacy", "Legacy.csproj"), """
            <Project>
              <PropertyGroup><TargetFrameworkVersion>v4.8</TargetFrameworkVersion></PropertyGroup>
            </Project>
            """);

        var (project, _) = Analyze(
            items: """<ItemGroup><ProjectReference Include="../Legacy/Legacy.csproj" /></ItemGroup>""",
            alsoAnalyze: "Legacy/Legacy.csproj");
        var targets = project.GetProperty("targets");
        var legacy = nodesByFile.GetProperty("Legacy/Legacy.csproj").GetProperty("targets");

        Assert.True(legacy.TryGetProperty("build", out _));
        Assert.True(legacy.TryGetProperty("build:release", out _));
        Assert.Equal(
            """[{"projects":["Legacy"],"target":"build"}]""",
            targets.GetProperty("build:net8.0").GetProperty("dependsOn").GetRawText());
        Assert.Equal(
            """[{"projects":["Legacy"],"target":"build:release"}]""",
            targets.GetProperty("build:net8.0:release").GetProperty("dependsOn").GetRawText());
        Assert.Equal(
            """[{"projects":["Legacy"],"target":"build"}]""",
            targets.GetProperty("build:net8.0:linux-x64").GetProperty("dependsOn").GetRawText());
    }

    [Fact]
    public void FrameworkWithAnIncompatibleReference_KeepsTheBasePublish()
    {
        Directory.CreateDirectory(Path.Combine(workspace, "Lib"));
        File.WriteAllText(Path.Combine(workspace, "Lib", "Lib.csproj"), """
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup><TargetFramework>net9.0</TargetFramework></PropertyGroup>
            </Project>
            """);

        var (project, warnings) = Analyze(
            frameworks: "<TargetFrameworks>net8.0;net9.0</TargetFrameworks>",
            items: """<ItemGroup><ProjectReference Include="../Lib/Lib.csproj" /></ItemGroup>""",
            alsoAnalyze: "Lib/Lib.csproj");
        var targets = project.GetProperty("targets");

        Assert.Contains("framework 'net8.0' because the referenced project", warnings);
        Assert.True(targets.TryGetProperty("publish:net9.0", out _));
        Assert.False(targets.TryGetProperty("publish:net8.0", out _));
        Assert.Equal("dotnet publish", targets.GetProperty("publish").GetProperty("command").GetString());
    }

    [Fact]
    public void Collision_DoesNotOverwriteABaseTargetOrCreateAPublishWithAnUnrelatedBuild()
    {
        var (project, warnings) = Analyze(options: """{"publishTargetName":"build:net8.0:linux-x64"}""");
        var targets = project.GetProperty("targets");
        var existing = targets.GetProperty("build:net8.0:linux-x64");

        Assert.False(existing.GetProperty("metadata").TryGetProperty("runtimeIdentifier", out _));
        Assert.False(targets.TryGetProperty("build:net8.0:linux-x64:release", out _));
        Assert.False(targets.TryGetProperty("build:net8.0:linux-x64:net8.0:linux-x64", out _));
        Assert.Contains("already exists", warnings);
    }

    [Fact]
    public void RidConditionedLinkedItems_AreInputsOnlyOnTheirEvaluatedRuntime()
    {
        Directory.CreateDirectory(Path.Combine(workspace, "Shared"));
        File.WriteAllText(Path.Combine(workspace, "Shared", "Linux.cs"), "class Linux {}");
        File.WriteAllText(Path.Combine(workspace, "Shared", "Windows.cs"), "class Windows {}");
        var (project, _) = Analyze(items: """
            <ItemGroup Condition="'$(RuntimeIdentifier)' == 'linux-x64'">
              <Compile Include="../Shared/Linux.cs" />
            </ItemGroup>
            <ItemGroup Condition="'$(RuntimeIdentifier)' == 'win-x64'">
              <Compile Include="../Shared/Windows.cs" />
            </ItemGroup>
            """);
        var targets = project.GetProperty("targets");
        var linux = targets.GetProperty("build:net8.0:linux-x64").GetProperty("inputs")
            .EnumerateArray().Where(value => value.ValueKind == JsonValueKind.String).Select(value => value.GetString()).ToArray();
        var windows = targets.GetProperty("build:net8.0:win-x64").GetProperty("inputs")
            .EnumerateArray().Where(value => value.ValueKind == JsonValueKind.String).Select(value => value.GetString()).ToArray();

        Assert.Contains("{workspaceRoot}/Shared/Linux.cs", linux);
        Assert.DoesNotContain("{workspaceRoot}/Shared/Windows.cs", linux);
        Assert.Contains("{workspaceRoot}/Shared/Windows.cs", windows);
        Assert.DoesNotContain("{workspaceRoot}/Shared/Linux.cs", windows);
    }

    [Fact]
    public void ConfigurationDependentExecutability_WarnsAndSkipsRatherThanOfferingABrokenConfiguration()
    {
        var (project, warnings) = Analyze("""
            <OutputType Condition="'$(Configuration)' == 'Debug'">Library</OutputType>
            """);

        Assert.DoesNotContain(project.GetProperty("targets").EnumerateObject(),
            target => target.Name.Contains("linux-x64"));
        Assert.Contains("both Debug and Release", warnings);
    }
}
