import { addProjectConfiguration, type Tree } from '@nx/devkit/generators';
import { type ProjectConfiguration } from '@nx/devkit/workspace';
import { type ProjectGraph } from '@nx/devkit/project-graph';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import migration from './update-angular-ssr-imports-to-use-node-entry-point';

let projectGraph: ProjectGraph;
vi.mock('@nx/devkit/project-graph', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/project-graph')),
  createProjectGraphAsync: () => Promise.resolve(projectGraph),
}));
vi.mock('@nx/devkit/generators', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/generators')),
  formatFiles: vi.fn(),
}));

describe('update-angular-ssr-imports-to-use-node-entry-point migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
  });

  it('should replace "CommonEngine*" imports from "@angular/ssr" to "@angular/ssr/node"', async () => {
    addProject('app1', { name: 'app1', root: 'apps/app1' }, [
      'npm:@angular/ssr',
    ]);
    tree.write(
      'apps/app1/server.ts',
      `import { CommonEngine } from '@angular/ssr';
import type { CommonEngineOptions, CommonEngineRenderOptions } from '@angular/ssr';
`
    );

    await migration(tree);

    expect(tree.read('apps/app1/server.ts', 'utf-8')).toMatchInlineSnapshot(`
      "import { CommonEngine } from '@angular/ssr/node';
      import type { CommonEngineOptions, CommonEngineRenderOptions } from '@angular/ssr/node';
      "
    `);
  });

  it('should not re-append "/node" in "CommonEngine*" imports from "@angular/ssr/node"', async () => {
    addProject('app1', { name: 'app1', root: 'apps/app1' }, [
      'npm:@angular/ssr',
    ]);
    const input = `import { CommonEngine } from '@angular/ssr/node';
import type { CommonEngineOptions, CommonEngineRenderOptions } from '@angular/ssr/node';
`;
    tree.write('apps/app1/server.ts', input);

    await migration(tree);

    expect(tree.read('apps/app1/server.ts', 'utf-8')).toBe(input);
  });

  it('should not replace "CommonEngine*" imports from other packages', async () => {
    addProject('app1', { name: 'app1', root: 'apps/app1' }, [
      'npm:@angular/ssr',
    ]);
    const input = `import { CommonEngine } from 'some-other-package';
import type { CommonEngineOptions, CommonEngineRenderOptions } from '../some-relative-path';
`;
    tree.write('apps/app1/server.ts', input);

    await migration(tree);

    expect(tree.read('apps/app1/server.ts', 'utf-8')).toBe(input);
  });

  function addProject(
    projectName: string,
    config: ProjectConfiguration,
    dependencies: string[]
  ): void {
    projectGraph = {
      dependencies: {
        [projectName]: dependencies.map((d) => ({
          source: projectName,
          target: d,
          type: 'static',
        })),
      },
      nodes: {
        [projectName]: { data: config, name: projectName, type: 'app' },
      },
    };
    addProjectConfiguration(tree, projectName, config);
  }
});
