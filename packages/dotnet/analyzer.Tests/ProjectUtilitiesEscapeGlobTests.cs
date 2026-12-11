using MsbuildAnalyzer.Utilities;
using Xunit;

namespace MsbuildAnalyzer.Tests;

public class ProjectUtilitiesEscapeGlobTests
{
    [Theory]
    [InlineData("src/Plain.cs", "src/Plain.cs")]
    [InlineData("src/Foo[1].cs", @"src/Foo\[1\].cs")]
    [InlineData("a{b}/c(d).cs", @"a\{b\}/c\(d\).cs")]
    [InlineData("x!y@z+w?*.cs", @"x\!y@z+w\?\*.cs")]
    public void EscapesEveryGlobCharacterAndKeepsSeparators(string path, string expected)
    {
        Assert.Equal(expected, ProjectUtilities.EscapeGlob(path));
    }

    [Fact]
    public void SharedInputs_NameALinkedFileWithGlobCharactersLiterally()
    {
        var workspace = Path.Combine(Path.GetTempPath(), "nx-escape-" + Guid.NewGuid());
        var project = Path.Combine(workspace, "app");

        var inputs = ProjectUtilities.GetSharedInputs(project, workspace,
            [Path.Combine(workspace, "shared", "Foo[1].cs")]);

        Assert.Equal(new[] { @"{workspaceRoot}/shared/Foo\[1\].cs" }, inputs);
    }
}
