import { symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  DependencyType,
  type ProjectGraphExternalNode,
  type ProjectGraphProjectNode,
} from '../../../../config/project-graph';
import type { ProjectConfiguration } from '../../../../config/workspace-json-project-json';
import type { RawProjectGraphDependency } from '../../../../project-graph/project-graph-builder';
import { TempFs } from '../../../../internal-testing-utils/temp-fs';
import { withEnvironmentVariables } from '../../../../internal-testing-utils/with-environment';

// The repo's `typescript` is TS 6, and 7.1 is aliased
const typescriptInstalls = {
  classic: dirname(require.resolve('typescript/package.json')),
  api: dirname(require.resolve('@typescript/native/package.json')),
};

describe('TargetProjectLocator TypeScript resolution', () => {
  let tempFs: TempFs;

  beforeEach(() => {
    tempFs = new TempFs('target-project-locator-typescript', false);
  });

  afterEach(() => {
    tempFs.cleanup();
  });

  function installTypescript(backend: keyof typeof typescriptInstalls) {
    tempFs.createDirSync('node_modules');
    symlinkSync(
      typescriptInstalls[backend],
      join(tempFs.tempDir, 'node_modules/typescript'),
      'dir'
    );
  }

  // The TypeScript resolver keeps the first tsconfig it reads for the module
  // registry's lifetime, so each locator loads into a new registry
  async function loadLocator(
    projectRoots: Record<string, string>,
    externalNodes: Record<string, ProjectGraphExternalNode> = {},
    installedLocalPathNodes: Record<string, Record<string, string>> = {}
  ) {
    return withEnvironmentVariables(
      { NX_WORKSPACE_ROOT_PATH: tempFs.tempDir },
      async () => {
        vi.resetModules();
        const { TargetProjectLocator } =
          await import('nx/src/plugins/js/project-graph/build-dependencies/target-project-locator');
        const nodes: Record<string, ProjectGraphProjectNode> = {};
        for (const [name, root] of Object.entries(projectRoots)) {
          nodes[name] = { name, type: 'lib', data: { root } };
        }
        return new TargetProjectLocator(
          nodes,
          externalNodes,
          new Map(),
          undefined,
          installedLocalPathNodes
        );
      }
    );
  }

  async function createLocator(
    backend: keyof typeof typescriptInstalls,
    projectRoots: Record<string, string>
  ) {
    installTypescript(backend);
    return loadLocator(projectRoots);
  }

  function npmNodes(
    ...nodes: [name: string, packageName: string, version: string][]
  ): Record<string, ProjectGraphExternalNode> {
    return Object.fromEntries(
      nodes.map(([name, packageName, version]) => [
        name,
        { name, type: 'npm', data: { packageName, version } },
      ])
    );
  }

  async function buildDependencies(
    backend: keyof typeof typescriptInstalls,
    projects: Record<string, ProjectConfiguration>,
    externalNodes: Record<string, ProjectGraphExternalNode>,
    projectFiles: Record<string, string[]>
  ): Promise<RawProjectGraphDependency[]> {
    installTypescript(backend);
    const fileMap = {
      projectFileMap: Object.fromEntries(
        Object.entries(projectFiles).map(([project, files]) => [
          project,
          files.map((file) => ({ file, hash: '' })),
        ])
      ),
      nonProjectFiles: [],
    };
    return withEnvironmentVariables(
      { NX_WORKSPACE_ROOT_PATH: tempFs.tempDir },
      async () => {
        vi.resetModules();
        const { buildExplicitDependencies } =
          await import('nx/src/plugins/js/project-graph/build-dependencies/build-dependencies');
        // Only a plugin worker defers TypeScript lookups to the async server
        const pluginWorker = global.NX_PLUGIN_WORKER;
        global.NX_PLUGIN_WORKER = true;
        try {
          return await buildExplicitDependencies(
            { analyzePackageJson: false },
            {
              projects,
              externalNodes,
              fileMap,
              filesToProcess: fileMap,
              nxJsonConfiguration: {},
              workspaceRoot: tempFs.tempDir,
            }
          );
        } finally {
          global.NX_PLUGIN_WORKER = pluginWorker;
        }
      }
    );
  }

  it.each(['classic', 'api'] as const)(
    'should not reuse a resolution across directories that resolve the import differently with the %s TypeScript backend',
    async (backend) => {
      tempFs.createFilesSync({
        'package.json': JSON.stringify({ imports: { '#dep': 'dep-two' } }),
        'tsconfig.base.json': JSON.stringify({
          compilerOptions: { module: 'esnext', moduleResolution: 'bundler' },
        }),
        'libs/dep-one/index.ts': '',
        'libs/dep-two/index.ts': '',
        'libs/proj/package.json': JSON.stringify({
          imports: { '#dep': 'dep-one' },
        }),
        'libs/proj/nested/package.json': JSON.stringify({
          imports: { '#dep': 'dep-two' },
        }),
        'libs/proj/dep-one/index.ts': '',
      });
      tempFs.createSymlinkSync('libs/dep-one', 'node_modules/dep-one', 'dir');
      tempFs.createSymlinkSync('libs/dep-two', 'node_modules/dep-two', 'dir');
      tempFs.createSymlinkSync(
        'libs/dep-one',
        'node_modules/shared-dep',
        'dir'
      );
      tempFs.createSymlinkSync(
        'libs/dep-two',
        'libs/proj/sub/node_modules/shared-dep',
        'dir'
      );
      const locator = await createLocator(backend, {
        proj: 'libs/proj',
        'dep-one': 'libs/dep-one',
        'dep-two': 'libs/dep-two',
      });
      // TypeScript 6 reads a backslash as a separator. The 7.1 backend gets
      // Node's dirname, which reads it as one only on Windows
      const backslashImporterTarget =
        backend === 'api' && process.platform !== 'win32'
          ? 'dep-one'
          : 'dep-two';

      expect(
        locator.findProjectFromImport('shared-dep', 'libs/proj/a.ts')
      ).toBe('dep-one');
      expect(
        locator.findProjectFromImport('shared-dep', 'libs/proj/sub/b.ts')
      ).toBe('dep-two');
      expect(locator.findProjectFromImport('#dep', 'libs/proj/a.ts')).toBe(
        'dep-one'
      );
      expect(
        locator.findProjectFromImport(
          '#dep',
          join(tempFs.tempDir, 'libs/proj') + '/../x.ts'
        )
      ).toBe('dep-two');
      expect(
        locator.findProjectFromImport('#dep', 'libs/proj/nested\\d.ts')
      ).toBe(backslashImporterTarget);
      expect(
        locator.findProjectFromImport('#dep', 'libs/proj/nested/c.ts')
      ).toBe('dep-two');
      expect(
        locator.findProjectFromImport('..\\dep-one', 'libs/proj/a.ts')
      ).toBe('dep-one');
      expect(
        locator.findProjectFromImport('..\\dep-one', 'libs/proj/d/e.ts')
      ).toBe('proj');
    }
  );

  it.each(['classic', 'api'] as const)(
    'should keep the dependencies of imports that need TypeScript in import order with the %s TypeScript backend',
    async (backend) => {
      // Enough TypeScript lookups for the 7.1 backend to resolve them on its
      // async server
      const libCount = 210;
      tempFs.createFilesSync({
        'package.json': '{}',
        'tsconfig.base.json': JSON.stringify({
          compilerOptions: { module: 'esnext', moduleResolution: 'bundler' },
        }),
        'node_modules/npm-a/package.json': JSON.stringify({
          name: 'npm-a',
          version: '1.0.0',
        }),
        'node_modules/npm-b/package.json': JSON.stringify({
          name: 'npm-b',
          version: '1.0.0',
        }),
      });
      const projects: Record<string, ProjectConfiguration> = {
        proj: { root: 'libs/proj' },
      };
      const projectFiles: string[] = [];
      const expected: RawProjectGraphDependency[] = [];
      for (let i = 0; i < libCount; i++) {
        const sourceFile = `libs/proj/file-${i}.ts`;
        tempFs.createFilesSync({
          [`libs/lib-${i}/index.ts`]: '',
          [sourceFile]: `import 'npm-a';\nimport 'dep-${i}';\nimport('npm-b');\n`,
        });
        tempFs.createSymlinkSync(
          `libs/lib-${i}`,
          `node_modules/dep-${i}`,
          'dir'
        );
        projects[`lib-${i}`] = { root: `libs/lib-${i}` };
        projectFiles.push(sourceFile);
        expected.push(
          {
            source: 'proj',
            target: 'npm:npm-a',
            sourceFile,
            type: DependencyType.static,
          },
          {
            source: 'proj',
            target: `lib-${i}`,
            sourceFile,
            type: DependencyType.static,
          },
          {
            source: 'proj',
            target: 'npm:npm-b',
            sourceFile,
            type: DependencyType.dynamic,
          }
        );
      }

      const dependencies = await buildDependencies(
        backend,
        projects,
        npmNodes(
          ['npm:npm-a', 'npm-a', '1.0.0'],
          ['npm:npm-b', 'npm-b', '1.0.0']
        ),
        { proj: projectFiles }
      );

      // Files come back in no fixed order; each file's dependencies keep theirs
      const bySourceFile = (deps: RawProjectGraphDependency[]) =>
        [...deps].sort((a, b) =>
          (a as { sourceFile: string }).sourceFile.localeCompare(
            (b as { sourceFile: string }).sourceFile
          )
        );
      expect(bySourceFile(dependencies)).toEqual(bySourceFile(expected));
    }
  );

  it.each(['classic', 'api'] as const)(
    'should resolve an import the same whatever was resolved before it with the %s TypeScript backend',
    async (backend) => {
      const manifest = (name: string, version: string, exportsOnly = false) =>
        JSON.stringify({
          name,
          version,
          ...(exportsOnly && { exports: { './sub': './sub.js' } }),
        });
      tempFs.createFilesSync({
        'package.json': '{}',
        'tsconfig.base.json': JSON.stringify({
          compilerOptions: { module: 'esnext', moduleResolution: 'bundler' },
        }),
        'node_modules/p/package.json': manifest('p', '1.0.0'),
        'node_modules/p__x/package.json': manifest('p__x', '1.0.0'),
        'node_modules/q/package.json': manifest('q', '1.0.0'),
        'libs/inner/node_modules/q/package.json': manifest('q', '2.0.0'),
        // Only the node_modules walk reads these manifests
        'node_modules/w/package.json': manifest('w', '1.0.0', true),
        'libs/inner/node_modules/w/package.json': manifest('w', '3.0.0', true),
        'node_modules/v/package.json': manifest('v', '1.0.0'),
        'pkgs/l1/package.json': manifest('lnk', '0.0.0'),
        'pkgs/l2/package.json': manifest('lnk', '0.0.0'),
      });
      tempFs.createSymlinkSync('pkgs/l1', 'node_modules/lnk', 'dir');
      tempFs.createSymlinkSync('pkgs/l2', 'libs/inner/node_modules/lnk', 'dir');
      installTypescript(backend);
      const lookups: [
        importExpr: string,
        filePath: string,
        targets: string[],
      ][] = [
        // `p` from `x__libs/y` and `p__x` from `libs/y` spell the same text
        // when joined with `__`
        ['p/missing', 'x__libs/y/a.ts', []],
        ['p__x/missing', 'libs/y/b.ts', ['npm:p__x']],
        ['q', 'libs/outer/a.ts', ['npm:q']],
        ['q', 'libs/inner/b.ts', ['npm:q@2.0.0']],
        ['w', 'libs/outer/a.ts', ['npm:w@1.0.0']],
        ['w', 'libs/inner/b.ts', []],
        ['lnk', 'libs/outer/a.ts', ['l1', 'npm:lnk']],
        ['lnk', 'libs/inner/b.ts', ['l2', 'npm:lnk']],
        // Both importers look `v` up in the root node_modules, and each
        // records its own copy
        ['v', 'libs/outer/a.ts', ['npm:v@file:vendor/v1']],
        ['v', 'libs/other/c.ts', ['npm:v@file:vendor/v2']],
      ];

      for (const order of [lookups, [...lookups].reverse()]) {
        const locator = await loadLocator(
          { l1: 'pkgs/l1', l2: 'pkgs/l2' },
          npmNodes(
            ['npm:p__x', 'p__x', '1.0.0'],
            ['npm:q', 'q', '1.0.0'],
            ['npm:q@2.0.0', 'q', '2.0.0'],
            ['npm:w@1.0.0', 'w', '1.0.0'],
            ['npm:lnk', 'lnk', 'link:pkgs/l1'],
            ['npm:v@file:vendor/v1', 'v', 'file:vendor/v1'],
            ['npm:v@file:vendor/v2', 'v', 'file:vendor/v2']
          ),
          {
            'libs/outer': { v: 'npm:v@file:vendor/v1' },
            'libs/other': { v: 'npm:v@file:vendor/v2' },
          }
        );
        const resolved = order.map(([importExpr, filePath]) => [
          importExpr,
          filePath,
          locator.findDependencyTargetsFromImport(importExpr, filePath),
        ]);
        expect(resolved).toEqual(order);
      }
    }
  );

  it('should not reuse a resolution across directories with classic module resolution', async () => {
    tempFs.createFilesSync({
      'package.json': '{}',
      'tsconfig.base.json': JSON.stringify({
        compilerOptions: { moduleResolution: 'classic' },
      }),
      'shared.ts': '',
      'libs/proj/d/shared.ts': '',
    });
    const locator = await createLocator('classic', {
      root: '.',
      proj: 'libs/proj',
    });

    expect(locator.findProjectFromImport('shared', 'libs/proj/a.ts')).toBe(
      'root'
    );
    expect(locator.findProjectFromImport('shared', 'libs/proj/d/b.ts')).toBe(
      'proj'
    );
  });
});
