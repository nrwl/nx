using MsbuildAnalyzer.Models;
using MsbuildAnalyzer.Utilities;
using Xunit;

namespace MsbuildAnalyzer.Tests;

public class RidVariantUtilitiesTests
{
    private static Dictionary<string, string> Properties(string configuration = "Debug") => new()
    {
        ["Configuration"] = configuration,
        ["OutputPath"] = $"bin/{configuration}/net10.0/",
        ["IntermediateOutputPath"] = $"obj/{configuration}/net10.0/",
        ["PublishDir"] = $"bin/{configuration}/net10.0/publish/",
    };

    [Theory]
    [InlineData("ios-arm64", "iossimulator-arm64;iossimulator-x64", "iossimulator-arm64,iossimulator-x64")]
    [InlineData("osx-arm64", " linux-x64 ; win-x64;linux-x64;; ", "linux-x64,win-x64")]
    [InlineData("osx-arm64", "", "osx-arm64")]
    [InlineData("osx-arm64", " ; ; ", "osx-arm64")]
    [InlineData("", "", "")]
    public void ResolveRuntimeIdentifiers_PluralIsAuthoritative(string singular, string plural, string expected)
    {
        EvaluatedProperties properties = new Dictionary<string, string>
        {
            ["RuntimeIdentifier"] = singular,
            ["RuntimeIdentifiers"] = plural,
        };

        Assert.Equal(expected, string.Join(',', RidVariantUtilities.ResolveRuntimeIdentifiers(properties)));
    }
}
