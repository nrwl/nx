import { TempFs } from '../../../../internal-testing-utils/temp-fs';

const tempFs = new TempFs('explicit-package-json');

import { ProjectGraphProjectNode } from '../../../../config/project-graph';
import { createFileMap } from '../../../../project-graph/file-map-utils';
import { CreateDependenciesContext } from '../../../../project-graph/plugins';
import { ProjectGraphBuilder } from '../../../../project-graph/project-graph-builder';
import { getAllFileDataInContext } from '../../../../utils/workspace-context';

import { buildExplicitPackageJsonDependencies } from './explicit-package-json-dependencies';
import { TargetProjectLocator } from './target-project-locator';

describe('explicit package json dependencies', () => {
  let ctx: CreateDependenciesContext;
  let projects: Record<string, ProjectGraphProjectNode>;

  beforeEach(async () => {
    const projectsConfigurations = {
      projects: {
        proj: {
          root: 'libs/proj',
          name: 'proj',
        },
        proj2: {
          root: 'libs/proj2',
          name: 'proj2',
        },
        proj3: {
          root: 'libs/proj3',
          name: 'proj3',
        },
        proj4: {
          root: 'libs/proj4',
          name: 'proj4',
        },
        proj5: {
          root: 'libs/proj5',
          name: 'proj5',
        },
        proj6: {
          root: 'libs/proj6',
          name: 'proj6',
        },
      },
    };

    const nxJsonConfiguration = {};

    await tempFs.createFiles({
      './node_modules/lodash/lodash.js': '',
      './node_modules/lodash/package.json': JSON.stringify({
        name: 'lodash',
        version: '4.0.0',
      }),
      './package.json': `{
            "name": "test",
            "dependencies": [],
            "devDependencies": []
          }`,
      './nx.json': JSON.stringify(nxJsonConfiguration),
      './tsconfig.base.json': JSON.stringify({}),
      './libs/proj2/package.json': JSON.stringify({ name: 'proj2' }),
      './libs/proj3/package.json': JSON.stringify({
        name: 'proj3',
        dependencies: {
          lodash: '3.0.0',
          proj4: '2.0.0', // references the local source version in the workspace
        },
      }),
      './libs/proj4/index.js': '',
      './libs/proj4/package.json': JSON.stringify({
        name: 'proj4',
        version: '2.0.0', // the source version in the workspace
      }),
      './libs/proj5/index.js': '',
      './libs/proj5/package.json': JSON.stringify({
        name: 'proj5',
        version: '1.1.0', // the source version in the workspace
      }),
      './libs/proj6/index.js': '',
      './libs/proj6/package.json': JSON.stringify({
        name: 'proj6',
        version: '1.1.0', // the source version in the workspace
      }),
      './libs/proj3/node_modules/lodash/index.js': '',
      './libs/proj3/node_modules/lodash/package.json': JSON.stringify({
        name: 'lodash',
        version: '3.0.0',
      }),
      './libs/proj/node_modules/proj4/index.js': '',
      './libs/proj/node_modules/proj4/package.json': JSON.stringify({
        name: 'proj4',
        version: '1.0.0',
      }),
      './libs/proj/package.json': JSON.stringify({
        dependencies: {
          proj2: '*',
          proj4: '1.0.0', // references an installed older version from package manager
          proj5: '^1.0.0',
          proj6: 'file:../proj6',
          lodash: '4.0.0',
        },
        devDependencies: { proj3: '*' },
      }),
    });

    projects = {
      proj: {
        name: 'proj',
        type: 'lib',
        data: {
          root: 'libs/proj',
          metadata: {
            js: {
              packageName: 'proj',
              packageExports: undefined,
              isInPackageManagerWorkspaces: true,
            },
          },
        },
      },
      proj2: {
        name: 'proj2',
        type: 'lib',
        data: {
          root: 'libs/proj2',
          metadata: {
            js: {
              packageName: 'proj2',
              packageExports: undefined,
              isInPackageManagerWorkspaces: true,
            },
          },
        },
      },
      proj3: {
        name: 'proj3',
        type: 'lib',
        data: {
          root: 'libs/proj3',
          metadata: {
            js: {
              packageName: 'proj3',
              packageExports: undefined,
              isInPackageManagerWorkspaces: true,
            },
          },
        },
      },
      proj4: {
        name: 'proj4',
        type: 'lib',
        data: {
          root: 'libs/proj4',
          metadata: {
            js: {
              packageName: 'proj4',
              packageVersion: '2.0.0',
              packageExports: undefined,
              isInPackageManagerWorkspaces: true,
            },
          },
        },
      },
      proj5: {
        name: 'proj5',
        type: 'lib',
        data: {
          root: 'libs/proj5',
          metadata: {
            js: {
              packageName: 'proj5',
              packageVersion: '1.1.0',
              packageExports: undefined,
              isInPackageManagerWorkspaces: true,
            },
          },
        },
      },
      proj6: {
        name: 'proj6',
        type: 'lib',
        data: {
          root: 'libs/proj6',
          metadata: {
            js: {
              packageName: 'proj6',
              packageVersion: '1.1.0',
              packageExports: undefined,
              isInPackageManagerWorkspaces: true,
            },
          },
        },
      },
    };

    const fileMap = createFileMap(
      projectsConfigurations as any,
      await getAllFileDataInContext(tempFs.tempDir)
    ).fileMap;

    const builder = new ProjectGraphBuilder(undefined, fileMap.projectFileMap);
    Object.values(projects).forEach((p) => {
      builder.addNode(p);
    });
    builder.addExternalNode({
      type: 'npm',
      name: 'npm:lodash',
      data: {
        version: '4.0.0',
        packageName: 'lodash',
      },
    });
    builder.addExternalNode({
      type: 'npm',
      name: 'npm:proj4',
      data: {
        version: '1.0.0',
        packageName: 'proj4',
      },
    });
    builder.addExternalNode({
      type: 'npm',
      name: 'npm:lodash@3.0.0',
      data: {
        version: '3.0.0',
        packageName: 'lodash',
      },
    });

    ctx = {
      fileMap: fileMap,
      externalNodes: builder.getUpdatedProjectGraph().externalNodes,
      projects: projectsConfigurations.projects,
      nxJsonConfiguration,
      filesToProcess: fileMap,
      workspaceRoot: tempFs.tempDir,
    };
  });

  afterAll(() => {
    tempFs.cleanup();
  });

  it(`should add dependencies with mixed versions for projects based on deps in package.json and populate the cache`, async () => {
    const npmResolutionCache = new Map();
    const targetProjectLocator = new TargetProjectLocator(
      projects,
      ctx.externalNodes,
      npmResolutionCache
    );

    const res = buildExplicitPackageJsonDependencies(ctx, targetProjectLocator);
    expect(res).toEqual(
      expect.arrayContaining([
        {
          source: 'proj',
          target: 'proj3',
          sourceFile: 'libs/proj/package.json',
          type: 'static',
        },
        {
          source: 'proj',
          target: 'proj2',
          sourceFile: 'libs/proj/package.json',
          type: 'static',
        },
        {
          sourceFile: 'libs/proj/package.json',
          source: 'proj',
          target: 'npm:lodash',
          type: 'static',
        },
        {
          sourceFile: 'libs/proj3/package.json',
          source: 'proj3',
          target: 'npm:lodash@3.0.0',
          type: 'static',
        },
      ])
    );
    expect(npmResolutionCache).toEqual(
      new Map([
        ['proj4\0libs/proj', 'npm:proj4'],
        ['lodash\0libs/proj', 'npm:lodash'],
        ['lodash\0libs/proj3', 'npm:lodash@3.0.0'],
      ])
    );
  });

  it('should record package.json files with a dependency that resolves to nothing', async () => {
    await tempFs.createFiles({
      './libs/proj5/package.json': JSON.stringify({
        name: 'proj5',
        version: '1.0.0',
        dependencies: { 'not-installed': '1.0.0' },
      }),
    });
    const targetProjectLocator = new TargetProjectLocator(
      projects,
      ctx.externalNodes,
      new Map()
    );
    const unresolvedFiles = new Set<string>();

    buildExplicitPackageJsonDependencies(
      ctx,
      targetProjectLocator,
      unresolvedFiles
    );

    expect([...unresolvedFiles]).toEqual(['libs/proj5/package.json']);
  });

  it(`should preferentially resolve external projects found in the npmResolutionCache`, async () => {
    const npmResolutionCache = new Map();
    const targetProjectLocator = new TargetProjectLocator(
      projects,
      ctx.externalNodes,
      npmResolutionCache
    );

    // Add an alternate version of lodash to the cache
    npmResolutionCache.set('lodash\0libs/proj', 'npm:lodash@999.9.9');
    npmResolutionCache.set('lodash\0libs/proj3', 'npm:lodash@999.9.9');

    const res = buildExplicitPackageJsonDependencies(ctx, targetProjectLocator);
    expect(res).toContainEqual({
      sourceFile: 'libs/proj/package.json',
      source: 'proj',
      // Preferred the cached version of lodash, instead of 4.0.0 resolved from tempFs node_modules
      target: 'npm:lodash@999.9.9',
      type: 'static',
    });
    expect(res).toContainEqual({
      sourceFile: 'libs/proj3/package.json',
      source: 'proj3',
      // Preferred the cached version of lodash, instead of 3.0.0 resolved from tempFs node_modules
      target: 'npm:lodash@999.9.9',
      type: 'static',
    });
  });

  it('should add correct npm dependencies for projects that use an older installed version of a package that exists in the workspace', async () => {
    const npmResolutionCache = new Map();
    const targetProjectLocator = new TargetProjectLocator(
      projects,
      ctx.externalNodes,
      npmResolutionCache
    );

    const res = buildExplicitPackageJsonDependencies(ctx, targetProjectLocator);
    expect(res).toEqual(
      expect.arrayContaining([
        {
          source: 'proj',
          sourceFile: 'libs/proj/package.json',
          target: 'npm:proj4', // correctly resolves to the npm package of the project rather than the workspace project
          type: 'static',
        },
      ])
    );
  });

  it('should add correct workspace dependencies for projects that use a range for packages which exist in the workspace', async () => {
    const npmResolutionCache = new Map();
    const targetProjectLocator = new TargetProjectLocator(
      projects,
      ctx.externalNodes,
      npmResolutionCache
    );

    const res = buildExplicitPackageJsonDependencies(ctx, targetProjectLocator);
    expect(res).toEqual(
      expect.arrayContaining([
        {
          source: 'proj',
          sourceFile: 'libs/proj/package.json',
          target: 'proj5', // correctly resolves to the npm package of the project rather than the workspace project
          type: 'static',
        },
      ])
    );
  });

  it('should add correct workspace dependencies for projects that use a file reference of a package that exists in the workspace', async () => {
    const npmResolutionCache = new Map();
    const targetProjectLocator = new TargetProjectLocator(
      projects,
      ctx.externalNodes,
      npmResolutionCache
    );

    const res = buildExplicitPackageJsonDependencies(ctx, targetProjectLocator);
    expect(res).toEqual(
      expect.arrayContaining([
        {
          source: 'proj',
          sourceFile: 'libs/proj/package.json',
          target: 'proj6', // correctly resolves to the npm package of the project rather than the workspace project
          type: 'static',
        },
      ])
    );
  });

  it('should add dependencies from the root package.json of a project rooted at "."', async () => {
    const rootTempFs = new TempFs('explicit-package-json-root');
    const rootProjectsConfigurations = {
      projects: {
        'root-package': { root: '.', name: 'root-package' },
        'child-package': {
          root: 'packages/child-package',
          name: 'child-package',
        },
      },
    };

    await rootTempFs.createFiles({
      './nx.json': JSON.stringify({}),
      './tsconfig.base.json': JSON.stringify({}),
      './package.json': JSON.stringify({
        name: 'root-package',
        dependencies: { 'child-package': 'file:packages/child-package' },
      }),
      './packages/child-package/package.json': JSON.stringify({
        name: 'child-package',
        version: '1.0.0',
      }),
    });

    const rootProjects = {
      'root-package': {
        name: 'root-package',
        type: 'lib',
        data: {
          root: '.',
          metadata: {
            js: {
              packageName: 'root-package',
              packageExports: undefined,
              isInPackageManagerWorkspaces: true,
            },
          },
        },
      },
      'child-package': {
        name: 'child-package',
        type: 'lib',
        data: {
          root: 'packages/child-package',
          metadata: {
            js: {
              packageName: 'child-package',
              packageExports: undefined,
              isInPackageManagerWorkspaces: true,
            },
          },
        },
      },
    };

    const rootFileMap = createFileMap(
      rootProjectsConfigurations as any,
      await getAllFileDataInContext(rootTempFs.tempDir)
    ).fileMap;

    const builder = new ProjectGraphBuilder(
      undefined,
      rootFileMap.projectFileMap
    );
    Object.values(rootProjects).forEach((p) => {
      builder.addNode(p as any);
    });

    const rootCtx = {
      fileMap: rootFileMap,
      externalNodes: builder.getUpdatedProjectGraph().externalNodes,
      projects: rootProjectsConfigurations.projects,
      nxJsonConfiguration: {},
      filesToProcess: rootFileMap,
      workspaceRoot: rootTempFs.tempDir,
    } as any;

    const targetProjectLocator = new TargetProjectLocator(
      rootProjects as any,
      rootCtx.externalNodes,
      new Map()
    );

    const res = buildExplicitPackageJsonDependencies(
      rootCtx,
      targetProjectLocator
    );

    expect(res).toContainEqual({
      source: 'root-package',
      target: 'child-package',
      sourceFile: 'package.json',
      type: 'static',
    });

    rootTempFs.cleanup();
  });

  it('should add workspace dependencies declared through a catalog', async () => {
    const catalogTempFs = new TempFs('explicit-package-json-catalog');
    try {
      const catalogProjectsConfigurations = {
        projects: {
          'lib-a': { root: 'libs/lib-a', name: 'lib-a' },
          'lib-b': { root: 'libs/lib-b', name: 'lib-b' },
          'lib-c': { root: 'libs/lib-c', name: 'lib-c' },
          'lib-d': { root: 'libs/lib-d', name: 'lib-d' },
        },
      };

      await catalogTempFs.createFiles({
        './nx.json': JSON.stringify({}),
        './package.json': JSON.stringify({ name: 'root' }),
        './pnpm-lock.yaml': '',
        './pnpm-workspace.yaml': [
          'packages:',
          "  - 'libs/*'",
          'catalog:',
          "  '@repro/lib-a': 'workspace:*'",
          "  '@repro/lib-c': 'file:libs/lib-c'",
        ].join('\n'),
        './libs/lib-a/package.json': JSON.stringify({ name: '@repro/lib-a' }),
        './libs/lib-b/package.json': JSON.stringify({
          name: '@repro/lib-b',
          dependencies: {
            // Not in the catalog. Listed first to check that later dependencies still resolve
            '@repro/lib-d': 'catalog:',
            '@repro/lib-a': 'catalog:',
            '@repro/lib-c': 'catalog:',
          },
        }),
        './libs/lib-c/package.json': JSON.stringify({ name: '@repro/lib-c' }),
        './libs/lib-d/package.json': JSON.stringify({ name: '@repro/lib-d' }),
      });

      const catalogProjects: Record<string, ProjectGraphProjectNode> = {};
      for (const [name, { root }] of Object.entries(
        catalogProjectsConfigurations.projects
      )) {
        catalogProjects[name] = {
          name,
          type: 'lib',
          data: {
            root,
            metadata: {
              js: {
                packageName: `@repro/${name}`,
                isInPackageManagerWorkspaces: true,
              },
            },
          },
        };
      }

      const catalogFileMap = createFileMap(
        catalogProjectsConfigurations as any,
        await getAllFileDataInContext(catalogTempFs.tempDir)
      ).fileMap;

      const res = buildExplicitPackageJsonDependencies(
        {
          fileMap: catalogFileMap,
          externalNodes: {},
          projects: catalogProjectsConfigurations.projects,
          nxJsonConfiguration: {},
          filesToProcess: catalogFileMap,
          workspaceRoot: catalogTempFs.tempDir,
        },
        new TargetProjectLocator(catalogProjects, {}, new Map())
      );

      expect(res).toEqual([
        {
          source: 'lib-b',
          target: 'lib-a',
          sourceFile: 'libs/lib-b/package.json',
          type: 'static',
        },
        {
          source: 'lib-b',
          target: 'lib-c',
          sourceFile: 'libs/lib-b/package.json',
          type: 'static',
        },
      ]);
    } finally {
      catalogTempFs.cleanup();
    }
  });
});
