import { addProjectConfiguration, type Tree } from '@nx/devkit/generators';
import { type ProjectConfiguration } from '@nx/devkit/workspace';
import { type ProjectGraph } from '@nx/devkit/project-graph';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import migration from './add-trust-proxy-headers';

let projectGraph: ProjectGraph;
vi.mock('@nx/devkit/project-graph', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/project-graph')),
  createProjectGraphAsync: () => Promise.resolve(projectGraph),
}));
vi.mock('@nx/devkit/generators', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/generators')),
  formatFiles: vi.fn(),
}));

const TODO_COMMENT =
  '// TODO: This is a security-sensitive option. Remove if not needed. ' +
  'For more information, see https://angular.dev/best-practices/security#configuring-trusted-proxy-headers';
const TRUST_PROXY_HEADERS = `trustProxyHeaders: ['x-forwarded-host', 'x-forwarded-proto'],`;

describe('add-trust-proxy-headers migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
    projectGraph = { nodes: {}, dependencies: {} };
  });

  it('should add trustProxyHeaders to a "AngularNodeAppEngine" with no arguments', async () => {
    addProject('app1', { name: 'app1', root: 'apps/app1' }, [
      'npm:@angular/ssr',
    ]);
    tree.write(
      'apps/app1/server.ts',
      `import { AngularNodeAppEngine } from '@angular/ssr/node';\nconst angularApp = new AngularNodeAppEngine();\n`
    );

    await migration(tree);

    const content = tree.read('apps/app1/server.ts', 'utf-8');
    expect(content).toMatchInlineSnapshot(`
      "import { AngularNodeAppEngine } from '@angular/ssr/node';
      const angularApp = new AngularNodeAppEngine({
        // TODO: This is a security-sensitive option. Remove if not needed. For more information, see https://angular.dev/best-practices/security#configuring-trusted-proxy-headers
        trustProxyHeaders: ['x-forwarded-host', 'x-forwarded-proto'],
      });
      "
    `);
  });

  it('should add trustProxyHeaders to a "AngularNodeAppEngine" with existing options', async () => {
    addProject('app1', { name: 'app1', root: 'apps/app1' }, [
      'npm:@angular/ssr',
    ]);
    tree.write(
      'apps/app1/server.ts',
      `import { AngularNodeAppEngine } from '@angular/ssr/node';\n` +
        `const angularApp = new AngularNodeAppEngine({\n  allowedHosts: ['localhost'],\n});\n`
    );

    await migration(tree);

    const content = tree.read('apps/app1/server.ts', 'utf-8');
    expect(content).toMatchInlineSnapshot(`
      "import { AngularNodeAppEngine } from '@angular/ssr/node';
      const angularApp = new AngularNodeAppEngine({
        // TODO: This is a security-sensitive option. Remove if not needed. For more information, see https://angular.dev/best-practices/security#configuring-trusted-proxy-headers
        trustProxyHeaders: ['x-forwarded-host', 'x-forwarded-proto'],
        allowedHosts: ['localhost'],
      });
      "
    `);
  });

  it('should add trustProxyHeaders to a "AngularAppEngine"', async () => {
    addProject('app1', { name: 'app1', root: 'apps/app1' }, [
      'npm:@angular/ssr',
    ]);
    tree.write(
      'apps/app1/server.ts',
      `import { AngularAppEngine } from '@angular/ssr';\nconst angularApp = new AngularAppEngine();\n`
    );

    await migration(tree);

    const content = tree.read('apps/app1/server.ts', 'utf-8');
    expect(content).toMatchInlineSnapshot(`
      "import { AngularAppEngine } from '@angular/ssr';
      const angularApp = new AngularAppEngine({
        // TODO: This is a security-sensitive option. Remove if not needed. For more information, see https://angular.dev/best-practices/security#configuring-trusted-proxy-headers
        trustProxyHeaders: ['x-forwarded-host', 'x-forwarded-proto'],
      });
      "
    `);
  });

  it('should add trustProxyHeaders with the parentheses to an engine created without them', async () => {
    addProject('app1', { name: 'app1', root: 'apps/app1' }, [
      'npm:@angular/ssr',
    ]);
    tree.write(
      'apps/app1/server.ts',
      `import { AngularAppEngine } from '@angular/ssr';\nconst angularApp = new AngularAppEngine;\n`
    );

    await migration(tree);

    const content = tree.read('apps/app1/server.ts', 'utf-8');
    expect(content).toMatchInlineSnapshot(`
      "import { AngularAppEngine } from '@angular/ssr';
      const angularApp = new AngularAppEngine({
        // TODO: This is a security-sensitive option. Remove if not needed. For more information, see https://angular.dev/best-practices/security#configuring-trusted-proxy-headers
        trustProxyHeaders: ['x-forwarded-host', 'x-forwarded-proto'],
      });
      "
    `);
  });

  it.each([`{\n  trustProxyHeaders: true,\n}`, `{ trustProxyHeaders }`])(
    'should not modify an engine that already sets trustProxyHeaders (%s)',
    async (options) => {
      addProject('app1', { name: 'app1', root: 'apps/app1' }, [
        'npm:@angular/ssr',
      ]);
      const input =
        `import { AngularAppEngine } from '@angular/ssr';\n` +
        `const angularApp = new AngularAppEngine(${options});\n`;
      tree.write('apps/app1/server.ts', input);

      await migration(tree);

      expect(tree.read('apps/app1/server.ts', 'utf-8')).toBe(input);
    }
  );

  it('should be idempotent when the TODO comment is already present', async () => {
    addProject('app1', { name: 'app1', root: 'apps/app1' }, [
      'npm:@angular/ssr',
    ]);
    const input =
      `import { AngularNodeAppEngine } from '@angular/ssr/node';\n` +
      `const angularApp = new AngularNodeAppEngine({\n  ${TODO_COMMENT}\n  ${TRUST_PROXY_HEADERS}\n});\n`;
    tree.write('apps/app1/server.ts', input);

    await migration(tree);

    expect(tree.read('apps/app1/server.ts', 'utf-8')).toBe(input);
  });

  it('should not modify projects that do not depend on "@angular/ssr"', async () => {
    addProject('app1', { name: 'app1', root: 'apps/app1' }, []);
    const input = `const angularApp = new AngularNodeAppEngine();\n`;
    tree.write('apps/app1/server.ts', input);

    await migration(tree);

    expect(tree.read('apps/app1/server.ts', 'utf-8')).toBe(input);
  });

  function addProject(
    projectName: string,
    config: ProjectConfiguration,
    dependencies: string[]
  ): void {
    projectGraph.nodes[projectName] = {
      data: config,
      name: projectName,
      type: 'app',
    };
    projectGraph.dependencies[projectName] = dependencies.map((d) => ({
      source: projectName,
      target: d,
      type: 'static',
    }));
    addProjectConfiguration(tree, projectName, config);
  }
});
