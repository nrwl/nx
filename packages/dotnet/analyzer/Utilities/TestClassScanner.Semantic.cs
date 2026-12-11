using Microsoft.Build.Execution;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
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
    /// Runs the parser and binder once on a background thread, so their
    /// first-use cost overlaps MSBuild evaluation instead of following it.
    /// </summary>
    internal static void WarmUp() => Task.Run(() =>
    {
        // Best effort: the real scan reports its own failures.
        try
        {
            var tree = CSharpSyntaxTree.ParseText(
                "[System.Obsolete] class A { [System.Obsolete] public void M() { } } class B : A { }",
                DefaultParseOptions);
            var compilation = CSharpCompilation.Create("NxWarmUp", [tree]);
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
        CSharpParseOptions parseOptions)
    {
        try
        {
            return TestReferenceResolver.Resolve(project) is { } references
                ? ScanSemantically(sources, references, TestReferenceResolver.GlobalUsings(project), splitBy, parseOptions)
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

    /// <returns>Null when the references do not contain MSTest.</returns>
    internal static TestDiscoveryResult? ScanSemantically(
        IReadOnlyList<string> sources,
        IReadOnlyList<MetadataReference> references,
        string globalUsings,
        SplitBy splitBy,
        CSharpParseOptions? parseOptions = null)
    {
        var options = parseOptions ?? DefaultParseOptions;
        var trees = new SyntaxTree[sources.Count + 1];
        Parallel.For(0, sources.Count, i => trees[i] = CSharpSyntaxTree.ParseText(sources[i], options));
        trees[^1] = CSharpSyntaxTree.ParseText(globalUsings, options);

        var compilation = CSharpCompilation.Create(
            "NxTestDiscovery",
            trees,
            references,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary, allowUnsafe: true));

        var attributes = MsTestAttributes.From(compilation);
        if (attributes is null)
        {
            return null;
        }

        var assemblyAttributes = compilation.Assembly.GetAttributes();
        var assemblyDoNotParallelize = assemblyAttributes.Any(attributes.IsDoNotParallelize);
        var assemblyDiscoverInternals = assemblyAttributes.Any(attributes.IsDiscoverInternals);

        var classes = new List<INamedTypeSymbol>();
        CollectClasses(compilation.Assembly.GlobalNamespace, classes);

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
        var classAttributes = type.GetAttributes();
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

            var methodAttributes = method.GetAttributes();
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

                if (method.GetAttributes().Any(attributes.IsTestMethod))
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
    /// MSTest's attribute types, matched by inheritance.
    /// </summary>
    /// <remarks>
    /// An attribute whose type does not resolve, such as one declared in a
    /// ProjectReference that has not been built, falls back to its name.
    /// </remarks>
    private sealed class MsTestAttributes
    {
        private readonly INamedTypeSymbol _testClass;
        private readonly INamedTypeSymbol _testMethod;
        private readonly INamedTypeSymbol? _ignore;
        private readonly INamedTypeSymbol? _doNotParallelize;
        private readonly INamedTypeSymbol? _discoverInternals;

        private MsTestAttributes(
            INamedTypeSymbol testClass,
            INamedTypeSymbol testMethod,
            INamedTypeSymbol? ignore,
            INamedTypeSymbol? doNotParallelize,
            INamedTypeSymbol? discoverInternals)
        {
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
                ? new MsTestAttributes(testClass, testMethod, Get("Ignore"), Get("DoNotParallelize"), Get("DiscoverInternals"))
                : null;
        }

        public bool IsTestClass(AttributeData attribute) => Is(attribute, _testClass, "TestClass");

        // DataTestMethod derives from TestMethod, so only the name fallback lists it.
        public bool IsTestMethod(AttributeData attribute) =>
            Is(attribute, _testMethod, "TestMethod", "DataTestMethod");

        public bool IsIgnore(AttributeData attribute) => Is(attribute, _ignore, "Ignore");

        public bool IsDoNotParallelize(AttributeData attribute) =>
            Is(attribute, _doNotParallelize, "DoNotParallelize");

        public bool IsDiscoverInternals(AttributeData attribute) =>
            Is(attribute, _discoverInternals, "DiscoverInternals");

        private static bool Is(AttributeData attribute, INamedTypeSymbol? target, params string[] names)
        {
            if (attribute.AttributeClass is not { } type)
            {
                return false;
            }

            if (type.TypeKind == TypeKind.Error || target is null)
            {
                return AttributeNameMatches(type.Name, names);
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
