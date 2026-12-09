import { type Tree, updateNxJson, readNxJson } from '@nx/devkit/generators';
import { ProjectGraph } from '@nx/devkit/project-graph';
import { withPnpm } from '@nx/devkit/internal-testing-utils';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { initGenerator } from './init';

let projectGraph: ProjectGraph;
vi.mock('@nx/devkit/project-graph', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/project-graph')),
  createProjectGraphAsync: vi.fn().mockImplementation(async () => {
    return projectGraph;
  }),
}));
describe('@nx/storybook:init', () => {
  let tree: Tree;

  beforeEach(() => {
    projectGraph = {
      nodes: {},
      dependencies: {},
    };
    tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
  });

  it('should deny the esbuild build script pulled in by storybook', async () => {
    await withPnpm(tree, '11.2.2', () => initGenerator(tree, {}));

    expect(tree.read('pnpm-workspace.yaml', 'utf-8')).toMatch(
      /['"]?esbuild['"]?: false/
    );
  });

  it('should add storybook-static and *storybook.log to .gitignore', async () => {
    tree.write('.gitignore', '');
    await initGenerator(tree, {});
    expect(tree.read('.gitignore', 'utf-8')).toBe(
      '\n\nstorybook-static\n*storybook.log'
    );
  });

  it('should not add storybook-static or *storybook.log to .gitignore if they already exist', async () => {
    const gitignore = 'storybook-static\n*storybook.log\ndist\nnode_modules\n';
    tree.write('.gitignore', gitignore);
    await initGenerator(tree, {});
    expect(tree.read('.gitignore', 'utf-8')).toBe(gitignore);
  });

  it('should not duplicate cacheable operations in nx.json', async () => {
    // ARRANGE
    const nxJson = readNxJson(tree);
    nxJson.tasksRunnerOptions ??= {};
    nxJson.tasksRunnerOptions.default ??= {};
    nxJson.tasksRunnerOptions.default.options ??= {};
    nxJson.tasksRunnerOptions.default.options.cacheableOperations = [
      'build-storybook',
    ];
    updateNxJson(tree, nxJson);

    // ACT
    await initGenerator(tree, {});

    // ASSERT
    const updatedNxJson = readNxJson(tree);
    expect(updatedNxJson.tasksRunnerOptions.default.options.cacheableOperations)
      .toMatchInlineSnapshot(`
      [
        "build-storybook",
      ]
    `);
  });
});
