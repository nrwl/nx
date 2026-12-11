using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.Build.Locator;
using MsbuildAnalyzer;
using MsbuildAnalyzer.Models;
using MsbuildAnalyzer.Utilities;

// Parse input - either from stdin or command line arguments
// Format (stdin): the plugin options JSON on the first line, empty for defaults, then
//   newline-separated file paths. Files are partitioned here by name:
//   .csproj/.fsproj/.vbproj go to projectFiles; the ancestor-scoped files (Directory.*,
//   global.json, nuget.config, .editorconfig) go to directoryFiles. MSBuild finds those on
//   its own; we need them in this process to declare the right per-project inputs back
//   to Nx. Anything else the plugin's glob matched only feeds its cache key and is dropped.
//   Options travel on stdin rather than in argv because argv reaches cmd.exe on Windows,
//   which cannot carry the JSON's double quotes.
// Args: MsbuildAnalyzer <workspace-root>
// Exclusion refresh: MsbuildAnalyzer <workspace-root> --exclusions, with a JSON array of
//   ExclusionRequest on stdin. Prints each project's variant exclusions.

string workspaceRoot;
List<string> projectFiles;
List<string> directoryFiles = new();
PluginOptions? pluginOptions = null;
List<ExclusionRequest>? exclusionRequests = null;
var caseInsensitiveJson = new JsonSerializerOptions { PropertyNameCaseInsensitive = true };


var directoryFileNameSet = new HashSet<string>(
    ProjectUtilities.DirectoryBuildFileNames.Concat(ProjectUtilities.CascadingFileNames),
    StringComparer.OrdinalIgnoreCase
);

// Check if stdin has data for project files
if (Console.IsInputRedirected)
{
    // Read from stdin
    if (args.Length < 1)
    {
        Console.Error.WriteLine("Usage (stdin mode): MsbuildAnalyzer <workspace-root>");
        Console.Error.WriteLine("  workspace-root: Absolute path to the workspace root");
        Console.Error.WriteLine("  stdin: plugin options JSON on the first line (empty for defaults),");
        Console.Error.WriteLine("         then the project files, newline-separated");
        return 1;
    }

    workspaceRoot = args[0];
    projectFiles = new List<string>();

    if (args.Length > 1 && args[1] == "--exclusions")
    {
        try
        {
            exclusionRequests = JsonSerializer.Deserialize<List<ExclusionRequest>>(Console.In.ReadToEnd(), caseInsensitiveJson) ?? new();
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"Failed to parse exclusion requests: {ex.Message}");
            return 1;
        }
    }

    // First stdin line is the options JSON. An empty line means "use defaults", so the
    // caller always writes the line and never has to signal its absence some other way.
    var optionsLine = exclusionRequests is null ? Console.ReadLine() : null;
    if (!string.IsNullOrWhiteSpace(optionsLine))
    {
        try
        {
            pluginOptions = JsonSerializer.Deserialize<PluginOptions>(optionsLine, AnalyzerJson.PluginOptions);
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine($"Failed to parse plugin options: {ex.Message}");
            return 1;
        }
    }

    string? line;
    while ((line = Console.ReadLine()) != null)
    {
        line = line.Trim();
        if (string.IsNullOrEmpty(line))
        {
            continue;
        }

        var fileName = Path.GetFileName(line);
        if (ProjectUtilities.IsProjectFile(line))
        {
            projectFiles.Add(line);
        }
        else if (directoryFileNameSet.Contains(fileName))
        {
            directoryFiles.Add(line);
        }
        // Anything else (an arbitrary .props/.targets, say) is dropped: MSBuild will find it
        // through the project's own imports, and it is reported back as an evaluation input.
    }
}
else
{
    // Read from command line arguments
    if (args.Length < 2)
    {
        Console.Error.WriteLine("Usage (args mode): MsbuildAnalyzer <workspace-root> <project-file-1> [project-file-2] ...");
        Console.Error.WriteLine("  workspace-root: Absolute path to the workspace root");
        Console.Error.WriteLine("  project-files: Relative paths to .csproj/.fsproj/.vbproj files from workspace root");
        Console.Error.WriteLine();
        Console.Error.WriteLine("Alternative (stdin mode): MsbuildAnalyzer <workspace-root> < input.txt");
        Console.Error.WriteLine("  First stdin line is the plugin options JSON (empty for defaults),");
        Console.Error.WriteLine("  followed by the project files, newline-separated");
        return 1;
    }

    workspaceRoot = args[0];
    projectFiles = args.Skip(1).ToList();
}

if (exclusionRequests is null && projectFiles.Count == 0)
{
    Console.Error.WriteLine("No project files provided.");
    return 1;
}

// Use default plugin options if not provided
pluginOptions ??= new PluginOptions();

var roslynAvailable = false;

// Register MSBuild BEFORE any MSBuild types are referenced
try
{
    using var msbuildRegisterPerf = PerfLogger.Start("MSBuild registration");

    var queryOptions = new VisualStudioInstanceQueryOptions
    {
        AllowAllDotnetLocations = true,
        AllowAllRuntimeVersions = true,
        DiscoveryTypes = DiscoveryType.DotNetSdk
    };

    var instances = MSBuildLocator
        .QueryVisualStudioInstances(queryOptions)
        .Distinct(new VSInstanceComparer())
        .ToList();

    // Select an SDK that is compatible with the current runtime
    var currentMajor = Environment.Version.Major;
    var selectedInstance = instances
        .Where(i => i.Version.Major == currentMajor)
        .OrderByDescending(i => i.Version)
        .FirstOrDefault();

    if (selectedInstance == null)
    {
        var sb = new System.Text.StringBuilder();
        sb.AppendLine("No compatible .NET SDK found.");
        sb.AppendLine($"  Current runtime: .NET {Environment.Version.Major}");
        sb.AppendLine("  Available SDKs:");
        foreach (var inst in instances)
        {
            sb.AppendLine($"    - .NET {inst.Version} at {inst.MSBuildPath}");
        }

        if (instances.Any(i => i.MSBuildPath.Contains("preview", StringComparison.OrdinalIgnoreCase) || i.MSBuildPath.Contains("-rc.", StringComparison.OrdinalIgnoreCase)))
        {
            sb.AppendLine();
            sb.AppendLine("By default, dotnet will not run via a preview SDK.");
            sb.AppendLine("If you are using a preview SDK, set DOTNET_ROLL_FORWARD_TO_PRERELEASE=1 in the environment.");
        }

        Console.Error.WriteLine(sb.ToString());
        Console.Error.WriteLine("To install the correct SDK:");
        Console.Error.WriteLine($"  - Visit: https://dotnet.microsoft.com/download/dotnet/{currentMajor}.0");
        return 2;
    }

    MSBuildLocator.RegisterInstance(selectedInstance);

    // Roslyn is resolved from the same SDK, so it has to be wired up while the
    // instance is in hand and before any syntax type is touched.
    roslynAvailable = RoslynResolver.TryRegister(selectedInstance.MSBuildPath);

    if (roslynAvailable && pluginOptions.TestCiTargetName is not null)
    {
        TestClassScanner.WarmUp(selectedInstance.MSBuildPath);
    }
}
catch (Exception ex)
{
    Console.Error.WriteLine($"Failed to register MSBuild: {ex.Message}");
    return 2;
}

if (exclusionRequests is not null)
{
    Console.WriteLine(JsonSerializer.Serialize(Analyzer.RefreshExclusions(exclusionRequests, workspaceRoot), AnalyzerJson.Output));
    return 0;
}

// Run the analyzer
AnalysisResult result;
using (var analyzePerf = PerfLogger.Start("analyze workspace"))
{
    result = Analyzer.AnalyzeWorkspace(projectFiles, directoryFiles, workspaceRoot, pluginOptions, roslynAvailable);
}

// Serialize and output results
using (PerfLogger.Start("serialize results"))
{
    Console.WriteLine(JsonSerializer.Serialize(result, AnalyzerJson.Output));
}
return 0;
