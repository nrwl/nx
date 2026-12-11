using System.Collections.Concurrent;
using Microsoft.Build.Execution;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using MsbuildAnalyzer.Models;

namespace MsbuildAnalyzer.Utilities;

/// <summary>
/// Discovers the test classes and methods a project declares, so each can become
/// its own Nx target.
/// </summary>
/// <remarks>
/// Attributes are resolved by type against the project's restored references
/// when they can be (see <c>TestClassScanner.Semantic.cs</c>). Otherwise a
/// syntax-only pass matches them by name and follows base classes through the
/// project's own sources. Neither compiles method bodies or needs a build.
/// <c>#if</c> regions are evaluated against the project's own DefineConstants.
/// </remarks>
public static partial class TestClassScanner
{
    private static readonly CSharpParseOptions DefaultParseOptions =
        new(LanguageVersion.Preview, DocumentationMode.None);

    /// <summary>
    /// Parse options carrying the project's own preprocessor symbols.
    /// </summary>
    /// <remarks>
    /// Without them every <c>#if</c> is evaluated against an empty symbol set,
    /// which reads <c>#if DEBUG</c> as inactive and <c>#if !DEBUG</c> as
    /// active. The second is the damaging direction: a class the build excludes
    /// would still get a target, whose filter then matches nothing and fails
    /// the task on every run.
    /// </remarks>
    private static CSharpParseOptions ParseOptionsFor(string defineConstants) =>
        string.IsNullOrWhiteSpace(defineConstants)
            ? DefaultParseOptions
            : DefaultParseOptions.WithPreprocessorSymbols(
                defineConstants.Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries));

    /// <summary>
    /// Scans the C# sources MSBuild assigned to a project.
    /// </summary>
    /// <remarks>
    /// Reads the <c>Compile</c> item group rather than globbing the project
    /// directory, so <c>&lt;Compile Remove&gt;</c>, linked files, generated
    /// sources and <c>DefaultItemExcludes</c> are all honored without
    /// reimplementing MSBuild's item semantics.
    /// </remarks>
    public static TestDiscoveryResult Scan(
        ProjectInstance project,
        SplitBy splitBy,
        string projectDirectory,
        string workspaceRoot,
        Func<IEnumerable<string>>? referencedSources = null)
    {
        var span = $"discover tests in {Path.GetFileNameWithoutExtension(project.FullPath)}";
        using var discoverPerf = PerfLogger.Start(span);

        var paths = project
            .GetItems("Compile")
            .Select(item => item.GetMetadataValue("FullPath"))
            .Where(path => !string.IsNullOrEmpty(path) &&
                           path.EndsWith(".cs", StringComparison.OrdinalIgnoreCase))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .ToList();

        var sources = new ConcurrentBag<string>();
        using (PerfLogger.Start($"{span} > read sources"))
        {
            Parallel.ForEach(paths, path =>
            {
                try
                {
                    sources.Add(File.ReadAllText(path));
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    // A Compile item can point at a file that is not readable: a
                    // generated source not yet produced, or a stale link. Tests in a
                    // skipped file still run under the non-atomized target.
                    Console.Error.WriteLine(
                        $"@nx/dotnet: could not read '{path}' while discovering tests: {ex.Message}");
                }
            });
        }

        var parseOptions = ParseOptionsFor(project.GetPropertyValue("DefineConstants"));
        var pulledSources = new List<string>();
        var result = TryScanSemantically(project, [.. sources], splitBy, parseOptions, span, referencedSources, pulledSources) ??
                     ScanSources(sources, splitBy, parseOptions);

        // Base classes pulled in from referenced projects decide which tests
        // exist, so they are hashed with the project's own sources.
        return result with
        {
            ExternalSources = CollectExternalSources(paths.Concat(pulledSources), projectDirectory, workspaceRoot)
        };
    }

    /// <summary>
    /// Picks out the scanned sources that live outside the project directory, as
    /// workspace-relative paths.
    /// </summary>
    /// <remarks>
    /// Sources under the project are already covered by the plugin's per-project
    /// glob, so only the strays are worth reporting. Anything outside the
    /// workspace entirely is dropped: Nx cannot hash what it does not track, and
    /// a path that escapes the workspace would produce a glob that matches
    /// nothing.
    /// </remarks>
    internal static List<string> CollectExternalSources(
        IEnumerable<string> paths,
        string projectDirectory,
        string workspaceRoot)
    {
        var external = new List<string>();

        foreach (var path in paths)
        {
            if (IsUnder(path, projectDirectory))
            {
                continue;
            }

            if (!IsUnder(path, workspaceRoot))
            {
                continue;
            }

            external.Add(Path.GetRelativePath(workspaceRoot, path).Replace('\\', '/'));
        }

        // Sorted for the same reason the units are: this feeds a hash, and an
        // unstable order would change it without the sources changing.
        external.Sort(StringComparer.Ordinal);
        return external;
    }

    /// <summary>
    /// Whether <paramref name="path"/> resolves to somewhere inside
    /// <paramref name="directory"/>.
    /// </summary>
    /// <remarks>
    /// When the two do not share a root, GetRelativePath returns
    /// <paramref name="path"/> unchanged rather than throwing, which on Windows
    /// is how a linked Compile item on another drive arrives. The rooted check
    /// is what turns that into "not under".
    ///
    /// Escaping is decided on the first path segment rather than a <c>".."</c>
    /// prefix, because a directory may legally be named <c>..config</c>, and
    /// treating that as an escape would drop its sources from the set that gets
    /// hashed for cache invalidation.
    /// </remarks>
    private static bool IsUnder(string path, string directory)
    {
        var relative = Path.GetRelativePath(directory, path);
        if (Path.IsPathRooted(relative))
        {
            return false;
        }

        var firstSegment = relative.Split(
            Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)[0];
        return firstSegment != "..";
    }

    /// <summary>
    /// Extracts test units from already-loaded source text.
    /// </summary>
    /// <remarks>
    /// Split out from <see cref="Scan"/> so the discovery rules can be tested
    /// against inline sources without an MSBuild evaluation.
    /// </remarks>
    public static TestDiscoveryResult ScanSources(
        IEnumerable<string> sources,
        SplitBy splitBy,
        CSharpParseOptions? parseOptions = null)
    {
        var options = parseOptions ?? DefaultParseOptions;
        var materialized = sources as IReadOnlyList<string> ?? sources.ToList();

        // [assembly: DoNotParallelize] applies to the whole assembly but may be
        // declared in any file — commonly a shared AssemblyInfo.cs, which
        // contains no test classes of its own — so it has to be resolved across
        // every source before any class is examined.
        //
        // The substring check short-circuits before parsing, which in the
        // overwhelmingly common case where nothing mentions the attribute costs
        // one scan of the text instead of a second parse of every file.
        var assemblyDoNotParallelize = materialized.Any(source =>
            source.Contains("DoNotParallelize", StringComparison.Ordinal) &&
            DeclaresAssemblyDoNotParallelize(source, options));

        var assemblyDiscoverInternals = materialized.Any(source =>
            source.Contains("DiscoverInternals", StringComparison.Ordinal) &&
            DeclaresAssemblyDiscoverInternals(source, options));

        var declarations = new ConcurrentBag<ClassDeclarationSyntax>();
        Parallel.ForEach(materialized, source =>
        {
            var root = CSharpSyntaxTree.ParseText(source, options).GetCompilationUnitRoot();
            foreach (var declaration in root.DescendantNodes().OfType<ClassDeclarationSyntax>())
            {
                declarations.Add(declaration);
            }
        });

        // C# merges a partial class's attributes, modifiers and members across
        // all of its declarations, so each class is judged as a whole: one half
        // may carry [TestClass] or `public` while another declares the tests.
        var classes = declarations
            .GroupBy(ClassKey, StringComparer.Ordinal)
            .Select(group => (IReadOnlyList<ClassDeclarationSyntax>)[.. group])
            .ToList();
        var bases = new BaseClassResolver(classes);

        var exclusions = new Exclusions();
        var classUnits = classes
            .SelectMany(parts => ScanClass(
                parts, splitBy, assemblyDoNotParallelize, assemblyDiscoverInternals, bases, exclusions))
            .ToList();

        // Overloads share a FullyQualifiedName filter, so they collapse into one
        // method unit. Ordering must be deterministic: target names derive from
        // these, and an unstable order would change the project graph hash on
        // every run.
        return Result(classUnits, exclusions);
    }

    private static TestDiscoveryResult Result(IEnumerable<TestUnit> classUnits, Exclusions exclusions)
    {
        var units = classUnits
            .GroupBy(unit => unit.Id, StringComparer.Ordinal)
            .Select(group => group.First() with
            {
                DoNotParallelize = group.Any(unit => unit.DoNotParallelize)
            })
            .OrderBy(unit => unit.Id, StringComparer.Ordinal)
            .ToList();

        return new TestDiscoveryResult
        {
            Units = units,
            SkippedNested = exclusions.Nested,
            SkippedGeneric = exclusions.Generic,
            SkippedUnrunnable = exclusions.Unrunnable,
            SkippedInherited = exclusions.Inherited
        };
    }

    /// <summary>Tally of test classes and methods left out.</summary>
    private sealed class Exclusions
    {
        public int Nested;
        public int Generic;
        public int Unrunnable;

        /// <summary>Method mode only.</summary>
        public int Inherited;

        public void Add(Exclusions other)
        {
            Nested += other.Nested;
            Generic += other.Generic;
            Unrunnable += other.Unrunnable;
            Inherited += other.Inherited;
        }
    }

    /// <summary>Whether a class can inherit test methods from its base class.</summary>
    private enum InheritedTests
    {
        None,
        Some,

        /// <summary>The base class is declared outside the scanned sources.</summary>
        Unknown
    }

    /// <summary>
    /// Follows base classes through the project's own sources by name.
    /// </summary>
    /// <remarks>
    /// Syntax gives no types, so a base is matched by simple name and arity
    /// against every class the sources declare. A base list may start with an
    /// interface rather than a class; an unmatched name following the
    /// <c>IName</c> convention is read as one.
    /// </remarks>
    private sealed class BaseClassResolver(IReadOnlyList<IReadOnlyList<ClassDeclarationSyntax>> classes)
    {
        private readonly ILookup<string, IReadOnlyList<ClassDeclarationSyntax>> _byName =
            classes.ToLookup(
                parts => $"{parts[0].Identifier.ValueText}`{parts[0].Arity}",
                StringComparer.Ordinal);

        public InheritedTests Inherited(IReadOnlyList<ClassDeclarationSyntax> parts) =>
            Inherited(parts, new HashSet<IReadOnlyList<ClassDeclarationSyntax>>(ReferenceEqualityComparer.Instance));

        private InheritedTests Inherited(
            IReadOnlyList<ClassDeclarationSyntax> parts,
            HashSet<IReadOnlyList<ClassDeclarationSyntax>> visited)
        {
            if (!visited.Add(parts))
            {
                return InheritedTests.None;
            }

            // Only the first entry can be a class, and any part may hold the list.
            var baseType = parts
                .Select(part => part.BaseList?.Types.FirstOrDefault()?.Type)
                .FirstOrDefault(type => type is not null);
            if (baseType is null || SimpleName(baseType) is not { } name)
            {
                return InheritedTests.None;
            }

            var arity = name is GenericNameSyntax generic ? generic.TypeArgumentList.Arguments.Count : 0;
            var candidates = _byName[$"{name.Identifier.ValueText}`{arity}"].ToList();
            if (candidates.Count == 0)
            {
                return LooksLikeInterface(name.Identifier.ValueText) ? InheritedTests.None : InheritedTests.Unknown;
            }

            var result = InheritedTests.None;
            foreach (var candidate in candidates)
            {
                var inherited = TestMethods(candidate).Any()
                    ? InheritedTests.Some
                    : Inherited(candidate, visited);
                if (inherited == InheritedTests.Some)
                {
                    return InheritedTests.Some;
                }

                if (inherited == InheritedTests.Unknown)
                {
                    result = InheritedTests.Unknown;
                }
            }

            return result;
        }

        private static SimpleNameSyntax? SimpleName(TypeSyntax type) => type switch
        {
            QualifiedNameSyntax qualified => qualified.Right,
            AliasQualifiedNameSyntax aliased => aliased.Name,
            SimpleNameSyntax simple => simple,
            _ => null
        };

        private static bool LooksLikeInterface(string name) =>
            name.Length > 1 && name[0] == 'I' && char.IsUpper(name[1]);
    }

    private static IEnumerable<MethodDeclarationSyntax> TestMethods(IReadOnlyList<ClassDeclarationSyntax> parts) =>
        parts
            .SelectMany(part => part.Members.OfType<MethodDeclarationSyntax>())
            .Where(method => HasAttribute(method.AttributeLists, "TestMethod", "DataTestMethod"));

    /// <summary>
    /// Identifies a class across its partial declarations: namespace,
    /// containing types, name and arity.
    /// </summary>
    private static string ClassKey(ClassDeclarationSyntax declaration)
    {
        var containingTypes = declaration.Ancestors()
            .OfType<TypeDeclarationSyntax>()
            .Reverse()
            .Select(type => $"{type.Identifier.ValueText}`{type.Arity}");

        return string.Join('+', [
            GetNamespace(declaration),
            .. containingTypes,
            $"{declaration.Identifier.ValueText}`{declaration.Arity}"
        ]);
    }

    private static bool DeclaresAssemblyDoNotParallelize(string source, CSharpParseOptions options) =>
        CSharpSyntaxTree.ParseText(source, options)
            .GetCompilationUnitRoot()
            .AttributeLists
            .Where(list => list.Target?.Identifier.ValueText == "assembly")
            .Any(list => HasAttribute(list, "DoNotParallelize"));

    private static bool DeclaresAssemblyDiscoverInternals(string source, CSharpParseOptions options) =>
        CSharpSyntaxTree.ParseText(source, options)
            .GetCompilationUnitRoot()
            .AttributeLists
            .Where(list => list.Target?.Identifier.ValueText == "assembly")
            .Any(list => HasAttribute(list, "DiscoverInternals"));

    /// <summary>
    /// Produces the units for one class, given every partial declaration of it.
    /// </summary>
    private static IEnumerable<TestUnit> ScanClass(
        IReadOnlyList<ClassDeclarationSyntax> parts,
        SplitBy splitBy,
        bool assemblyDoNotParallelize,
        bool assemblyDiscoverInternals,
        BaseClassResolver bases,
        Exclusions exclusions)
    {
        // Checked first so the exclusion tallies below only count classes that
        // are actually test classes.
        if (!parts.Any(part => HasAttribute(part.AttributeLists, "TestClass")))
        {
            yield break;
        }

        // An abstract class has no tests of its own; its concrete subclasses
        // carry their own [TestClass] in practice. Not counted as an exclusion —
        // it is the normal shape of a shared test base, not something withheld.
        if (parts.Any(part => part.Modifiers.Any(SyntaxKind.AbstractKeyword)))
        {
            yield break;
        }

        // Every part shares the key's namespace, containing types, name and
        // arity, so any one of them answers for those.
        var declaration = parts[0];

        // Nested classes are excluded: the platform encodes them into the class
        // segment in a form we have not confirmed, so filtering on the outer name
        // alone risks matching nothing.
        if (declaration.Parent is not (BaseNamespaceDeclarationSyntax or CompilationUnitSyntax))
        {
            exclusions.Nested++;
            yield break;
        }

        // Generic classes are name-mangled in both filter syntaxes.
        if (declaration.TypeParameterList is not null)
        {
            exclusions.Generic++;
            yield break;
        }

        // MSTest never runs an ignored class's tests; a target for it would
        // only fail on --minimum-expected-tests.
        if (parts.Any(part => HasAttribute(part.AttributeLists, "Ignore")))
        {
            exclusions.Unrunnable++;
            yield break;
        }

        // MSTest does not discover a non-public class's tests unless the
        // assembly opts in.
        if (!parts.Any(part => part.Modifiers.Any(SyntaxKind.PublicKeyword)) && !assemblyDiscoverInternals)
        {
            exclusions.Unrunnable++;
            yield break;
        }

        var classDoNotParallelize = assemblyDoNotParallelize ||
            parts.Any(part => HasAttribute(part.AttributeLists, "DoNotParallelize"));
        var ns = GetNamespace(declaration);
        var className = declaration.Identifier.ValueText;
        var testMethods = TestMethods(parts).ToList();
        var inherited = bases.Inherited(parts);

        if (splitBy == SplitBy.Class)
        {
            // A base declared outside the project may carry tests. Assuming it
            // does is safe here: if it does not, the task's filter matches
            // nothing and fails loudly on --minimum-expected-tests.
            if (testMethods.Count == 0 && inherited == InheritedTests.None)
            {
                exclusions.Unrunnable++;
                yield break;
            }

            yield return new TestUnit
            {
                Namespace = ns,
                ClassName = className,
                DoNotParallelize = classDoNotParallelize
            };
            yield break;
        }

        if (testMethods.Count == 0 && inherited == InheritedTests.None)
        {
            exclusions.Unrunnable++;
            yield break;
        }

        // Method units cannot name inherited tests, which would then run under
        // no split target. Assuming an unknown base carries none is not safe.
        if (inherited != InheritedTests.None)
        {
            exclusions.Inherited++;
            yield break;
        }

        foreach (var method in testMethods)
        {
            // Generic test methods would need their type arguments encoded
            // (and commas %2C-escaped) in the FullyQualifiedName filter.
            // Excluded rather than guessed at.
            if (method.TypeParameterList is not null)
            {
                exclusions.Generic++;
                continue;
            }

            // MSTest never runs an ignored method; a target for it would only
            // fail on --minimum-expected-tests.
            if (HasAttribute(method.AttributeLists, "Ignore"))
            {
                exclusions.Unrunnable++;
                continue;
            }

            yield return new TestUnit
            {
                Namespace = ns,
                ClassName = className,
                MethodName = method.Identifier.ValueText,
                DoNotParallelize =
                    classDoNotParallelize || HasAttribute(method.AttributeLists, "DoNotParallelize")
            };
        }
    }

    /// <summary>
    /// Builds the dotted namespace for a declaration, joining nested namespace
    /// blocks outermost-first. Handles both block and file-scoped forms.
    /// </summary>
    /// <remarks>
    /// Built from identifier tokens rather than <c>NameSyntax.ToString()</c>,
    /// which would include any trivia — whitespace, line breaks, comments —
    /// sitting between the dotted segments of an unusually formatted namespace.
    /// </remarks>
    private static string GetNamespace(SyntaxNode node) =>
        string.Join('.', node.Ancestors()
            .OfType<BaseNamespaceDeclarationSyntax>()
            .Reverse()
            .SelectMany(ns => ns.Name.DescendantTokens())
            .Where(token => token.IsKind(SyntaxKind.IdentifierToken))
            .Select(token => token.ValueText));

    private static bool HasAttribute(SyntaxList<AttributeListSyntax> lists, params string[] names) =>
        lists.Any(list => HasAttribute(list, names));

    /// <summary>
    /// Matches an attribute by simple name, ignoring any qualification and the
    /// optional <c>Attribute</c> suffix — so <c>[TestClass]</c>,
    /// <c>[TestClassAttribute]</c>, <c>[MSTest.TestClass]</c> and
    /// <c>[global::Microsoft.VisualStudio.TestTools.UnitTesting.TestClass]</c>
    /// are all recognized.
    /// </summary>
    private static bool HasAttribute(AttributeListSyntax list, params string[] names) =>
        list.Attributes.Any(attribute => AttributeNameMatches(
            attribute.Name switch
            {
                QualifiedNameSyntax qualified => qualified.Right.Identifier.ValueText,
                AliasQualifiedNameSyntax aliased => aliased.Name.Identifier.ValueText,
                SimpleNameSyntax simple => simple.Identifier.ValueText,
                _ => attribute.Name.ToString()
            },
            names));

    private static bool AttributeNameMatches(string name, params string[] names)
    {
        if (name.EndsWith("Attribute", StringComparison.Ordinal) && name.Length > "Attribute".Length)
        {
            name = name[..^"Attribute".Length];
        }

        return names.Contains(name, StringComparer.Ordinal);
    }
}
