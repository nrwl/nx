using System.Collections.Concurrent;
using Microsoft.Build.Execution;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using MsbuildAnalyzer.Models;

namespace MsbuildAnalyzer.Utilities;

/// <summary>
/// Discovery by attribute type rather than by name.
/// </summary>
/// <remarks>
/// Catches attributes that derive from MSTest's, whether the project or a
/// package declares them, and sees test methods inherited from base classes
/// in packages. Only attributes and base types are bound: no method bodies,
/// diagnostics or emit.
/// </remarks>
public static partial class TestClassScanner
{
    private const string MsTestNamespace = "Microsoft.VisualStudio.TestTools.UnitTesting";

    /// <summary>
    /// Runs the parser and binder once on a background thread, against the
    /// SDK's own framework pack, so their first-use cost overlaps MSBuild
    /// evaluation instead of following it.
    /// </summary>
    /// <remarks>
    /// Roslyn keeps the assembly symbols it builds on each shared reference, so
    /// a project targeting the SDK's framework finds them already loaded.
    /// </remarks>
    internal static void WarmUp(string msbuildPath) => Task.Run(() =>
    {
        // Best effort: the real scan reports its own failures.
        try
        {
            var tree = CSharpSyntaxTree.ParseText(
                "using System; [Obsolete] class A { [Obsolete] public void M() { } } class B : A { }",
                DefaultParseOptions);
            var compilation = CSharpCompilation.Create(
                "NxWarmUp",
                [tree],
                TestReferenceResolver.SdkFrameworkPack(msbuildPath));

            // Visits every referenced assembly, which is what builds their symbols.
            _ = compilation.GetTypeByMetadataName($"{MsTestNamespace}.TestClassAttribute");

            foreach (var type in compilation.Assembly.GlobalNamespace.GetTypeMembers())
            {
                _ = type.GetAttributes();
                _ = type.BaseType;
                foreach (var member in type.GetMembers())
                {
                    _ = member.GetAttributes();
                }
            }
        }
        catch (Exception)
        {
        }
    });

    /// <returns>Null when the project's references cannot be rebuilt.</returns>
    private static TestDiscoveryResult? TryScanSemantically(
        ProjectInstance project,
        IReadOnlyList<string> sources,
        SplitBy splitBy,
        CSharpParseOptions parseOptions,
        string span,
        Func<IEnumerable<string>>? referencedSources,
        List<string> pulledSources)
    {
        try
        {
            List<MetadataReference>? references;
            using (PerfLogger.Start($"{span} > resolve references"))
            {
                references = TestReferenceResolver.Resolve(project);
            }

            return references is not null
                ? ScanSemantically(
                    sources, references, TestReferenceResolver.GlobalUsings(project), splitBy, parseOptions, span,
                    referencedSources, pulledSources)
                : null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.Text.Json.JsonException or BadImageFormatException)
        {
            Console.Error.WriteLine(
                $"@nx/dotnet: matching test attributes by name in '{project.FullPath}', because " +
                $"its references could not be read: {ex.Message}");
            return null;
        }
    }

    /// <returns>Null when the references do not contain a core library and MSTest.</returns>
    internal static TestDiscoveryResult? ScanSemantically(
        IReadOnlyList<string> sources,
        IReadOnlyList<MetadataReference> references,
        string globalUsings,
        SplitBy splitBy,
        CSharpParseOptions? parseOptions = null,
        string span = "discover tests",
        Func<IEnumerable<string>>? referencedSources = null,
        List<string>? pulledSources = null)
    {
        var options = parseOptions ?? DefaultParseOptions;
        var parsePerf = PerfLogger.Start($"{span} > parse");
        var trees = new SyntaxTree[sources.Count + 1];
        Parallel.For(0, sources.Count, i => trees[i] = CSharpSyntaxTree.ParseText(sources[i], options));
        trees[^1] = CSharpSyntaxTree.ParseText(globalUsings, options);

        parsePerf?.Dispose();

        var bindPerf = PerfLogger.Start($"{span} > find MSTest types");
        Compilation compilation = CSharpCompilation.Create(
            "NxTestDiscovery",
            trees,
            references,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, allowUnsafe: true));

        // Without a core library every base chain ends in an unresolved
        // System.Object, which would read as tests nobody can see.
        var attributes = compilation.GetSpecialType(SpecialType.System_Object).TypeKind == TypeKind.Error
            ? null
            : MsTestAttributes.From(compilation);
        bindPerf?.Dispose();
        if (attributes is null)
        {
            return null;
        }

        // Class mode already gives a class with an unresolved base its own task.
        if (splitBy == SplitBy.Method &&
            referencedSources is not null &&
            PullInBaseClasses(compilation, trees.ToHashSet(), referencedSources, options, pulledSources ?? [], span) is { } extended)
        {
            compilation = extended;
            attributes = MsTestAttributes.From(compilation)!;
        }

        using var scanPerf = PerfLogger.Start($"{span} > scan classes");

        var assemblyAttributes = attributes.OfAssembly();
        var assemblyDoNotParallelize = assemblyAttributes.Any(attributes.IsDoNotParallelize);
        var assemblyDiscoverInternals = assemblyAttributes.Any(attributes.IsDiscoverInternals);

        // Classes pulled in from referenced projects are bases, not this
        // project's tests.
        var ownTrees = trees.ToHashSet();
        var classes = new List<INamedTypeSymbol>();
        CollectClasses(compilation.Assembly.GlobalNamespace, classes);
        classes.RemoveAll(type => !type.DeclaringSyntaxReferences.All(reference => ownTrees.Contains(reference.SyntaxTree)));

        // Binding attributes dominates on a large project, and symbols are
        // safe to query from several threads.
        var perClass = new (List<TestUnit> Units, Exclusions Exclusions)[classes.Count];
        Parallel.For(0, classes.Count, i =>
        {
            var classExclusions = new Exclusions();
            perClass[i] = ([.. ScanType(
                classes[i], splitBy, attributes, assemblyDoNotParallelize, assemblyDiscoverInternals, classExclusions)],
                classExclusions);
        });

        var exclusions = new Exclusions();
        foreach (var (_, classExclusions) in perClass)
        {
            exclusions.Add(classExclusions);
        }

        var classUnits = perClass.SelectMany(result => result.Units);

        return Result(classUnits, exclusions);
    }

    /// <summary>
    /// Adds the files of referenced projects that declare base classes the
    /// compilation cannot resolve.
    /// </summary>
    /// <remarks>
    /// A shared test-utilities project is a common home for test base classes,
    /// and it has no built output while the project graph is computed. Only
    /// files declaring a missing class are parsed, a few rounds deep for base
    /// classes of base classes, so a project with no such base pays nothing.
    /// </remarks>
    /// <returns>Null when nothing was added.</returns>
    private static Compilation? PullInBaseClasses(
        Compilation compilation,
        HashSet<SyntaxTree> ownTrees,
        Func<IEnumerable<string>> referencedSources,
        CSharpParseOptions options,
        List<string> pulledSources,
        string span)
    {
        const int MaxDepth = 3;
        List<(string Path, string Text)>? candidates = null;
        Compilation? extended = null;

        for (var depth = 0; depth < MaxDepth; depth++)
        {
            var missing = UnresolvedBaseNames(extended ?? compilation, ownTrees);
            if (missing.Count == 0)
            {
                break;
            }

            using var pullPerf = PerfLogger.Start($"{span} > pull in base classes");
            candidates ??= ReadAll(referencedSources());

            var added = candidates
                .Where(file => !pulledSources.Contains(file.Path) && missing.Any(name => DeclaresClass(file.Text, name)))
                .ToList();
            if (added.Count == 0)
            {
                break;
            }

            pulledSources.AddRange(added.Select(file => file.Path));
            extended = (extended ?? compilation).AddSyntaxTrees(
                added.Select(file => CSharpSyntaxTree.ParseText(file.Text, options, file.Path)));
        }

        return extended;
    }

    /// <summary>
    /// Names of the unresolved base classes of the project's own test classes.
    /// Helper classes are skipped: their bases decide no test.
    /// </summary>
    private static HashSet<string> UnresolvedBaseNames(Compilation compilation, HashSet<SyntaxTree> ownTrees)
    {
        var classes = new List<INamedTypeSymbol>();
        CollectClasses(compilation.Assembly.GlobalNamespace, classes);

        // Base types bind far more cheaply than attributes, so the attribute
        // check only runs for the few classes whose chain is broken.
        MsTestAttributes? attributes = null;
        var names = new HashSet<string>(StringComparer.Ordinal);
        foreach (var type in classes)
        {
            if (!type.DeclaringSyntaxReferences.All(reference => ownTrees.Contains(reference.SyntaxTree)) ||
                UnresolvedBase(type) is not { } missing)
            {
                continue;
            }

            attributes ??= MsTestAttributes.From(compilation)!;
            if (attributes.Of(type).Any(attributes.IsTestClass))
            {
                names.Add(missing.Name);
            }
        }

        return names;
    }

    private static INamedTypeSymbol? UnresolvedBase(INamedTypeSymbol type)
    {
        for (var current = type.BaseType; current is not null; current = current.BaseType)
        {
            if (current.TypeKind == TypeKind.Error)
            {
                return current;
            }
        }

        return null;
    }

    private static List<(string Path, string Text)> ReadAll(IEnumerable<string> paths)
    {
        var files = new ConcurrentBag<(string, string)>();
        Parallel.ForEach(paths.Distinct(StringComparer.OrdinalIgnoreCase), path =>
        {
            try
            {
                files.Add((path, File.ReadAllText(path)));
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // An unreadable file only means a base class stays unresolved.
            }
        });

        return [.. files.OrderBy(file => file.Item1, StringComparer.Ordinal)];
    }

    private static bool DeclaresClass(string text, string name) =>
        text.Contains(name, StringComparison.Ordinal) &&
        System.Text.RegularExpressions.Regex.IsMatch(
            text, $@"\bclass\s+{System.Text.RegularExpressions.Regex.Escape(name)}\b");

    private static void CollectClasses(INamespaceOrTypeSymbol container, List<INamedTypeSymbol> into)
    {
        foreach (var type in container.GetTypeMembers())
        {
            if (type.TypeKind == TypeKind.Class)
            {
                into.Add(type);
            }

            CollectClasses(type, into);
        }

        if (container is INamespaceSymbol ns)
        {
            foreach (var child in ns.GetNamespaceMembers())
            {
                CollectClasses(child, into);
            }
        }
    }

    /// <summary>
    /// The same rules as the syntax pass, applied to symbols.
    /// </summary>
    private static IEnumerable<TestUnit> ScanType(
        INamedTypeSymbol type,
        SplitBy splitBy,
        MsTestAttributes attributes,
        bool assemblyDoNotParallelize,
        bool assemblyDiscoverInternals,
        Exclusions exclusions)
    {
        // MSTest reads [TestClass] from the class itself, not from its bases.
        var classAttributes = attributes.Of(type);
        if (!classAttributes.Any(attributes.IsTestClass) || type.IsAbstract)
        {
            yield break;
        }

        if (type.ContainingType is not null)
        {
            exclusions.Nested++;
            yield break;
        }

        if (type.IsGenericType)
        {
            exclusions.Generic++;
            yield break;
        }

        if (classAttributes.Any(attributes.IsIgnore) ||
            (type.DeclaredAccessibility != Accessibility.Public && !assemblyDiscoverInternals))
        {
            exclusions.Unrunnable++;
            yield break;
        }

        var (testMethods, baseUnresolved) = TestMethods(type, attributes);
        var classDoNotParallelize = assemblyDoNotParallelize || classAttributes.Any(attributes.IsDoNotParallelize);
        var ns = type.ContainingNamespace.IsGlobalNamespace
            ? ""
            : string.Join('.', NamespaceNames(type.ContainingNamespace));

        if (testMethods.Count == 0 && !baseUnresolved)
        {
            exclusions.Unrunnable++;
            yield break;
        }

        if (splitBy == SplitBy.Class)
        {
            // An unresolved base, such as one from a ProjectReference, may carry
            // tests. If it does not, the task fails on --minimum-expected-tests.
            yield return new TestUnit
            {
                Namespace = ns,
                ClassName = type.Name,
                DoNotParallelize = classDoNotParallelize
            };
            yield break;
        }

        // Tests on an unresolved base would run under no method unit.
        if (baseUnresolved)
        {
            exclusions.Inherited++;
            yield break;
        }

        foreach (var method in testMethods)
        {
            if (method.IsGenericMethod)
            {
                exclusions.Generic++;
                continue;
            }

            var methodAttributes = attributes.Of(method);
            if (methodAttributes.Any(attributes.IsIgnore))
            {
                exclusions.Unrunnable++;
                continue;
            }

            yield return new TestUnit
            {
                Namespace = ns,
                ClassName = type.Name,
                MethodName = method.Name,
                DoNotParallelize = classDoNotParallelize || methodAttributes.Any(attributes.IsDoNotParallelize)
            };
        }
    }

    /// <summary>
    /// Test methods a class declares or inherits, most derived first.
    /// </summary>
    /// <remarks>
    /// MSTest runs inherited test methods under the derived class, and a
    /// method's FullyQualifiedName names the derived class, so inherited
    /// methods become units of the class that runs them.
    /// </remarks>
    private static (List<IMethodSymbol> Methods, bool BaseUnresolved) TestMethods(
        INamedTypeSymbol type,
        MsTestAttributes attributes)
    {
        var methods = new List<IMethodSymbol>();
        var overridden = new HashSet<IMethodSymbol>(SymbolEqualityComparer.Default);

        for (var current = type; current is not null; current = current.BaseType)
        {
            if (current.TypeKind == TypeKind.Error)
            {
                return (methods, true);
            }

            if (current.SpecialType == SpecialType.System_Object)
            {
                break;
            }

            foreach (var method in current.GetMembers().OfType<IMethodSymbol>())
            {
                if (method.MethodKind != MethodKind.Ordinary || overridden.Contains(method.OriginalDefinition))
                {
                    continue;
                }

                if (method.OverriddenMethod is { } baseMethod)
                {
                    overridden.Add(baseMethod.OriginalDefinition);
                }

                if (attributes.Of(method).Any(attributes.IsTestMethod))
                {
                    methods.Add(method);
                }
            }
        }

        return (methods, false);
    }

    /// <summary>
    /// Built from names rather than <c>ToDisplayString</c>, which would keep the
    /// <c>@</c> of an escaped identifier.
    /// </summary>
    private static IEnumerable<string> NamespaceNames(INamespaceSymbol ns)
    {
        var names = new Stack<string>();
        for (var current = ns; current is { IsGlobalNamespace: false }; current = current.ContainingNamespace)
        {
            names.Push(current.Name);
        }

        return names;
    }

    /// <summary>
    /// An attribute's class, or null when it does not resolve, and the name it
    /// was written with.
    /// </summary>
    private readonly record struct AttributeRef(INamedTypeSymbol? Type, string Name);

    /// <summary>
    /// MSTest's attribute types, matched by inheritance.
    /// </summary>
    /// <remarks>
    /// An attribute whose type does not resolve, such as one declared in a
    /// ProjectReference that has not been built, falls back to its name.
    /// </remarks>
    private sealed class MsTestAttributes
    {
        private readonly Compilation _compilation;
        private readonly INamedTypeSymbol _testClass;
        private readonly INamedTypeSymbol _testMethod;
        private readonly INamedTypeSymbol? _ignore;
        private readonly INamedTypeSymbol? _doNotParallelize;
        private readonly INamedTypeSymbol? _discoverInternals;

        private readonly ConcurrentDictionary<SyntaxTree, SemanticModel> _models = new();
        private readonly ConcurrentDictionary<(SyntaxTree Tree, int Scope, string Name), INamedTypeSymbol?> _resolved = new();

        private MsTestAttributes(
            Compilation compilation,
            INamedTypeSymbol testClass,
            INamedTypeSymbol testMethod,
            INamedTypeSymbol? ignore,
            INamedTypeSymbol? doNotParallelize,
            INamedTypeSymbol? discoverInternals)
        {
            _compilation = compilation;
            _testClass = testClass;
            _testMethod = testMethod;
            _ignore = ignore;
            _doNotParallelize = doNotParallelize;
            _discoverInternals = discoverInternals;
        }

        public static MsTestAttributes? From(Compilation compilation)
        {
            INamedTypeSymbol? Get(string name) => compilation.GetTypeByMetadataName($"{MsTestNamespace}.{name}Attribute");

            return Get("TestClass") is { } testClass && Get("TestMethod") is { } testMethod
                ? new MsTestAttributes(
                    compilation, testClass, testMethod, Get("Ignore"), Get("DoNotParallelize"), Get("DiscoverInternals"))
                : null;
        }

        /// <summary>
        /// The attributes on a type or method.
        /// </summary>
        /// <remarks>
        /// Source attributes are resolved by name alone. <c>GetAttributes</c>
        /// would also bind every argument, and test code carries many
        /// <c>[DataRow]</c>s whose arguments decide nothing here. A name
        /// resolves the same way throughout a namespace scope, so each is
        /// looked up once per file and scope.
        /// </remarks>
        public IReadOnlyList<AttributeRef> Of(ISymbol symbol)
        {
            // Symbols from referenced assemblies, or another compilation's source.
            if (symbol.DeclaringSyntaxReferences.IsEmpty ||
                !symbol.DeclaringSyntaxReferences.All(reference => _compilation.ContainsSyntaxTree(reference.SyntaxTree)))
            {
                return [.. symbol.GetAttributes().Select(attribute => new AttributeRef(
                    attribute.AttributeClass is { TypeKind: not TypeKind.Error } type ? type : null,
                    attribute.AttributeClass?.Name ?? ""))];
            }

            var result = new List<AttributeRef>();
            foreach (var reference in symbol.DeclaringSyntaxReferences)
            {
                if (reference.GetSyntax() is not MemberDeclarationSyntax declaration)
                {
                    continue;
                }

                foreach (var list in declaration.AttributeLists)
                {
                    // [return: ...] and the like attach to something else.
                    if (list.Target is { } target && target.Identifier.ValueText is not ("method" or "type"))
                    {
                        continue;
                    }

                    foreach (var attribute in list.Attributes)
                    {
                        result.Add(new AttributeRef(Resolve(attribute), SimpleName(attribute.Name)));
                    }
                }
            }

            return result;
        }

        public IReadOnlyList<AttributeRef> OfAssembly() => Of(_compilation.Assembly);

        private INamedTypeSymbol? Resolve(AttributeSyntax attribute)
        {
            var tree = attribute.SyntaxTree;
            var scope = attribute.FirstAncestorOrSelf<BaseNamespaceDeclarationSyntax>()?.SpanStart ?? -1;
            var name = attribute.Name.ToString();

            return _resolved.GetOrAdd((tree, scope, name), _ =>
            {
                var model = _models.GetOrAdd(tree, t => _compilation.GetSemanticModel(t));

                // Generic and alias-qualified names are rare; binding the whole
                // attribute handles them without reproducing C#'s rules.
                if (attribute.Name is not (IdentifierNameSyntax or QualifiedNameSyntax { Right: IdentifierNameSyntax }))
                {
                    return model.GetSymbolInfo(attribute).Symbol?.ContainingType is { TypeKind: not TypeKind.Error } bound
                        ? bound
                        : null;
                }

                // C# tries the name with the Attribute suffix as well as without.
                string[] candidates = name.EndsWith("Attribute", StringComparison.Ordinal)
                    ? [name, name + "Attribute"]
                    : [name + "Attribute", name];

                foreach (var candidate in candidates)
                {
                    if (model.GetSpeculativeTypeInfo(
                            attribute.SpanStart,
                            SyntaxFactory.ParseTypeName(candidate),
                            SpeculativeBindingOption.BindAsTypeOrNamespace).Type is INamedTypeSymbol
                        {
                            TypeKind: not TypeKind.Error
                        } type)
                    {
                        return type;
                    }
                }

                return null;
            });
        }

        private static string SimpleName(NameSyntax name) => name switch
        {
            QualifiedNameSyntax qualified => qualified.Right.Identifier.ValueText,
            AliasQualifiedNameSyntax aliased => aliased.Name.Identifier.ValueText,
            SimpleNameSyntax simple => simple.Identifier.ValueText,
            _ => name.ToString()
        };

        public bool IsTestClass(AttributeRef attribute) => Is(attribute, _testClass, "TestClass");

        // DataTestMethod derives from TestMethod, so only the name fallback lists it.
        public bool IsTestMethod(AttributeRef attribute) =>
            Is(attribute, _testMethod, "TestMethod", "DataTestMethod");

        public bool IsIgnore(AttributeRef attribute) => Is(attribute, _ignore, "Ignore");

        public bool IsDoNotParallelize(AttributeRef attribute) =>
            Is(attribute, _doNotParallelize, "DoNotParallelize");

        public bool IsDiscoverInternals(AttributeRef attribute) =>
            Is(attribute, _discoverInternals, "DiscoverInternals");

        private static bool Is(AttributeRef attribute, INamedTypeSymbol? target, params string[] names)
        {
            if (attribute.Type is not { } type || target is null)
            {
                return AttributeNameMatches(attribute.Name, names);
            }

            for (var current = type; current is not null; current = current.BaseType)
            {
                if (SymbolEqualityComparer.Default.Equals(current, target))
                {
                    return true;
                }
            }

            return false;
        }
    }
}
