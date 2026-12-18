using MsbuildAnalyzer.Models;

namespace MsbuildAnalyzer.Utilities;

public static class RidVariantUtilities
{
    public static List<string> ResolveRuntimeIdentifiers(EvaluatedProperties properties)
    {
        var plural = Split(properties.Get("RuntimeIdentifiers"));
        return plural.Count > 0 ? plural : Split(properties.Get("RuntimeIdentifier"));
    }

    private static List<string> Split(string? value) =>
        (value ?? string.Empty)
            .Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
            .Distinct(StringComparer.Ordinal)
            .Order(StringComparer.Ordinal)
            .ToList();
}
