import type { ProjectGraph } from '@nx/devkit/project-graph';
import { getProjectsFilteredByDependencies } from './projects';

let projectGraph: ProjectGraph;
vi.mock('@nx/devkit/project-graph', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/project-graph')),
  createProjectGraphAsync: () => Promise.resolve(projectGraph),
}));

describe('getProjectsFilteredByDependencies', () => {
  it('should match a dependency whose node carries a version', async () => {
    const app = { name: 'app', type: 'app' as const, data: { root: 'app' } };
    projectGraph = {
      nodes: { app },
      // A package with several versions has only versioned nodes when the
      // root doesn't declare it.
      externalNodes: {
        'npm:@angular/core@20.0.0': {
          type: 'npm',
          name: 'npm:@angular/core@20.0.0',
          data: { version: '20.0.0', packageName: '@angular/core', hash: '' },
        },
      },
      dependencies: {
        app: [
          { source: 'app', target: 'npm:@angular/core@20.0.0', type: 'static' },
        ],
      },
    };

    expect(
      await getProjectsFilteredByDependencies(['npm:@angular/core'])
    ).toEqual([app]);
  });
});
