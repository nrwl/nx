using MsbuildAnalyzer.Models;

namespace MsbuildAnalyzer.Utilities;

/// <summary>
/// Build target creation methods for TargetBuilder.
/// </summary>
public static partial class TargetBuilder
{
    /// <summary>
    /// Shared helper method to create build targets (both debug and release variants).
    /// </summary>
    private static Target CreateBuildTarget(
        string targetName,
        string fileName,
        EvaluatedProperties properties,
        string projectDirectory,
        string workspaceRoot,
        string productionInput,
        string defaultConfiguration,
        string description,
        List<string> externalDependencies,
        List<string> directoryBuildInputs)
    {
        var outputPath = GetOutputPath(properties, projectDirectory, workspaceRoot);
        var intermediatePath = GetIntermediateOutputPath(properties, projectDirectory, workspaceRoot);
        // The package defaults OpenApiDocumentsDirectory to $(BaseIntermediateOutputPath),
        // so merely referencing it lands on obj, which is already an output.
        var openApiDocumentsOutputs = GetOpenApiDocumentsOutputs(properties, fileName, projectDirectory, workspaceRoot, outputPath, intermediatePath);
        string[] defaultFlags = ["--no-restore", "--no-dependencies"];

        var defaultArgs = defaultConfiguration == "Release"
            ? [.. defaultFlags, "--configuration", "Release"]
            : defaultFlags;

        return new Target
        {
            Command = "dotnet build",
            Options = new TargetOptions
            {
                Cwd = "{projectRoot}",
                Args = defaultArgs
            },
            Configurations = new Dictionary<string, TargetConfiguration>
            {
                ["debug"] = new TargetConfiguration
                {
                    Args = [.. defaultFlags, "--configuration", "Debug"]
                },
                ["release"] = new TargetConfiguration
                {
                    Args = [.. defaultFlags, "--configuration", "Release"]
                }
            },
            DependsOn = [$"^{targetName}"],
            Cache = true,
            Inputs =
            [
                productionInput,
                $"^{productionInput}",
                new { workingDirectory = "absolute" },
                new { dependentTasksOutputFiles = "**/*" },
                new { env = "NUGET_PACKAGES" },
                new { externalDependencies },
                .. directoryBuildInputs
            ],
            Outputs = new[] { outputPath }
                .Where(p => p is not null)
                .Concat(GetIntermediateOutputs(intermediatePath))
                .Concat(openApiDocumentsOutputs)
                .ToArray()!,
            Metadata = new TargetMetadata
            {
                Description = description,
                Technologies = ProjectUtilities.GetTechnologies(fileName)
            }
        };
    }

    private static void AddBuildTarget(
        Dictionary<string, Target> targets,
        string fileName,
        EvaluatedProperties properties,
        string projectDirectory,
        string workspaceRoot,
        PluginOptions options,
        string productionInput,
        List<string> externalDependencies,
        List<string> directoryBuildInputs)
    {
        var targetName = options.BuildTargetName;
        targets[targetName] = CreateBuildTarget(
            targetName,
            fileName,
            properties,
            projectDirectory,
            workspaceRoot,
            productionInput,
            "Debug",
            "Build the .NET project",
            externalDependencies,
            directoryBuildInputs);
    }

    private static void AddBuildReleaseTarget(
        Dictionary<string, Target> targets,
        string fileName,
        EvaluatedProperties properties,
        string projectDirectory,
        string workspaceRoot,
        PluginOptions options,
        string productionInput,
        List<string> externalDependencies,
        List<string> directoryBuildInputs)
    {
        var releaseTargetName = $"{options.BuildTargetName}:release";
        targets[releaseTargetName] = CreateBuildTarget(
            releaseTargetName,
            fileName,
            properties,
            projectDirectory,
            workspaceRoot,
            productionInput,
            "Release",
            "Build the .NET project in Release configuration",
            externalDependencies,
            directoryBuildInputs);
    }
}
