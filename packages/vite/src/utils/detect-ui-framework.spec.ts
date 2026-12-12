import type { MockedFunction } from 'vitest';
import {
  createProjectGraphAsync,
  ProjectGraph,
} from '@nx/devkit/project-graph';
import { detectUiFramework } from './detect-ui-framework';

vi.mock('@nx/devkit/project-graph', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/project-graph')),
  createProjectGraphAsync: vi.fn().mockImplementation(() => {
    throw new Error('createProjectGraphAsync stub is not configured');
  }),
}));

describe(detectUiFramework.name, () => {
  it.each([
    { framework: 'angular', dependency: '@angular/core' },
    { framework: 'angular', dependency: '@nx/angular' },
    { framework: 'react', dependency: 'react' },
    { framework: 'react', dependency: '@nx/react' },
    { framework: 'none', dependency: null },
  ])(
    `should detect $framework when dependency "$dependency" is present`,
    async ({ framework, dependency }) => {
      const { projectGraphFake } = setUp();

      if (dependency) {
        await projectGraphFake.addNpmDependency('my-project', dependency);
      }

      expect(await detectUiFramework('my-project')).toBe(framework);
    }
  );

  it('should detect react when the react node carries a version', async () => {
    const { projectGraphFake } = setUp();
    await projectGraphFake.addNpmDependency('my-project', 'react', '18.2.0');

    expect(await detectUiFramework('my-project')).toBe('react');
  });
});

function setUp() {
  const projectGraphFake = new ProjectGraphFake();
  (
    createProjectGraphAsync as MockedFunction<typeof createProjectGraphAsync>
  ).mockImplementation(async (options) =>
    projectGraphFake.createProjectGraphAsync(options)
  );

  return { projectGraphFake };
}

class ProjectGraphFake {
  private _graph: ProjectGraph = {
    dependencies: {},
    nodes: {},
  };

  async createProjectGraphAsync(
    opts: { exitOnError: boolean; resetDaemonClient?: boolean } = {
      exitOnError: false,
      resetDaemonClient: false,
    }
  ): Promise<ProjectGraph> {
    return this._graph;
  }

  // A version names the node `npm:<name>@<version>`, as a package with
  // several versions gets when the root doesn't declare it.
  async addNpmDependency(
    project: string,
    dependency: string,
    version?: string
  ) {
    const target = version
      ? (`npm:${dependency}@${version}` as const)
      : (`npm:${dependency}` as const);
    if (version) {
      this._graph.externalNodes ??= {};
      this._graph.externalNodes[target] = {
        type: 'npm',
        name: target,
        data: { version, packageName: dependency, hash: '' },
      };
    }
    this._graph.dependencies[project] ??= [];
    this._graph.dependencies[project].push({
      source: project,
      type: 'static',
      target,
    });
  }
}
