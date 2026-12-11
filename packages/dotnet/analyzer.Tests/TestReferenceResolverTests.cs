using System.Text.Json;
using MsbuildAnalyzer.Utilities;
using Xunit;

namespace MsbuildAnalyzer.Tests;

/// <summary>
/// Unit tests for reading compile references out of <c>project.assets.json</c>.
/// </summary>
public class TestReferenceResolverTests : IDisposable
{
    private readonly string _packages =
        Path.Combine(Path.GetTempPath(), "nx-dotnet-packages-" + Guid.NewGuid().ToString("n"));

    public void Dispose()
    {
        if (Directory.Exists(_packages))
        {
            Directory.Delete(_packages, recursive: true);
        }
        GC.SuppressFinalize(this);
    }

    private string Touch(string relativePath)
    {
        var path = Path.Combine(_packages, relativePath);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        File.WriteAllText(path, "");
        return path;
    }

    private JsonElement Assets(string targetKey) => JsonDocument.Parse($$"""
        {
          "targets": {
            "{{targetKey}}": {
              "MSTest.TestFramework/3.6.0": {
                "type": "package",
                "compile": { "lib/net8.0/MSTest.TestFramework.dll": {} }
              },
              "Empty/1.0.0": {
                "type": "package",
                "compile": { "lib/net8.0/_._": {} }
              },
              "Shared/1.0.0": {
                "type": "project",
                "compile": { "bin/placeholder/Shared.dll": {} }
              }
            },
            "{{targetKey}}/osx-arm64": {
              "Runtime.Only/1.0.0": {
                "type": "package",
                "compile": { "lib/net8.0/Runtime.Only.dll": {} }
              }
            }
          },
          "libraries": {
            "MSTest.TestFramework/3.6.0": { "path": "mstest.testframework/3.6.0" },
            "Empty/1.0.0": { "path": "empty/1.0.0" },
            "Runtime.Only/1.0.0": { "path": "runtime.only/1.0.0" },
            "Shared/1.0.0": { "path": "../Shared/Shared.csproj" }
          },
          "packageFolders": { "{{_packages.Replace("\\", "\\\\")}}": {} }
        }
        """).RootElement;

    [Theory]
    [InlineData("net8.0")]
    [InlineData(".NETCoreApp,Version=v8.0")]
    public void ReadsCompileAssetsForTheTargetFramework(string targetKey)
    {
        var mstest = Touch("mstest.testframework/3.6.0/lib/net8.0/MSTest.TestFramework.dll");
        Touch("runtime.only/1.0.0/lib/net8.0/Runtime.Only.dll");

        var paths = TestReferenceResolver.PackageCompileAssets(Assets(targetKey), "net8.0", ".NETCoreApp,Version=v8.0");

        // The runtime-specific entry, the "_._" placeholder and the
        // ProjectReference are all left out.
        Assert.Equal([mstest], paths);
    }

    [Fact]
    public void AssetsWithoutTheTargetFramework_ResolveNothing()
    {
        Assert.Null(TestReferenceResolver.PackageCompileAssets(
            Assets("net9.0"), "net8.0", ".NETCoreApp,Version=v8.0"));
    }

    [Fact]
    public void NetFrameworkReferences_IncludeTheFacades()
    {
        var mscorlib = Touch("refasm/build/.NETFramework/v4.8/mscorlib.dll");
        var facade = Touch("refasm/build/.NETFramework/v4.8/Facades/System.Runtime.dll");
        Touch("refasm/build/.NETFramework/v4.8/mscorlib.xml");

        var paths = TestReferenceResolver.NetFrameworkReferencePaths(
            Path.Combine(_packages, "refasm", "build"), "v4.8");

        Assert.Equal(new[] { mscorlib, facade }.Order(StringComparer.Ordinal), paths.Order(StringComparer.Ordinal));
    }

    [Fact]
    public void NetFrameworkReferences_ForAMissingVersion_AreEmpty()
    {
        Touch("refasm/build/.NETFramework/v4.8/mscorlib.dll");

        Assert.Empty(TestReferenceResolver.NetFrameworkReferencePaths(
            Path.Combine(_packages, "refasm", "build"), "v4.7.2"));
    }

    [Fact]
    public void AssetFilesMissingFromThePackageFolder_AreSkipped()
    {
        Assert.Equal([], TestReferenceResolver.PackageCompileAssets(
            Assets("net8.0"), "net8.0", ".NETCoreApp,Version=v8.0"));
    }
}
