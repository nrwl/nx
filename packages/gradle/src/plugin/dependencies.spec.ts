import { DependencyType } from '@nx/devkit/create-dependencies';
import { TempFs } from '@nx/devkit/internal-testing-utils';

let tempFs: TempFs;

describe('@nx/gradle/plugin/dependencies', () => {
  let createDependencies: typeof import('./dependencies').createDependencies;
  let reportDependencies: Array<{
    source: string;
    target: string;
    sourceFile: string;
  }>;

  beforeEach(async () => {
    tempFs = new TempFs('gradle-dependencies');
    reportDependencies = [];

    vi.resetModules();
    vi.doMock('./utils/get-project-graph-from-gradle-plugin', () => ({
      populateProjectGraph: vi.fn().mockResolvedValue(undefined),
      getCurrentProjectGraphReport: () => ({
        nodes: {},
        dependencies: reportDependencies,
      }),
    }));
    vi.doMock('@nx/devkit/internals/workspace-context', async () => ({
      ...(await vi.importActual<any>('@nx/devkit/internals/workspace-context')),
      globWithWorkspaceContext: vi.fn().mockResolvedValue(['gradlew']),
    }));
    vi.doMock('@nx/devkit/common', async () => {
      const actual = await vi.importActual<any>('@nx/devkit/common');
      return { ...actual, workspaceRoot: tempFs.tempDir };
    });
    vi.doMock('@nx/devkit/create-dependencies', async () => {
      const actual = await vi.importActual<any>(
        '@nx/devkit/create-dependencies'
      );
      return { ...actual, validateDependency: vi.fn() };
    });

    createDependencies = (await import('./dependencies')).createDependencies;
  });

  afterEach(() => {
    vi.resetModules();
    tempFs.cleanup();
  });

  const contextWith = (projects: Record<string, string>) =>
    ({
      workspaceRoot: tempFs.tempDir,
      projects: Object.fromEntries(
        Object.entries(projects).map(([name, root]) => [name, { name, root }])
      ),
      externalNodes: {},
      fileMap: { projectFileMap: {}, nonProjectFiles: [] },
      filesToProcess: { projectFileMap: {}, nonProjectFiles: [] },
      nxJsonConfiguration: {},
    }) as any;

  it('records an edge as static when the source project owns the build file', async () => {
    await tempFs.createFiles({ 'build.gradle': '', gradlew: '' });
    reportDependencies = [
      { source: '.', target: 'clients', sourceFile: 'build.gradle' },
    ];

    const result = await createDependencies(
      {},
      contextWith({ root: '.', ':clients': 'clients' })
    );

    expect(result).toEqual([
      expect.objectContaining({
        source: 'root',
        target: ':clients',
        type: DependencyType.static,
        sourceFile: 'build.gradle',
      }),
    ]);
  });

  it('records a nested project that owns its build file as static', async () => {
    await tempFs.createFiles({
      'api-checker/core/build.gradle': '',
      gradlew: '',
    });
    reportDependencies = [
      {
        source: 'api-checker/core',
        target: 'clients',
        sourceFile: 'api-checker/core/build.gradle',
      },
    ];

    const result = await createDependencies(
      {},
      contextWith({
        ':api-checker:core': 'api-checker/core',
        ':clients': 'clients',
      })
    );

    expect(result[0]).toEqual(
      expect.objectContaining({ type: DependencyType.static })
    );
  });

  it('records an ancestor-configured project as implicit, since Nx rejects a sourceFile outside the source project', async () => {
    await tempFs.createFiles({ 'build.gradle': '', gradlew: '' });
    // `core` is configured by the ROOT build.gradle via `project(':core') { }`, so the file that
    // configures it lives outside it.
    reportDependencies = [
      { source: 'core', target: 'clients', sourceFile: 'build.gradle' },
    ];

    const result = await createDependencies(
      {},
      contextWith({ ':core': 'core', ':clients': 'clients' })
    );

    expect(result).toEqual([
      {
        source: ':core',
        target: ':clients',
        type: DependencyType.implicit,
      },
    ]);
    expect(result[0]).not.toHaveProperty('sourceFile');
  });

  it('records a project with no build file of its own as implicit', async () => {
    await tempFs.createFiles({ gradlew: '' });
    // The Gradle plugin reports an empty sourceFile when the project has no build file.
    reportDependencies = [
      { source: 'core', target: 'clients', sourceFile: '' },
    ];

    const result = await createDependencies(
      {},
      contextWith({ ':core': 'core', ':clients': 'clients' })
    );

    expect(result).toEqual([
      {
        source: ':core',
        target: ':clients',
        type: DependencyType.implicit,
      },
    ]);
  });
});
