using MsbuildAnalyzer.Utilities;
using Xunit;

namespace MsbuildAnalyzer.Tests;

public class ProjectUtilitiesPrimaryTargetFrameworkTests
{
    [Theory]
    [InlineData("net8.0", "net10.0")]
    [InlineData("net10.0", "net8.0")]
    public void FirstDeclaredFrameworkWins_WhateverOrderTheInnerBuildsArriveIn(string firstEvaluated, string secondEvaluated)
    {
        Assert.Equal("net8.0", ProjectUtilities.SelectPrimaryTargetFramework(
            "net8.0;net10.0", [firstEvaluated, secondEvaluated]));
        Assert.Equal("net10.0", ProjectUtilities.SelectPrimaryTargetFramework(
            " net10.0 ; net8.0 ", [firstEvaluated, secondEvaluated]));
    }

    [Fact]
    public void DeclaredFrameworkWithoutAnInnerBuild_FallsThroughToTheNextDeclared()
    {
        Assert.Equal("net10.0", ProjectUtilities.SelectPrimaryTargetFramework(
            "net6.0;net10.0;net8.0", ["net8.0", "net10.0"]));
    }

    [Fact]
    public void NothingDeclared_PicksTheOrdinallyLowestEvaluatedFramework()
    {
        Assert.Equal("net10.0", ProjectUtilities.SelectPrimaryTargetFramework(
            null, ["net8.0", "", "net10.0"]));
    }

    [Fact]
    public void NoInnerBuilds_ReturnsNull()
    {
        Assert.Null(ProjectUtilities.SelectPrimaryTargetFramework("", [""]));
    }
}
