using MsbuildAnalyzer.Models;
using MsbuildAnalyzer.Utilities;
using Xunit;

namespace MsbuildAnalyzer.Tests;

public class TargetBuilderFrameworkVariantsTests
{
    private static FrameworkVariant Variant(string tfm) => new()
    {
        TargetFramework = tfm,
        Dependencies = new()
        {
            ["debug"] = [new VariantDependency("Common", "netstandard2.0")],
            ["release"] = [new VariantDependency("Common", "netstandard2.0")]
        },
        Inputs = ["production", $"!{{projectRoot}}/{tfm}-excluded.cs", new { dependentTasksOutputFiles = "**/*", transitive = true }],
        Configurations = new[] { "debug", "release" }.ToDictionary(configuration => configuration, configuration =>
            new EvaluatedProperties(new()
            {
                ["Configuration"] = configuration == "debug" ? "Debug" : "Release",
                ["OutputPath"] = $"bin/{configuration}/{tfm}",
                ["IntermediateOutputPath"] = $"obj/{configuration}/{tfm}",
                ["PublishDir"] = $"bin/{configuration}/{tfm}/publish/"
            }))
    };

    private static BuildTargetsResult Build(
        PluginOptions? options = null, List<FrameworkVariant>? variants = null, bool isTest = false, bool referenced = false,
        string[]? declared = null) =>
        TargetBuilder.BuildTargets("App", "App.csproj", isTest, true, [], new Dictionary<string, string>(),
            "/workspace/Debug/App", "/workspace", options ?? new(), null, [],
            variants ?? [Variant("net10.0"), Variant("netstandard2.1")], referenced, declared);

    private static string Json(object? value) => System.Text.Json.JsonSerializer.Serialize(value);

    [Fact]
    public void BaseBuild_StaysAnAllFrameworkBuildBesideOneLeafPerConfiguration()
    {
        var result = Build();
        var build = result.Targets["build"];
        Assert.Equal("dotnet build", build.Command);
        Assert.True(build.Cache);
        Assert.Equal(new[] { "^build" }, build.DependsOn);
        Assert.Equal("dotnet build", result.Targets["build:release"].Command);
        Assert.Equal(new[]
        {
            "build", "build:release",
            "build:net10.0", "build:net10.0:release",
            "build:netstandard2.1", "build:netstandard2.1:release"
        }, result.TargetGroups!["Build"]);
        Assert.DoesNotContain(result.Targets.Keys, name => name.EndsWith("-release"));
    }

    [Fact]
    public void Leaves_CarryNoNxConfigurations()
    {
        var result = Build(isTest: true);
        Assert.All(result.Targets.Where(target => target.Value.Metadata?.VariantOf is not null), target =>
        {
            Assert.Null(target.Value.Configurations);
            Assert.Null(target.Value.DefaultConfiguration);
        });
    }

    [Fact]
    public void BasePublish_AggregatesReleasePublishesPinnedToReleaseBuilds()
    {
        var result = Build();
        var publish = result.Targets["publish"];
        Assert.Equal("nx:noop", publish.Executor);
        Assert.False(publish.Cache);
        Assert.Empty(publish.Outputs!);
        Assert.Null(publish.Configurations);
        Assert.Equal(new[] { "publish:net10.0", "publish:netstandard2.1" }, publish.DependsOn);
        var single = publish.Metadata!.SingleCommand!;
        Assert.Equal("dotnet publish", single.Command);
        Assert.Equal(new[] { "build:release" }, single.DependsOn);
        Assert.Null(single.Metadata!.SingleCommand);
        Assert.Equal(new[]
        {
            "publish",
            "publish:net10.0:debug", "publish:net10.0",
            "publish:netstandard2.1:debug", "publish:netstandard2.1"
        }, result.TargetGroups!["Publish"]);

        var release = result.Targets["publish:net10.0"];
        Assert.Equal("dotnet publish {args.nxArgs}", release.Command);
        Assert.Equal(new[] { "build:net10.0:release" }, release.DependsOn);
        Assert.Equal("publish", release.Metadata!.VariantOf);
        Assert.Equal("release", release.Metadata.Configuration);
        Assert.Contains("--no-build", release.Options!.Args!);
        Assert.Contains("Release", release.Options.Args!);
        Assert.Contains("Debug/App/bin/release/net10.0/publish", release.Options.NxOutputs!.Values);
        Assert.DoesNotContain(release.Options.NxOutputs!.Values, path => path.Contains("netstandard2.1"));
        var dependencyOutputs = release.Inputs!
            .Select(input => input.GetType().GetProperty("dependentTasksOutputFiles")?.GetValue(input))
            .OfType<string>().Single();
        Assert.StartsWith("!", dependencyOutputs);
        Assert.Contains("PublishOutputs.*.txt", dependencyOutputs);

        Assert.Equal(new[] { "build:net10.0" }, result.Targets["publish:net10.0:debug"].DependsOn);
    }

    [Fact]
    public void BasePublish_StaysASinglePublishWhenAFrameworkHasNoReleasePublish()
    {
        var outside = Variant("netstandard2.1");
        outside.Configurations["release"] = new EvaluatedProperties(new()
        {
            ["Configuration"] = "Release",
            ["OutputPath"] = "bin/release/netstandard2.1",
            ["IntermediateOutputPath"] = "obj/release/netstandard2.1",
            ["PublishDir"] = "../../../outside/publish/"
        });
        var result = Build(variants: [Variant("net10.0"), outside]);

        Assert.True(result.Targets.ContainsKey("publish:net10.0"));
        Assert.False(result.Targets.ContainsKey("publish:netstandard2.1"));
        Assert.NotEqual("nx:noop", result.Targets["publish"].Executor);
        Assert.Equal("dotnet publish", result.Targets["publish"].Command);
    }

    [Fact]
    public void BasePublish_StaysASinglePublishWhenADeclaredFrameworkHasNoVariant()
    {
        var result = Build(declared: ["net10.0", "net8.0", "netstandard2.1"]);

        Assert.True(result.Targets.ContainsKey("publish:net10.0"));
        Assert.NotEqual("nx:noop", result.Targets["publish"].Executor);
        Assert.Equal("dotnet publish", result.Targets["publish"].Command);
    }

    [Fact]
    public void TestProject_GetsTestLeavesPinnedToTheMatchingBuild()
    {
        var result = Build(isTest: true);
        Assert.Equal("dotnet test", result.Targets["test"].Command);
        Assert.Equal(new[]
        {
            "test",
            "test:net10.0", "test:net10.0:release",
            "test:netstandard2.1", "test:netstandard2.1:release"
        }, result.TargetGroups!["Test"]);

        var debug = result.Targets["test:net10.0"];
        Assert.Equal(new[] { "build:net10.0" }, debug.DependsOn);
        Assert.Equal("test", debug.Metadata!.VariantOf);
        Assert.Equal(new[] { "{projectRoot}/TestResults/net10.0/debug" }, debug.Outputs);
        Assert.Contains("./TestResults/net10.0/debug", debug.Options!.Args!);
        Assert.Equal("default", debug.Inputs![0]);

        var release = result.Targets["test:net10.0:release"];
        Assert.Equal(new[] { "build:net10.0:release" }, release.DependsOn);
        Assert.Contains("Release", release.Options!.Args!);
    }

    [Fact]
    public void Leaf_HasEvaluatedConfigurationOutputsAndDependsOnTheReferencedFrameworkBuild()
    {
        var result = Build();
        var debug = result.Targets["build:net10.0"];
        var release = result.Targets["build:net10.0:release"];
        Assert.Equal("build", release.Metadata!.VariantOf);
        Assert.Equal("net10.0", release.Metadata.TargetFramework);
        Assert.Equal("release", release.Metadata.Configuration);
        Assert.Equal("""[{"projects":["Common"],"target":"build:netstandard2.0:release"}]""", Json(release.DependsOn));
        Assert.Equal("""[{"projects":["Common"],"target":"build:netstandard2.0"}]""", Json(debug.DependsOn));
        // `build` writes the same output folders, so a leaf never runs beside it.
        Assert.False(release.Parallelism);
        Assert.False(debug.Parallelism);
        Assert.Contains("--framework", release.Options!.Args!);
        Assert.Contains("Release", release.Options.Args!);
        Assert.Contains("Debug", debug.Options!.Args!);
        Assert.Contains("--no-dependencies", release.Options.Args!);
        Assert.Contains("Debug/App/bin/release/net10.0/**/*", release.Options.NxOutputs!.Values);
        Assert.DoesNotContain(release.Options.NxOutputs!.Values, path => path.Contains("bin/debug"));
        Assert.Equal(Variant("net10.0").Inputs, release.Inputs);
        Assert.False(release.Options.ForwardAllArgs);
        Assert.Equal("dotnet build {args.nxArgs}", release.Command);
    }

    [Fact]
    public void OptOutAndSingleTfm_KeepOrdinaryTargets()
    {
        foreach (var result in new[] { Build(new() { TfmVariants = false }), Build(variants: [Variant("net10.0")]) })
        {
            Assert.Equal("dotnet build", result.Targets["build"].Command);
            Assert.True(result.Targets.ContainsKey("build:release"));
            Assert.Null(result.TargetGroups);
        }
    }

    [Fact]
    public void SingleFramework_GetsBuildLeavesOnlyWhenAVariantReferencesIt()
    {
        Assert.False(Build(variants: [Variant("netstandard2.0")]).Targets.ContainsKey("build:netstandard2.0"));

        var referenced = Build(variants: [Variant("netstandard2.0")], referenced: true);
        Assert.Equal(new[] { "build", "build:release", "build:netstandard2.0", "build:netstandard2.0:release" },
            referenced.TargetGroups!["Build"]);
        Assert.False(referenced.Targets.ContainsKey("publish:netstandard2.0"));
        Assert.Equal("dotnet publish", referenced.Targets["publish"].Command);
    }

    [Fact]
    public void RenameAndCollision_DoNotOverwriteExistingTargetsOrEmitIncompleteAggregate()
    {
        var renamed = Build(new() { BuildTargetName = "compile" });
        Assert.Equal("compile", renamed.Targets["compile:net10.0"].Metadata!.VariantOf);
        Assert.Equal("""[{"projects":["Common"],"target":"compile:netstandard2.0:release"}]""",
            Json(renamed.Targets["compile:net10.0:release"].DependsOn));
        var collision = Build(new() { PublishTargetName = "build:net10.0" });
        Assert.NotEqual("build", collision.Targets["build:net10.0"].Metadata!.VariantOf);
        Assert.False(collision.Targets.ContainsKey("build:net10.0:release"));
        Assert.Equal("dotnet build", collision.Targets["build"].Command);
        Assert.Equal(new[] { "build", "build:release", "build:netstandard2.1", "build:netstandard2.1:release" },
            collision.TargetGroups!["Build"]);
    }

    [Fact]
    public void OverlappingEvaluatedFrameworkPaths_DisableCachingWithoutRemovingLeaves()
    {
        var variants = new[] { "net10.0", "netstandard2.1" }.Select(tfm => Variant(tfm) with
        {
            Configurations = new[] { "debug", "release" }.ToDictionary(configuration => configuration, configuration =>
                new EvaluatedProperties(new()
                {
                    ["Configuration"] = configuration,
                    ["OutputPath"] = $"bin/{configuration}/shared",
                    ["IntermediateOutputPath"] = $"obj/{configuration}/{tfm}",
                    ["PublishDir"] = $"bin/{configuration}/shared/publish/"
                }))
        }).ToList();
        var result = Build(variants: variants);
        Assert.False(result.Targets["build:net10.0"].Cache);
        Assert.False(result.Targets["build:netstandard2.1"].Cache);
        Assert.False(result.Targets["build:net10.0:release"].Cache);
        Assert.False(result.Targets["publish:net10.0"].Cache);
    }

    [Fact]
    public void DirectoriesDifferingOnlyInCase_AreTreatedAsShared()
    {
        var variants = new[] { ("net10.0", "bin", "publish"), ("netstandard2.1", "BIN", "PUBLISH") }
            .Select(variant => Variant(variant.Item1) with
            {
                Configurations = new[] { "debug", "release" }.ToDictionary(configuration => configuration, configuration =>
                    new EvaluatedProperties(new()
                    {
                        ["Configuration"] = configuration == "debug" ? "Debug" : "Release",
                        ["OutputPath"] = $"{variant.Item2}/{configuration}/shared",
                        ["IntermediateOutputPath"] = $"obj/{configuration}/{variant.Item1}",
                        ["PublishDir"] = $"{variant.Item3}/{configuration}/"
                    }))
            }).ToList();
        var result = Build(variants: variants);

        Assert.False(result.Targets["build:net10.0"].Cache);
        Assert.False(result.Targets["build:netstandard2.1"].Cache);
        Assert.False(result.Targets["publish:net10.0"].Cache);
        Assert.False(result.Targets["publish:net10.0"].Parallelism);
    }

    [Fact]
    public void SharedPublishDir_DisablesCachingAndParallelRunsForThosePublishes()
    {
        var variants = new[] { "net10.0", "netstandard2.1" }.Select(tfm => Variant(tfm) with
        {
            Configurations = new[] { "debug", "release" }.ToDictionary(configuration => configuration, configuration =>
                new EvaluatedProperties(new()
                {
                    ["Configuration"] = configuration == "debug" ? "Debug" : "Release",
                    ["OutputPath"] = $"bin/{configuration}/{tfm}",
                    ["IntermediateOutputPath"] = $"obj/{configuration}/{tfm}",
                    ["PublishDir"] = "shared-publish/"
                }))
        }).ToList();
        var result = Build(variants: variants);

        Assert.True(result.Targets["build:net10.0:release"].Cache);
        foreach (var name in new[] { "publish:net10.0", "publish:netstandard2.1", "publish:net10.0:debug" })
        {
            Assert.False(result.Targets[name].Cache);
            Assert.False(result.Targets[name].Parallelism);
        }

        var separate = Build();
        Assert.True(separate.Targets["publish:net10.0"].Cache);
        Assert.Null(separate.Targets["publish:net10.0"].Parallelism);
    }

    [Fact]
    public void SharedOpenApiDocuments_DisableCachingRatherThanClaimingAnotherFrameworksDocuments()
    {
        var variants = new[] { "net10.0", "netstandard2.1" }.Select(tfm => Variant(tfm) with
        {
            Configurations = new[] { "debug", "release" }.ToDictionary(configuration => configuration, configuration =>
                new EvaluatedProperties(new()
                {
                    ["Configuration"] = configuration,
                    ["OutputPath"] = $"bin/{configuration}/{tfm}",
                    ["IntermediateOutputPath"] = $"obj/{configuration}/{tfm}",
                    ["OpenApiDocumentsDirectory"] = "openapi"
                }))
        }).ToList();
        var result = Build(variants: variants);
        Assert.False(result.Targets["build:net10.0"].Cache);
        Assert.False(result.Targets["build:netstandard2.1"].Cache);
    }
}
