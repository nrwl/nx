using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using MsbuildAnalyzer.Models;
using MsbuildAnalyzer.Utilities;
using Xunit;

namespace MsbuildAnalyzer.Tests;

/// <summary>
/// Unit tests for reading base classes out of referenced projects, which have
/// no built output while the project graph is computed.
/// </summary>
public class SemanticTestScannerPullInTests : IDisposable
{
    private readonly string _referenced =
        Path.Combine(Path.GetTempPath(), "nx-dotnet-referenced-" + Guid.NewGuid().ToString("n"));

    private static readonly MetadataReference[] Framework =
        ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!)
        .Split(Path.PathSeparator)
        .Where(path => Path.GetFileName(path) is "System.Runtime.dll" or "System.Private.CoreLib.dll")
        .Select(path => (MetadataReference)MetadataReference.CreateFromFile(path))
        .ToArray();

    private static readonly MetadataReference MsTest = CSharpCompilation.Create(
            "MSTest.TestFramework",
            [CSharpSyntaxTree.ParseText("""
                namespace Microsoft.VisualStudio.TestTools.UnitTesting
                {
                    public class TestClassAttribute : System.Attribute { }
                    public class TestMethodAttribute : System.Attribute { }
                }
                """)],
            Framework,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
        .ToMetadataReference();

    public void Dispose()
    {
        if (Directory.Exists(_referenced))
        {
            Directory.Delete(_referenced, recursive: true);
        }
        GC.SuppressFinalize(this);
    }

    private string Write(string name, string source)
    {
        Directory.CreateDirectory(_referenced);
        var path = Path.Combine(_referenced, name);
        File.WriteAllText(path, "using Microsoft.VisualStudio.TestTools.UnitTesting;\n" + source);
        return path;
    }

    private (TestDiscoveryResult Result, List<string> Pulled) Discover(string source, params string[] referenced) =>
        Discover(SplitBy.Method, source, referenced);

    private (TestDiscoveryResult Result, List<string> Pulled) Discover(
        SplitBy splitBy, string source, params string[] referenced)
    {
        var pulled = new List<string>();
        var result = TestClassScanner.ScanSemantically(
            [source],
            [.. Framework, MsTest],
            "global using Microsoft.VisualStudio.TestTools.UnitTesting;",
            splitBy,
            referencedSources: () => referenced,
            pulledSources: pulled)!;
        return (result, pulled);
    }

    [Fact]
    public void TestsOnABaseInAReferencedProject_AreSplit()
    {
        var shared = Write("ContractTests.cs",
            "namespace Shared; public abstract class ContractTests<T> { [TestMethod] public void Shared() { } }");
        var unrelated = Write("Unrelated.cs", "namespace Shared; public class Unrelated { }");

        var (result, pulled) = Discover(
            "namespace Acme; [TestClass] public class SqlTests : Shared.ContractTests<int> " +
            "{ [TestMethod] public void Own() { } }",
            shared, unrelated);

        Assert.Equal(["Acme.SqlTests.Own", "Acme.SqlTests.Shared"], result.Units.Select(unit => unit.Id));
        Assert.Equal(0, result.SkippedInherited);
        // Only the declaring file is read into the compilation, and reported
        // so that editing it invalidates the cached analysis.
        Assert.Equal([shared], pulled);
    }

    [Fact]
    public void BasesOfBases_AreFollowed()
    {
        var middle = Write("Middle.cs", "namespace Shared; public abstract class Middle : Root { }");
        var root = Write("Root.cs", "namespace Shared; public abstract class Root { [TestMethod] public void Deep() { } }");

        var (result, pulled) = Discover(
            "namespace Acme; [TestClass] public class SqlTests : Shared.Middle { }", middle, root);

        Assert.Equal(["Acme.SqlTests.Deep"], result.Units.Select(unit => unit.Id));
        Assert.Equal([middle, root], pulled.Order(StringComparer.Ordinal));
    }

    [Fact]
    public void ClassesPulledIn_AreNotTreatedAsThisProjectsTests()
    {
        var shared = Write("SharedTests.cs",
            "namespace Shared; [TestClass] public class SharedTests { [TestMethod] public void T() { } }");

        var (result, _) = Discover(
            "namespace Acme; [TestClass] public class SqlTests : Shared.SharedTests { }", shared);

        Assert.Equal(["Acme.SqlTests.T"], result.Units.Select(unit => unit.Id));
    }

    [Fact]
    public void HelperClassBases_AreNotPulledIn()
    {
        var product = Write("Detector.cs", "namespace Product; public abstract class Detector { }");

        var (_, pulled) = Discover(
            "namespace Acme; public class FakeDetector : Product.Detector { } " +
            "[TestClass] public class Tests { [TestMethod] public void T() { } }",
            product);

        Assert.Empty(pulled);
    }

    [Fact]
    public void ClassMode_ReadsNoReferencedProjects()
    {
        // The class gets its own task whatever its base holds, so reading the
        // referenced projects would only cost time.
        var shared = Write("ContractTests.cs",
            "namespace Shared; public abstract class ContractTests { [TestMethod] public void Shared() { } }");

        var (result, pulled) = Discover(
            SplitBy.Class, "namespace Acme; [TestClass] public class SqlTests : Shared.ContractTests { }", shared);

        Assert.Equal(["Acme.SqlTests"], result.Units.Select(unit => unit.Id));
        Assert.Empty(pulled);
    }

    [Fact]
    public void BaseFoundNowhere_StillStopsAMethodSplit()
    {
        var (result, pulled) = Discover(
            "namespace Acme; [TestClass] public class SqlTests : Shared.Missing { [TestMethod] public void Own() { } }",
            Write("Unrelated.cs", "namespace Shared; public class Unrelated { }"));

        Assert.Empty(result.Units);
        Assert.Equal(1, result.SkippedInherited);
        Assert.Empty(pulled);
    }
}
