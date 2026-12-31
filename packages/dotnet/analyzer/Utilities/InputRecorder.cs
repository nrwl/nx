using System.Collections.Concurrent;
using Microsoft.Build.Evaluation;
using Microsoft.Build.Evaluation.Context;
using Microsoft.Build.Execution;
using Microsoft.Build.FileSystem;
using MsbuildAnalyzer.Models;

namespace MsbuildAnalyzer.Utilities;

/// <summary>
/// Collects what the analysis depended on: every path MSBuild checked or imported, every
/// directory it listed, and what the choice of runtime, SDK and workloads rests on. Files
/// that property functions read, as <c>$([System.IO.File]::ReadAllText(...))</c> does, bypass
/// MSBuild's file system and are missing.
/// </summary>
internal sealed class InputRecorder
{
    private readonly ConcurrentDictionary<string, byte> _paths = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, byte> _directories = new(StringComparer.Ordinal);
    private readonly RecordingFileSystem _fileSystem;

    public InputRecorder() => _fileSystem = new RecordingFileSystem(this);

    /// <summary>
    /// A context that shares evaluation caches, recorded by <paramref name="recorder"/> when there is one.
    /// </summary>
    public static EvaluationContext CreateContext(InputRecorder? recorder) => recorder is null
        ? EvaluationContext.Create(EvaluationContext.SharingPolicy.Shared)
        : EvaluationContext.Create(EvaluationContext.SharingPolicy.Shared, recorder._fileSystem);

    public void AddPath(string path) => _paths.TryAdd(path, 0);

    public void AddDirectory(string path) => _directories.TryAdd(path, 0);

    public void AddImports(ProjectInstance instance)
    {
        AddPath(instance.FullPath);
        foreach (var path in instance.ImportPaths)
        {
            AddPath(path);
        }
    }

    public void AddToolchain(IEnumerable<string> searchedFrom)
    {
        var runtime = Path.GetDirectoryName(typeof(object).Assembly.Location)!;
        AddDirectory(Path.GetDirectoryName(runtime)!);

        var sdk = Path.GetDirectoryName(typeof(ProjectCollection).Assembly.Location)!;
        var sdks = Path.GetDirectoryName(sdk)!;
        AddDirectory(sdks);

        var dotnetRoot = Path.GetDirectoryName(sdks)!;
        AddDirectory(Path.Combine(dotnetRoot, "packs"));
        // <feature band>/<manifest id>/<version>
        AddTree(Path.Combine(dotnetRoot, "sdk-manifests"), depth: 3);
        // <architecture>/<feature band>/InstallState/default.json
        AddTree(Path.Combine(dotnetRoot, "metadata", "workloads"), depth: 4);

        var visited = new HashSet<string>(StringComparer.Ordinal);
        foreach (var start in searchedFrom)
        {
            for (var dir = Path.GetFullPath(start); dir is not null && visited.Add(dir); dir = Path.GetDirectoryName(dir))
            {
                AddPath(Path.Combine(dir, "global.json"));
            }
        }
    }

    private void AddTree(string directory, int depth)
    {
        AddDirectory(directory);
        if (depth == 1 || !Directory.Exists(directory))
        {
            return;
        }
        foreach (var child in Directory.EnumerateDirectories(directory))
        {
            AddTree(child, depth - 1);
        }
    }

    public ReportedInputs ToReport() => new()
    {
        Paths = Normalize(_paths.Keys),
        Directories = Normalize(_directories.Keys),
    };

    private static List<string> Normalize(IEnumerable<string> paths) => paths
        .Where(path => path.Length > 0)
        .Select(path => Path.TrimEndingDirectorySeparator(Path.GetFullPath(path)))
        .Distinct(StringComparer.Ordinal)
        .Order(StringComparer.Ordinal)
        .ToList();

    /// <summary>
    /// Remembers each answer, as the file system MSBuild shares between evaluations by default does.
    /// </summary>
    private sealed class RecordingFileSystem(InputRecorder recorder) : MSBuildFileSystemBase
    {
        private readonly ConcurrentDictionary<string, bool> _files = new(StringComparer.Ordinal);
        private readonly ConcurrentDictionary<string, bool> _directories = new(StringComparer.Ordinal);
        private readonly ConcurrentDictionary<string, bool> _either = new(StringComparer.Ordinal);

        private T Checked<T>(string path, Func<string, T> check)
        {
            recorder.AddPath(path);
            return check(path);
        }

        private IEnumerable<string> Listed(string path, SearchOption option, Func<IEnumerable<string>> list)
        {
            recorder.AddDirectory(path);
            if (option == SearchOption.AllDirectories && Directory.Exists(path))
            {
                foreach (var child in Directory.EnumerateDirectories(path, "*", option))
                {
                    recorder.AddDirectory(child);
                }
            }
            return list();
        }

        public override bool FileExists(string path) =>
            _files.GetOrAdd(path, p => Checked(p, base.FileExists));

        public override bool DirectoryExists(string path) =>
            _directories.GetOrAdd(path, p => Checked(p, base.DirectoryExists));

        public override bool FileOrDirectoryExists(string path) =>
            _either.GetOrAdd(path, p => Checked(p, base.FileOrDirectoryExists));

        public override FileAttributes GetAttributes(string path) => Checked(path, base.GetAttributes);

        public override DateTime GetLastWriteTimeUtc(string path) => Checked(path, base.GetLastWriteTimeUtc);

        public override TextReader ReadFile(string path) => Checked(path, base.ReadFile);

        public override string ReadFileAllText(string path) => Checked(path, base.ReadFileAllText);

        public override byte[] ReadFileAllBytes(string path) => Checked(path, base.ReadFileAllBytes);

        public override Stream GetFileStream(string path, FileMode mode, FileAccess access, FileShare share) =>
            Checked(path, p => base.GetFileStream(p, mode, access, share));

        public override IEnumerable<string> EnumerateFiles(string path, string searchPattern, SearchOption searchOption) =>
            Listed(path, searchOption, () => base.EnumerateFiles(path, searchPattern, searchOption));

        public override IEnumerable<string> EnumerateDirectories(string path, string searchPattern, SearchOption searchOption) =>
            Listed(path, searchOption, () => base.EnumerateDirectories(path, searchPattern, searchOption));

        public override IEnumerable<string> EnumerateFileSystemEntries(string path, string searchPattern, SearchOption searchOption) =>
            Listed(path, searchOption, () => base.EnumerateFileSystemEntries(path, searchPattern, searchOption));
    }
}
