using MsbuildAnalyzer.Utilities;
using Xunit;

namespace MsbuildAnalyzer.Tests;

public class ProjectUtilitiesReferenceFrameworkTests
{
    [Theory]
    [InlineData("net8.0", "netstandard2.0;netstandard2.1;net6.0", "net6.0")]
    [InlineData("netstandard2.1", "netstandard2.0;netstandard2.1;net6.0", "netstandard2.1")]
    [InlineData("net472", "netstandard2.0;net6.0", "netstandard2.0")]
    [InlineData("net10.0", "net8.0;net10.0;net11.0", "net10.0")]
    [InlineData("net8.0-windows", "net8.0;net8.0-windows", "net8.0-windows")]
    public void PicksTheNearestCompatibleFramework(string consumer, string frameworks, string expected)
    {
        Assert.Equal(expected, ProjectUtilities.SelectReferenceFramework(consumer, frameworks.Split(';'), null));
    }

    [Fact]
    public void NoCompatibleFramework_ReturnsNull()
    {
        Assert.Null(ProjectUtilities.SelectReferenceFramework("netstandard2.0", ["net8.0"], null));
    }

    [Fact]
    public void SetTargetFramework_OverridesNegotiation()
    {
        Assert.Equal("netstandard2.0", ProjectUtilities.SelectReferenceFramework(
            "net8.0", ["netstandard2.0", "net8.0"], "Configuration=Release;TargetFramework=netstandard2.0"));
    }
}
