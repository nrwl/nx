using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using MsbuildAnalyzer.Models;
using MsbuildAnalyzer.Utilities;
using Xunit;

namespace MsbuildAnalyzer.Tests;

/// <summary>
/// Unit tests for discovery by attribute type.
///
/// MSTest and a "package" carrying a derived attribute and a test base are
/// compiled in memory, so package-supplied types are exercised without a
/// restore.
/// </summary>
public class SemanticTestScannerTests
{
    private const string UsingMsTest = "global using Microsoft.VisualStudio.TestTools.UnitTesting;";

    private static readonly MetadataReference[] Framework =
        ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!)
        .Split(Path.PathSeparator)
        .Where(path => Path.GetFileName(path) is "System.Runtime.dll" or "System.Private.CoreLib.dll" or "netstandard.dll")
        .Select(path => (MetadataReference)MetadataReference.CreateFromFile(path))
        .ToArray();

    private static readonly MetadataReference MsTest = Compile("MSTest.TestFramework", """
        namespace Microsoft.VisualStudio.TestTools.UnitTesting
        {
            using System;
            public class TestClassAttribute : Attribute { }
            public class TestMethodAttribute : Attribute { }
            public class DataTestMethodAttribute : TestMethodAttribute { }
            public class IgnoreAttribute : Attribute { }
            public class DoNotParallelizeAttribute : Attribute { }
            public class DiscoverInternalsAttribute : Attribute { }
        }
        """);

    private static readonly MetadataReference Package = Compile("Contoso.Testing", """
        namespace Contoso.Testing
        {
            using Microsoft.VisualStudio.TestTools.UnitTesting;
            public class RetryTestMethodAttribute : TestMethodAttribute { }
            public class UITestClassAttribute : TestClassAttribute { }
            public abstract class ContractTests
            {
                [TestMethod] public void Shared() { }
            }
        }
        """, MsTest);

    private static MetadataReference Compile(string name, string source, params MetadataReference[] references) =>
        CSharpCompilation.Create(
                name,
                [CSharpSyntaxTree.ParseText(source)],
                [.. Framework, .. references],
                new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary))
            .ToMetadataReference();

    private static TestDiscoveryResult Discover(SplitBy splitBy, params string[] sources) =>
        TestClassScanner.ScanSemantically(sources, [.. Framework, MsTest, Package], UsingMsTest, splitBy)!;

    private static List<string> Ids(SplitBy splitBy, params string[] sources) =>
        Discover(splitBy, sources).Units.Select(unit => unit.Id).ToList();

    [Fact]
    public void WithoutMsTestReferences_ReturnsNullSoTheCallerFallsBack()
    {
        var result = TestClassScanner.ScanSemantically(
            ["namespace Acme; [TestClass] public class LoginTests { [TestMethod] public void A() { } }"],
            Framework,
            "",
            SplitBy.Class);

        Assert.Null(result);
    }

    [Fact]
    public void WithoutACoreLibrary_ReturnsNullSoTheCallerFallsBack()
    {
        // System.Object would not resolve, so every base chain would look like
        // it hides tests.
        var result = TestClassScanner.ScanSemantically(
            ["namespace Acme; [TestClass] public class LoginTests { [TestMethod] public void A() { } }"],
            [MsTest],
            UsingMsTest,
            SplitBy.Method);

        Assert.Null(result);
    }

    [Theory]
    [InlineData("[method: TestMethod]")]
    [InlineData("[Microsoft.VisualStudio.TestTools.UnitTesting.TestMethod]")]
    [InlineData("[global::Microsoft.VisualStudio.TestTools.UnitTesting.TestMethodAttribute]")]
    public void AttributeSpellings_AllResolve(string attribute)
    {
        var ids = Ids(SplitBy.Method,
            $"namespace Acme; [TestClass] public class LoginTests {{ {attribute} public void A() {{ }} }}");

        Assert.Equal(["Acme.LoginTests.A"], ids);
    }

    [Fact]
    public void ReturnTargetedAttributes_AreNotTheMethods()
    {
        var result = Discover(SplitBy.Method,
            "namespace Acme; [TestClass] public class LoginTests " +
            "{ [TestMethod] public void A() { } [return: TestMethod] public int B() => 0; }");

        Assert.Equal(["Acme.LoginTests.A"], result.Units.Select(unit => unit.Id));
    }

    [Fact]
    public void SameNameResolvingDifferentlyPerNamespace_IsResolvedPerScope()
    {
        // One file, two namespace scopes: the cache must not carry Retry from
        // one into the other.
        var ids = Ids(SplitBy.Method,
            "namespace Acme { public class RetryAttribute : TestMethodAttribute { } " +
            "[TestClass] public class A { [Retry] public void T() { } } }\n" +
            "namespace Other { public class RetryAttribute : System.Attribute { } " +
            "[TestClass] public class B { [Retry] public void T() { } [TestMethod] public void U() { } } }");

        Assert.Equal(["Acme.A.T", "Other.B.U"], ids);
    }

    [Theory]
    [InlineData(SplitBy.Class, new[] { "Acme.LoginTests" })]
    [InlineData(SplitBy.Method, new[] { "Acme.LoginTests.A", "Acme.LoginTests.B" })]
    public void DiscoversOrdinaryTestClasses(SplitBy splitBy, string[] expected)
    {
        var ids = Ids(splitBy,
            "namespace Acme; [TestClass] public class LoginTests " +
            "{ [TestMethod] public void A() { } [DataTestMethod] public void B(int x) { } public void Helper() { } }");

        Assert.Equal(expected, ids);
    }

    // --- What matching by name missed ----------------------------------------

    [Fact]
    public void ProjectDeclaredAttributeDerivedFromTestMethod_IsATestMethod()
    {
        var ids = Ids(SplitBy.Method,
            "namespace Acme; public class RetryAttribute : TestMethodAttribute { }",
            "namespace Acme; [TestClass] public class LoginTests { [Retry] public void A() { } }");

        Assert.Equal(["Acme.LoginTests.A"], ids);
    }

    [Fact]
    public void PackageDeclaredAttributes_AreRecognized()
    {
        var ids = Ids(SplitBy.Method,
            "using Contoso.Testing; namespace Acme; " +
            "[UITestClass] public class LoginTests { [RetryTestMethod] public void A() { } }");

        Assert.Equal(["Acme.LoginTests.A"], ids);
    }

    [Theory]
    [InlineData(SplitBy.Class, new[] { "Acme.SqlTests" })]
    [InlineData(SplitBy.Method, new[] { "Acme.SqlTests.Own", "Acme.SqlTests.Shared" })]
    public void TestsInheritedFromAPackageBase_AreNamedOnTheDerivedClass(SplitBy splitBy, string[] expected)
    {
        var result = Discover(splitBy,
            "namespace Acme; [TestClass] public class SqlTests : Contoso.Testing.ContractTests " +
            "{ [TestMethod] public void Own() { } }");

        Assert.Equal(expected, result.Units.Select(unit => unit.Id));
        Assert.Equal(0, result.SkippedInherited);
    }

    [Fact]
    public void MethodMode_TestsInheritedFromAnInProjectBase_AreSplit()
    {
        var ids = Ids(SplitBy.Method,
            "namespace Acme; public abstract class BaseTests { [TestMethod] public void A() { } }",
            "namespace Acme; [TestClass] public class LoginTests : BaseTests { [TestMethod] public void B() { } }");

        Assert.Equal(["Acme.LoginTests.A", "Acme.LoginTests.B"], ids);
    }

    [Fact]
    public void OverriddenTestMethod_IsOneUnit()
    {
        var ids = Ids(SplitBy.Method,
            "namespace Acme; public abstract class BaseTests<T> { [TestMethod] public virtual void A() { } }",
            "namespace Acme; [TestClass] public class LoginTests : BaseTests<int> " +
            "{ [TestMethod] public override void A() { } }");

        Assert.Equal(["Acme.LoginTests.A"], ids);
    }

    [Fact]
    public void AttributeThatDoesNotResolve_FallsBackToItsName()
    {
        // A project's Using items may not cover the attribute, or it may come
        // from an unbuilt ProjectReference.
        var result = TestClassScanner.ScanSemantically(
            ["namespace Acme; [TestClass] public class LoginTests { [TestMethod] public void A() { } }"],
            [.. Framework, MsTest],
            "",
            SplitBy.Method)!;

        Assert.Equal(["Acme.LoginTests.A"], result.Units.Select(unit => unit.Id));
    }

    // --- An unresolved base class --------------------------------------------

    [Fact]
    public void ClassMode_BaseThatDoesNotResolve_IsAtomized()
    {
        var ids = Ids(SplitBy.Class,
            "namespace Acme; [TestClass] public class SqlTests : Shared.FromAProjectReference { }");

        Assert.Equal(["Acme.SqlTests"], ids);
    }

    [Fact]
    public void MethodMode_BaseThatDoesNotResolve_IsCounted()
    {
        var result = Discover(SplitBy.Method,
            "namespace Acme; [TestClass] public class SqlTests : Shared.FromAProjectReference " +
            "{ [TestMethod] public void Own() { } }");

        Assert.Empty(result.Units);
        Assert.Equal(1, result.SkippedInherited);
    }

    // --- The rules shared with the syntax pass -------------------------------

    [Fact]
    public void ClassWithNoTestsOwnOrInherited_IsUnrunnable()
    {
        var result = Discover(SplitBy.Class,
            "namespace Acme; public abstract class Helper { protected void Seed() { } }",
            "namespace Acme; [TestClass] public class A : Helper { }",
            "namespace Acme; [TestClass] public class B : System.IDisposable { public void Dispose() { } }");

        Assert.Empty(result.Units);
        Assert.Equal(2, result.SkippedUnrunnable);
    }

    [Fact]
    public void NestedAndGenericClasses_AreCounted()
    {
        var result = Discover(SplitBy.Class,
            "namespace Acme; public class Outer { [TestClass] public class Inner { [TestMethod] public void A() { } } }",
            "namespace Acme; [TestClass] public class Generic<T> { [TestMethod] public void A() { } }");

        Assert.Empty(result.Units);
        Assert.Equal(1, result.SkippedNested);
        Assert.Equal(1, result.SkippedGeneric);
    }

    [Fact]
    public void AbstractTestClass_IsNeitherAtomizedNorCounted()
    {
        var result = Discover(SplitBy.Class,
            "namespace Acme; [TestClass] public abstract class BaseTests { [TestMethod] public void A() { } }");

        Assert.Empty(result.Units);
        Assert.Equal(0, result.SkippedUnrunnable);
    }

    [Fact]
    public void IgnoredAndNonPublicClasses_AreUnrunnable()
    {
        var result = Discover(SplitBy.Class,
            "namespace Acme; [TestClass, Ignore] public class Ignored { [TestMethod] public void A() { } }",
            "namespace Acme; [TestClass] internal class Hidden { [TestMethod] public void A() { } }");

        Assert.Empty(result.Units);
        Assert.Equal(2, result.SkippedUnrunnable);
    }

    [Fact]
    public void DiscoverInternals_KeepsNonPublicClasses()
    {
        var ids = Ids(SplitBy.Class,
            "[assembly: DiscoverInternals]",
            "namespace Acme; [TestClass] internal class Hidden { [TestMethod] public void A() { } }");

        Assert.Equal(["Acme.Hidden"], ids);
    }

    [Fact]
    public void MethodMode_IgnoredAndGenericMethods_AreCounted()
    {
        var result = Discover(SplitBy.Method,
            "namespace Acme; [TestClass] public class LoginTests " +
            "{ [TestMethod] public void A() { } [TestMethod, Ignore] public void B() { } " +
            "[TestMethod] public void C<T>() { } }");

        Assert.Equal(["Acme.LoginTests.A"], result.Units.Select(unit => unit.Id));
        Assert.Equal(1, result.SkippedUnrunnable);
        Assert.Equal(1, result.SkippedGeneric);
    }

    [Fact]
    public void DoNotParallelize_IsReadAtEveryLevel()
    {
        var units = Discover(SplitBy.Method,
            "namespace Acme; [TestClass, DoNotParallelize] public class Serial { [TestMethod] public void A() { } }",
            "namespace Acme; [TestClass] public class Mixed " +
            "{ [TestMethod, DoNotParallelize] public void A() { } [TestMethod] public void B() { } }").Units;

        Assert.Equal(
            [("Acme.Mixed.A", true), ("Acme.Mixed.B", false), ("Acme.Serial.A", true)],
            units.Select(unit => (unit.Id, unit.DoNotParallelize)));

        Assert.All(
            Discover(SplitBy.Class,
                "[assembly: DoNotParallelize]",
                "namespace Acme; [TestClass] public class LoginTests { [TestMethod] public void A() { } }").Units,
            unit => Assert.True(unit.DoNotParallelize));
    }

    [Fact]
    public void ConditionalSources_FollowTheProjectsSymbols()
    {
        var source =
            "namespace Acme; [TestClass] public class LoginTests { [TestMethod] public void A() { } }\n" +
            "#if !DEBUG\n" +
            "[TestClass] public class ReleaseOnly { [TestMethod] public void A() { } }\n" +
            "#endif";

        var result = TestClassScanner.ScanSemantically(
            [source],
            [.. Framework, MsTest],
            UsingMsTest,
            SplitBy.Class,
            new CSharpParseOptions(LanguageVersion.Preview).WithPreprocessorSymbols("DEBUG"))!;

        Assert.Equal(["Acme.LoginTests"], result.Units.Select(unit => unit.Id));
    }
}
