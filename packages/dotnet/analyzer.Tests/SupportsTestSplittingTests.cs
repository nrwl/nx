using MsbuildAnalyzer;
using Xunit;

namespace MsbuildAnalyzer.Tests;

/// <summary>
/// Unit tests for the gate that decides whether a project's tests can be split.
///
/// Getting this wrong is not a build error. The emitted tasks use options that
/// only reach the test platform when MSTest runs on it and `dotnet test` hands
/// them over; short of that, `dotnet test` routes through the VSTest bridge,
/// which accepts the same arguments and ignores them. Every split task would
/// then run the whole suite and report success. Each configuration that decides
/// the answer is pinned here.
/// </summary>
public class SupportsTestSplittingTests
{
    private static Dictionary<string, string> Props(params (string Key, string Value)[] entries) =>
        entries.ToDictionary(e => e.Key, e => e.Value);

    private const string Runner = "EnableMSTestRunner";
    private const string DotnetTestSupport = "TestingPlatformDotnetTestSupport";
    private const string PlatformApplication = "IsTestingPlatformApplication";
    private const string SdkVersion = "NETCoreSdkVersion";

    private static bool Supports(Dictionary<string, string> properties, bool globalJsonSelectsTestingPlatform = false) =>
        Analyzer.SupportsTestSplitting(properties, globalJsonSelectsTestingPlatform);

    [Fact]
    public void BothProperties_AreSufficient()
    {
        // Also covers MSTest.Sdk on an SDK below 10, which sets both.
        Assert.True(Supports(Props((Runner, "true"), (DotnetTestSupport, "true"))));
    }

    [Fact]
    public void CasingOfThePropertyValueDoesNotMatter()
    {
        Assert.True(Supports(Props((Runner, "True"), (DotnetTestSupport, "TRUE"))));
    }

    [Fact]
    public void GlobalJsonRunner_OnSdk10_IsSufficient()
    {
        // MSTest.Sdk 4 on SDK 10 leaves TestingPlatformDotnetTestSupport unset
        // and relies on global.json to route `dotnet test` at the platform.
        Assert.True(Supports(
            Props((Runner, "true"), (PlatformApplication, "true"), (SdkVersion, "10.0.100")),
            globalJsonSelectsTestingPlatform: true));
    }

    // --- The cases that must be refused -------------------------------------

    [Fact]
    public void RunnerAlone_IsNotEnough()
    {
        // What MSTest 4 evaluates to with only EnableMSTestRunner set: its
        // targets derive IsTestingPlatformApplication from the runner property.
        // `dotnet test` on SDK 9 still uses the VSTest bridge, which runs every
        // test and exits zero whatever the filter says.
        Assert.False(Supports(
            Props((Runner, "true"), (PlatformApplication, "true"), (SdkVersion, "9.0.300"))));
    }

    [Fact]
    public void RunnerAlone_OnSdk10WithoutGlobalJsonRunner_IsNotEnough()
    {
        Assert.False(Supports(
            Props((Runner, "true"), (PlatformApplication, "true"), (SdkVersion, "10.0.100"))));
    }

    [Fact]
    public void GlobalJsonRunner_BelowSdk10_IsNotEnough()
    {
        // SDKs before 10 do not read test.runner from global.json.
        Assert.False(Supports(
            Props((Runner, "true"), (PlatformApplication, "true"), (SdkVersion, "9.0.300")),
            globalJsonSelectsTestingPlatform: true));
    }

    [Fact]
    public void DotnetTestSupportAlone_IsNotEnough()
    {
        // Routes `dotnet test` at the platform, but the project still executes
        // under VSTest.
        Assert.False(Supports(Props((DotnetTestSupport, "true"))));
    }

    [Fact]
    public void GlobalJsonRunnerWithoutMSTestRunner_IsNotEnough()
    {
        Assert.False(Supports(
            Props((PlatformApplication, "true"), (SdkVersion, "10.0.100")),
            globalJsonSelectsTestingPlatform: true));
    }

    [Fact]
    public void EitherPropertySetToFalse_IsNotEnough()
    {
        Assert.False(Supports(Props((Runner, "false"), (DotnetTestSupport, "true"))));
        Assert.False(Supports(Props((Runner, "true"), (DotnetTestSupport, "false"))));
    }

    [Fact]
    public void ExplicitDotnetTestSupportFalse_VetoesGlobalJsonRunner()
    {
        Assert.False(Supports(
            Props((Runner, "true"), (DotnetTestSupport, "false"), (SdkVersion, "10.0.100")),
            globalJsonSelectsTestingPlatform: true));
    }

    [Fact]
    public void NoEvidenceAtAll_IsNotEnough()
    {
        Assert.False(Supports(Props()));
    }
}
