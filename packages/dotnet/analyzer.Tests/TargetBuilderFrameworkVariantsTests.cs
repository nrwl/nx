using MsbuildAnalyzer.Models;
using MsbuildAnalyzer.Utilities;
using Xunit;

namespace MsbuildAnalyzer.Tests;

public class TargetBuilderFrameworkVariantsTests
{
    private static FrameworkVariant Variant(string tfm) => new()
    {
        TargetFramework = tfm,
        Inputs = ["production", $"!{{projectRoot}}/{tfm}-excluded.cs"],
        Configurations = new[] { "debug", "release" }.ToDictionary(configuration => configuration, configuration =>
            new EvaluatedProperties(new()
            {
                ["Configuration"] = configuration == "debug" ? "Debug" : "Release",
                ["OutputPath"] = $"bin/{configuration}/{tfm}",
                ["IntermediateOutputPath"] = $"obj/{configuration}/{tfm}",
                ["PublishDir"] = $"bin/{configuration}/{tfm}/publish/"
            }))
    };

    private static BuildTargetsResult Build(PluginOptions? options = null, List<FrameworkVariant>? variants = null, bool isTest = false) =>
        TargetBuilder.BuildTargets("App", "App.csproj", isTest, true, [], new Dictionary<string, string>(),
            "/workspace/Debug/App", "/workspace", options ?? new(), null, [],
            variants ?? [Variant("net10.0"), Variant("netstandard2.1")]);

    [Fact]
    public void BaseBuild_StaysAnAllFrameworkBuildBesideTfmLeaves()
    {
        var result = Build();
        var build = result.Targets["build"];
        Assert.Equal("dotnet build", build.Command);
        Assert.True(build.Cache);
        Assert.Equal(new[] { "^build" }, build.DependsOn);
        Assert.Equal("dotnet build", result.Targets["build:release"].Command);
        Assert.Equal(new[] { "build", "build:release", "build:net10.0", "build:netstandard2.1" }, result.TargetGroups!["Build"]);
        Assert.DoesNotContain(result.Targets.Keys, name => name.EndsWith("-release"));
    }

    [Fact]
    public void BasePublish_AggregatesSelfContainedTfmPublishes()
    {
        var result = Build();
        var publish = result.Targets["publish"];
        Assert.Equal("nx:noop", publish.Executor);
        Assert.False(publish.Cache);
        Assert.Empty(publish.Outputs!);
        Assert.Equal(new[] { "publish:net10.0", "publish:netstandard2.1" }, publish.DependsOn);
        Assert.Equal(new[] { "publish", "publish:net10.0", "publish:netstandard2.1" }, result.TargetGroups!["Publish"]);

        var leaf = result.Targets["publish:net10.0"];
        Assert.Equal("dotnet publish {args.nxArgs}", leaf.Command);
        Assert.Null(leaf.DependsOn);
        Assert.Equal("release", leaf.DefaultConfiguration);
        Assert.Equal("publish", leaf.Metadata!.VariantOf);
        Assert.Contains("--framework", leaf.Configurations!["release"].Args!);
        Assert.DoesNotContain("--no-build", leaf.Configurations["release"].Args!);
        Assert.Contains("Debug/App/bin/release/net10.0/publish", leaf.Configurations["release"].NxOutputs!.Values);
        Assert.DoesNotContain(leaf.Configurations["release"].NxOutputs!.Values, path => path.Contains("netstandard2.1"));
    }

    [Fact]
    public void TestProject_GetsTfmTestLeavesWithSeparateResults()
    {
        var result = Build(isTest: true);
        Assert.Equal("dotnet test", result.Targets["test"].Command);
        Assert.Equal(new[] { "test", "test:net10.0", "test:netstandard2.1" }, result.TargetGroups!["Test"]);

        var leaf = result.Targets["test:net10.0"];
        Assert.Equal(new[] { "build:net10.0" }, leaf.DependsOn);
        Assert.Equal("test", leaf.Metadata!.VariantOf);
        Assert.Equal(new[] { "{projectRoot}/TestResults/net10.0" }, leaf.Outputs);
        Assert.Contains("./TestResults/net10.0", leaf.Configurations!["debug"].Args!);
        Assert.Equal("default", leaf.Inputs![0]);
    }

    [Fact]
    public void Leaf_HasEvaluatedConfigurationOutputsAndBuildsCompatibleReferencesItself()
    {
        var leaf = Build().Targets["build:net10.0"];
        Assert.Equal("build", leaf.Metadata!.VariantOf);
        Assert.Equal("net10.0", leaf.Metadata.TargetFramework);
        Assert.Null(leaf.DependsOn);
        Assert.Equal("debug", leaf.DefaultConfiguration);
        Assert.Contains("--framework", leaf.Configurations!["release"].Args!);
        Assert.DoesNotContain("--no-dependencies", leaf.Configurations["release"].Args!);
        Assert.Contains("Debug/App/bin/release/net10.0/**/*", leaf.Configurations["release"].NxOutputs!.Values);
        Assert.DoesNotContain(leaf.Configurations["release"].NxOutputs!.Values, path => path.Contains("bin/debug"));
        Assert.Equal(Variant("net10.0").Inputs, leaf.Inputs);
        Assert.False(leaf.Options!.ForwardAllArgs);
        Assert.Equal("dotnet build {args.nxArgs}", leaf.Command);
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
    public void RenameAndCollision_DoNotOverwriteExistingTargetsOrEmitIncompleteAggregate()
    {
        var renamed = Build(new() { BuildTargetName = "compile" });
        Assert.Equal("compile", renamed.Targets["compile:net10.0"].Metadata!.VariantOf);
        var collision = Build(new() { PublishTargetName = "build:net10.0" });
        Assert.NotEqual("build", collision.Targets["build:net10.0"].Metadata!.VariantOf);
        Assert.Equal("dotnet build", collision.Targets["build"].Command);
        Assert.Equal(new[] { "build", "build:release", "build:netstandard2.1" }, collision.TargetGroups!["Build"]);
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
        Assert.False(result.Targets["publish:net10.0"].Cache);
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
