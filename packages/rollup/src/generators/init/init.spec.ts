import '@nx/devkit/internal-testing-utils/mock-project-graph';

import { Tree, readJson } from '@nx/devkit/generators';
import { ProjectGraph } from '@nx/devkit/project-graph';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { nxVersion, rollupVersion } from '../../utils/versions';

import { rollupInitGenerator } from './init';

let projectGraph: ProjectGraph;
vi.mock('@nx/devkit/project-graph', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/project-graph')),
  createProjectGraphAsync: vi.fn().mockImplementation(async () => {
    return projectGraph;
  }),
}));

describe('rollupInitGenerator', () => {
  let tree: Tree;

  beforeEach(async () => {
    projectGraph = {
      nodes: {},
      dependencies: {},
    };
    tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
  });

  it('should install deps', async () => {
    await rollupInitGenerator(tree, {});

    const packageJson = readJson(tree, 'package.json');
    expect(packageJson).toEqual({
      name: expect.any(String),
      dependencies: {},
      devDependencies: { '@nx/rollup': nxVersion, rollup: rollupVersion },
    });
  });
});
