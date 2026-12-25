import { DependencyType } from '@nx/devkit';
import { readCachedAnalysisResult } from '../analyzer/analyzer-client';
import { createDependencies } from './create-dependencies';

vi.mock('../analyzer/analyzer-client', async () => ({
  ...(await vi.importActual<any>('../analyzer/analyzer-client')),
  readCachedAnalysisResult: vi.fn(),
}));

describe('@nx/dotnet - createDependencies', () => {
  it('should add edges to referenced projects and NuGet packages', async () => {
    vi.mocked(readCachedAnalysisResult).mockReturnValue({
      nodesByFile: {},
      referencesByRoot: {
        app: {
          refs: ['lib'],
          packages: ['nuget:Serilog'],
          sourceConfigFile: 'app/App.csproj',
        },
      },
    });

    const dependencies = await createDependencies(undefined, {
      projects: {
        app: { name: 'app', root: 'app', targets: {} },
        lib: { name: 'lib', root: 'lib', targets: {} },
      },
    } as any);

    const edge = {
      source: 'app',
      type: DependencyType.static,
      sourceFile: 'app/App.csproj',
    };
    expect(dependencies).toEqual([
      { ...edge, target: 'lib' },
      { ...edge, target: 'nuget:Serilog' },
    ]);
  });
});
