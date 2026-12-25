import '../../../../internal-testing-utils/mock-fs';

import { vol } from 'memfs';
import { dirname, join } from 'node:path';
import {
  ProjectGraphExternalNode,
  ProjectGraphProjectNode,
} from '../../../../config/project-graph';
import {
  TargetProjectLocator,
  isBuiltinModuleImport,
} from './target-project-locator';

import { builtinModules } from 'node:module';
import { resolveRelativeToDir } from '../../utils/resolve-relative-to-dir';

const mockedWorkspaceRoot = vi.hoisted(() => ({ path: '/root' }));
vi.mock('nx/src/utils/workspace-root', () => ({
  get workspaceRoot() {
    return mockedWorkspaceRoot.path;
  },
}));

vi.mock('nx/src/plugins/js/utils/resolve-relative-to-dir', () => ({
  resolveRelativeToDir: vi.fn().mockImplementation((pathOrPackage) => {
    // We intentionally don't want to find this package on disk to test fallback behavior
    if (pathOrPackage.startsWith('@nx/nx-win32-x64-msvc')) {
      return null;
    }
    if (/^@?exports-only/.test(pathOrPackage)) {
      return null;
    }
    // We intentionally don't allow access to the package.json (emulating package exports)
    // return the dist/cjs/package.json file to emulate node's behavior for multi module format packages
    if (pathOrPackage === 'minimatch/package.json') {
      return null;
    }
    if (pathOrPackage === 'minimatch') {
      return '/root/node_modules/minimatch/dist/cjs/package.json';
    }
    if (pathOrPackage === '@json2csv/plainjs/package.json') {
      return '/root/node_modules/@json2csv/plainjs/dist/cjs/package.json';
    }
    // Resolve package.json to the nested module-format stub used by this test.
    if (pathOrPackage === '@rerouted/pkg/package.json') {
      return '/root/node_modules/@rerouted/pkg/dist/cjs/package.json';
    }
    // exports omit ./package.json. The resolved entry sits below a nested manifest.
    if (
      pathOrPackage === '@hidden-exports/pkg/package.json' ||
      pathOrPackage === 'hidden-exports-pkg/package.json'
    ) {
      return null;
    }
    if (pathOrPackage === '@hidden-exports/pkg') {
      return '/root/node_modules/@hidden-exports/pkg/internal/entry/index.cjs';
    }
    if (pathOrPackage === 'hidden-exports-pkg') {
      return '/root/node_modules/hidden-exports-pkg/internal/entry/index.cjs';
    }
    // Same shape, but the resolved entry is not under node_modules/<name>/.
    if (pathOrPackage === '@hidden-exports/linked/package.json') {
      return null;
    }
    if (pathOrPackage === '@hidden-exports/linked') {
      return '/opt/packages/@hidden-exports/linked/internal/entry/index.cjs';
    }
    return join(
      '/root',
      'node_modules',
      pathOrPackage,
      pathOrPackage.endsWith('package.json') ? '' : 'package.json'
    );
  }),
}));

describe('TargetProjectLocator', () => {
  describe('findTargetProjectWithImport', () => {
    let projects: Record<string, ProjectGraphProjectNode>;
    let npmProjects: Record<string, ProjectGraphExternalNode>;
    let fsJson: Record<string, string>;
    let targetProjectLocator: TargetProjectLocator;

    beforeEach(() => {
      const nxJson = {
        npmScope: 'proj',
      };
      const tsConfig = {
        compilerOptions: {
          baseUrl: '.',
          resolveJsonModule: true,
          paths: {
            '@proj/proj': ['libs/proj'],
            '@proj/my-second-proj': ['libs/proj2'],
            '@proj/my-second-proj/*': ['libs/proj2/*'],
            '@proj/project-3': ['libs/proj3a'],
            '@proj/proj4ab': ['libs/proj4ab'],
            '@proj/proj5': ['./libs/proj5/*'],
            '@proj/proj6': ['../root/libs/proj6/*'],
            '@proj/proj7': ['/libs/proj7/*'],
            '@proj/proj123': ['libs/proj123'],
            '@proj/proj123/*': ['libs/proj123/*'],
            '@proj/proj1234': ['libs/proj1234'],
            '@proj/proj1234/*': ['libs/proj1234/*'],
            '@proj/proj1234-child': ['libs/proj1234-child'],
            '@proj/proj1234-child/*': ['libs/proj1234-child/*'],
            '#hash-path': ['libs/hash-project/src/index.ts'],
            'parent-path/*': ['libs/parent-path/*'],
            '@proj/feature-*': ['libs/features/*'],
            '@proj/*/utils': ['libs/scope/*/utils'],
            '@proj/*-util': ['libs/utils/*'],
            '@configdir/*': ['${configDir}/src/*'],
          },
        },
      };
      fsJson = {
        './nx.json': JSON.stringify(nxJson),
        './tsconfig.base.json': JSON.stringify(tsConfig),
        './node_modules/@ng/core/package.json': JSON.stringify({
          name: '@ng/core',
          version: '1.0.0',
        }),
        './node_modules/npm-package/package.json': JSON.stringify({
          name: 'npm-package',
          version: '1.0.0',
        }),
        './node_modules/@proj/proj123-base/package.json': JSON.stringify({
          name: '@proj/proj123-base',
          version: '1.0.0',
        }),
        './node_modules/lodash/package.json': JSON.stringify({
          name: 'lodash',
          version: '3.0.0',
        }),
        './node_modules/lodash-4/package.json': JSON.stringify({
          name: 'lodash',
          version: '4.0.0',
        }),
      };
      vol.fromJSON(fsJson, '/root');
      projects = {
        rootProj: {
          name: 'rootProj',
          type: 'lib',
          data: {
            root: '.',
          },
        },
        proj3a: {
          name: 'proj3a',
          type: 'lib',
          data: {
            root: 'libs/proj3a',
          },
        },
        proj2: {
          name: 'proj2',
          type: 'lib',
          data: {
            root: 'libs/proj2',
          },
        },
        proj: {
          name: 'proj',
          type: 'lib',
          data: {
            root: 'libs/proj',
          },
        },
        proj1234: {
          name: 'proj1234',
          type: 'lib',
          data: {
            root: 'libs/proj1234',
          },
        },
        proj123: {
          name: 'proj123',
          type: 'lib',
          data: {
            root: 'libs/proj123',
          },
        },
        proj4ab: {
          name: 'proj4ab',
          type: 'lib',
          data: {
            root: 'libs/proj4ab',
          },
        },
        proj5: {
          name: 'proj5',
          type: 'lib',
          data: {
            root: 'libs/proj5',
          },
        },
        proj6: {
          name: 'proj6',
          type: 'lib',
          data: {
            root: 'libs/proj6',
          },
        },
        proj7: {
          name: 'proj7',
          type: 'lib',
          data: {
            root: 'libs/proj7',
          },
        },
        'proj1234-child': {
          name: 'proj1234-child',
          type: 'lib',
          data: {
            root: 'libs/proj1234-child',
          },
        },
        'hash-project': {
          name: 'hash-project',
          type: 'lib',
          data: {
            root: 'libs/hash-project',
          },
        },
        'parent-project': {
          name: 'parent-project',
          type: 'lib',
          data: {
            root: 'libs/parent-path',
          },
        },
        'child-project': {
          name: 'child-project',
          type: 'lib',
          data: {
            root: 'libs/parent-path/child-path',
          },
        },
        'parent-pm-workspaces': {
          name: 'parent-pm-workspaces',
          type: 'lib',
          data: { root: 'packages/parent-pm-workspaces' },
        },
        'child-pm-workspaces': {
          name: 'child-pm-workspaces',
          type: 'lib',
          data: {
            root: 'packages/child-pm-workspaces',
            metadata: {
              js: {
                packageName: '@proj/child-pm-workspaces',
                packageExports: undefined,
                isInPackageManagerWorkspaces: true,
                packageMain: 'index.ts',
              },
            },
          },
        },
        users: {
          name: 'users',
          type: 'lib',
          data: {
            root: 'libs/features/users',
          },
        },
        admin: {
          name: 'admin',
          type: 'lib',
          data: {
            root: 'libs/scope/admin',
          },
        },
        'file-system': {
          name: 'file-system',
          type: 'lib',
          data: {
            root: 'libs/utils/file-system',
          },
        },
      };
      npmProjects = {
        'npm:@ng/core': {
          name: 'npm:@ng/core',
          type: 'npm',
          data: {
            version: '1.0.0',
            packageName: '@ng/core',
          },
        },
        'npm:@ng/common': {
          name: 'npm:@ng/common',
          type: 'npm',
          data: {
            version: '1.0.0',
            packageName: '@ng/common',
          },
        },
        'npm:npm-package': {
          name: 'npm:npm-package',
          type: 'npm',
          data: {
            version: '1.0.0',
            packageName: 'npm-package',
          },
        },
        'npm:@proj/my-second-proj': {
          name: 'npm:@proj/my-second-proj',
          type: 'npm',
          data: {
            version: '1.0.0',
            packageName: '@proj/my-second-proj',
          },
        },
        'npm:@proj/proj5': {
          name: 'npm:@proj/proj5',
          type: 'npm',
          data: {
            version: '1.0.0',
            packageName: '@proj/proj5',
          },
        },
        'npm:@proj/proj6': {
          name: 'npm:@proj/proj6',
          type: 'npm',
          data: {
            version: '1.0.0',
            packageName: '@proj/proj6',
          },
        },
        'npm:@proj/proj7': {
          name: 'npm:@proj/proj7',
          type: 'npm',
          data: {
            version: '1.0.0',
            packageName: '@proj/proj7',
          },
        },
        'npm:@proj/proj123-base': {
          name: 'npm:@proj/proj123-base',
          type: 'npm',
          data: {
            version: '1.0.0',
            packageName: '@proj/proj123-base',
          },
        },
        'npm:lodash': {
          name: 'npm:lodash',
          type: 'npm',
          data: {
            version: '3.0.0',
            packageName: 'lodash',
          },
        },
        'npm:lodash@4.0.0': {
          name: 'npm:lodash@4.0.0',
          type: 'npm',
          data: {
            version: '4.0.0',
            packageName: 'lodash',
          },
        },
        'npm:lodash-4': {
          name: 'npm:lodash-4',
          type: 'npm',
          data: {
            packageName: 'lodash-4',
            version: 'npm:lodash@4.0.0',
          },
        },
      };

      targetProjectLocator = new TargetProjectLocator(projects, npmProjects);
    });

    it('should be able to resolve a module by using relative paths', () => {
      const res1 = targetProjectLocator.findProjectFromImport(
        './class.ts',
        'libs/proj/index.ts'
      );
      const res2 = targetProjectLocator.findProjectFromImport(
        '../index.ts',
        'libs/proj/src/index.ts'
      );
      const res3 = targetProjectLocator.findProjectFromImport(
        '../proj/../proj2/index.ts',
        'libs/proj/index.ts'
      );
      const res4 = targetProjectLocator.findProjectFromImport(
        '../proj/../index.ts',
        'libs/proj/src/index.ts'
      );
      const res5 = targetProjectLocator.findProjectFromImport(
        '../../../index.ts',
        'libs/proj/src/index.ts'
      );

      expect(res1).toEqual('proj');
      expect(res2).toEqual('proj');
      expect(res3).toEqual('proj2');
      expect(res4).toEqual('proj');
      expect(res5).toEqual('rootProj');
    });

    it('should be able to resolve a module by using relative paths within a nested project', () => {
      // Test resolving "./" import from child-project (nested 1 level under parent-project)
      const res1 = targetProjectLocator.findProjectFromImport(
        './index.ts',
        'libs/parent-path/child-path/src/index.ts'
      );
      expect(res1).toEqual('child-project');

      // Test resolving "../" import from child-project back to parent-project
      const res2 = targetProjectLocator.findProjectFromImport(
        '../index.ts',
        'libs/parent-path/child-path/index.ts'
      );
      expect(res2).toEqual('parent-project');

      // Test resolving "./" import within the same nested project
      const res3 = targetProjectLocator.findProjectFromImport(
        './utils.ts',
        'libs/parent-path/child-path/index.ts'
      );
      expect(res3).toEqual('child-project');

      // Test resolving "./" import within the same nested project
      const res4 = targetProjectLocator.findProjectFromImport(
        './',
        'libs/parent-path/child-path/module.ts'
      );
      expect(res4).toEqual('child-project');
    });

    it('should be able to resolve a module by using tsConfig paths', () => {
      const proj2 = targetProjectLocator.findProjectFromImport(
        '@proj/my-second-proj',
        'libs/proj1/index.ts'
      );
      // const proj3a = targetProjectLocator.findProjectWithImport(
      //   '@proj/project-3',
      //   'libs/proj1/index.ts'
      // );

      expect(proj2).toEqual('proj2');
      // expect(proj3a).toEqual('proj3a');
    });

    it('should be able to resolve nested files using tsConfig paths', () => {
      const proj2deep = targetProjectLocator.findProjectFromImport(
        '@proj/my-second-proj/deep',
        'libs/proj1/index.ts'
      );

      expect(proj2deep).toEqual('proj2');
    });

    it('should be able to resolve nested files using tsConfig paths when having a root tsconfig.json instead of tsconfig.base.json', () => {
      fsJson['./tsconfig.json'] = fsJson['./tsconfig.base.json'];
      delete fsJson['./tsconfig.base.json'];

      const proj2deep = targetProjectLocator.findProjectFromImport(
        '@proj/my-second-proj/deep',
        'libs/proj1/index.ts'
      );

      expect(proj2deep).toEqual('proj2');
    });

    it('should resolve `${configDir}` path aliases relative to the importing project (as tsc does)', () => {
      // importer in a nested project resolves to that project, not the root project
      const fromNested = targetProjectLocator.findProjectFromImport(
        '@configdir/foo',
        'libs/proj/src/index.ts'
      );
      expect(fromNested).toEqual('proj');

      // importer in a deeply nested project resolves to the nested project
      const fromChild = targetProjectLocator.findProjectFromImport(
        '@configdir/foo',
        'libs/parent-path/child-path/src/index.ts'
      );
      expect(fromChild).toEqual('child-project');

      // importer in the root project resolves to the root project
      const fromRoot = targetProjectLocator.findProjectFromImport(
        '@configdir/foo',
        'index.ts'
      );
      expect(fromRoot).toEqual('rootProj');
    });

    it('should be able to resolve nested files using tsConfig paths that have similar names', () => {
      const proj = targetProjectLocator.findProjectFromImport(
        '@proj/proj123/deep',
        ''
      );
      expect(proj).toEqual('proj123');

      const childProj = targetProjectLocator.findProjectFromImport(
        '@proj/proj1234-child/deep',
        ''
      );
      expect(childProj).toEqual('proj1234-child');

      const parentProj = targetProjectLocator.findProjectFromImport(
        '@proj/proj1234/deep',
        ''
      );
      expect(parentProj).toEqual('proj1234');
    });

    it('should be able to locate npm dependencies', () => {
      const result1 = targetProjectLocator.findProjectFromImport(
        '@ng/core',
        'libs/proj1/index.ts'
      );
      const result2 = targetProjectLocator.findProjectFromImport(
        'npm-package',
        'libs/proj1/index.ts'
      );

      expect(result1).toEqual('npm:@ng/core');
      expect(result2).toEqual('npm:npm-package');
    });

    it('should be able to resolve wildcard paths', () => {
      // 'parent-path/*': ['libs/parent-path/*'] => 'libs/parent-path/child-path'
      const childProject = targetProjectLocator.findProjectFromImport(
        'parent-path/child-path',
        'libs/proj1/index.ts'
      );
      expect(childProject).toEqual('child-project');

      // '@proj/feature-*': ['libs/features/*'] => 'libs/features/users'
      const usersProject = targetProjectLocator.findProjectFromImport(
        '@proj/feature-users',
        'libs/proj1/index.ts'
      );
      expect(usersProject).toEqual('users');

      // '@proj/*/utils': ['libs/scope/*/utils'] => 'libs/scope/admin/utils'
      const adminProject = targetProjectLocator.findProjectFromImport(
        '@proj/admin/utils',
        'libs/proj1/index.ts'
      );
      expect(adminProject).toEqual('admin');

      // '@proj/*-util': ['libs/utils/*'] => 'libs/utils/file-system'
      const fileSystemProject = targetProjectLocator.findProjectFromImport(
        '@proj/file-system-util',
        'libs/proj1/index.ts'
      );
      expect(fileSystemProject).toEqual('file-system');
    });

    it('should be able to resolve paths that start with a #', () => {
      const proj = targetProjectLocator.findProjectFromImport(
        '#hash-path',
        'libs/proj1/index.ts'
      );

      expect(proj).toEqual('hash-project');
    });

    it('should be able to resolve a modules when npm packages exist', () => {
      const proj5 = targetProjectLocator.findProjectFromImport(
        '@proj/proj5',
        'libs/proj1/index.ts'
      );
      // const proj6 = targetProjectLocator.findProjectWithImport(
      //   '@proj/proj6',
      //   'libs/proj1/index.ts'
      // );
      // const proj7 = targetProjectLocator.findProjectWithImport(
      //   '@proj/proj7',
      //   'libs/proj1/index.ts'
      // );

      expect(proj5).toEqual('proj5');
      // expect(proj6).toEqual('proj6');
      // expect(proj7).toEqual('proj7');
    });

    it('should be able to resolve paths that have similar names', () => {
      const proj = targetProjectLocator.findProjectFromImport(
        '@proj/proj123',
        ''
      );
      expect(proj).toEqual('proj123');

      const childProj = targetProjectLocator.findProjectFromImport(
        '@proj/proj1234-child',
        ''
      );
      expect(childProj).toEqual('proj1234-child');

      const parentProj = targetProjectLocator.findProjectFromImport(
        '@proj/proj1234',
        ''
      );
      expect(parentProj).toEqual('proj1234');
    });

    it('should be able to resolve npm projects', () => {
      const similarImportFromNpm = targetProjectLocator.findProjectFromImport(
        '@proj/proj123-base',
        'libs/proj/index.ts'
      );
      expect(similarImportFromNpm).toEqual('npm:@proj/proj123-base');

      const similarDeepImportFromNpm =
        targetProjectLocator.findProjectFromImport(
          '@proj/proj123-base/deep',
          'libs/proj/index.ts'
        );
      expect(similarDeepImportFromNpm).toEqual('npm:@proj/proj123-base');
    });

    // TODO(meeroslav): This should fail if path is missing in tsconfig,
    // but passes because of implicit check for project's prefix
    it('should be able to resolve packages using project prefix', () => {
      const proj5 = targetProjectLocator.findProjectFromImport(
        '@proj/proj5',
        'libs/proj/index.ts'
      );
      expect(proj5).toEqual('proj5');
    });

    it('should prefer alias nodes when canonical package nodes also exist', () => {
      const lodash = targetProjectLocator.findProjectFromImport(
        'lodash',
        'libs/proj/index.ts'
      );
      expect(lodash).toEqual('npm:lodash');

      const lodash4 = targetProjectLocator.findProjectFromImport(
        'lodash-4',
        'libs/proj/index.ts'
      );
      expect(lodash4).toEqual('npm:lodash-4');
    });

    it('should resolve local packages linked using package manager workspaces', () => {
      const targetProjectLocator = new TargetProjectLocator(
        projects,
        npmProjects
      );
      const result = targetProjectLocator.findProjectFromImport(
        '@proj/child-pm-workspaces',
        'packages/parent-pm-workspaces/index.ts'
      );

      expect(result).toEqual('child-pm-workspaces');
    });

    it('should convert relative file paths to absolute paths before TypeScript module resolution', async () => {
      const typescriptModule =
        await import('nx/src/plugins/js/utils/typescript');
      const resolveModuleByImportSpy = vi
        .spyOn(typescriptModule, 'resolveModuleByImport')
        .mockReturnValue('/root/libs/proj/some-module.ts');

      // Create a simple locator to test TypeScript resolution path
      const simpleProjects: Record<string, ProjectGraphProjectNode> = {
        proj: {
          name: 'proj',
          type: 'lib',
          data: { root: 'libs/proj' },
        },
      };

      const testLocator = new TargetProjectLocator(
        simpleProjects,
        {},
        new Map()
      );

      // Test with a relative path - the method should convert it to absolute
      // We use a unique package name that won't be found via npm resolution
      (testLocator as any).resolveImportWithTypescript(
        'package-that-is-installed-in-workspace-root',
        'libs/proj/index.ts'
      );

      // Verify that resolveModuleByImport was called with an absolute path
      // We only care that the second parameter (filePath) was converted to absolute
      expect(resolveModuleByImportSpy).toHaveBeenCalled();
      const [[importExpr, filePath]] = resolveModuleByImportSpy.mock.calls;
      expect(importExpr).toBe('package-that-is-installed-in-workspace-root');
      expect(filePath).toBe('/root/libs/proj/index.ts'); // relative path should be converted to absolute

      resolveModuleByImportSpy.mockRestore();
    });

    it('should keep absolute file paths as-is for TypeScript module resolution', async () => {
      const typescriptModule =
        await import('nx/src/plugins/js/utils/typescript');
      const resolveModuleByImportSpy = vi
        .spyOn(typescriptModule, 'resolveModuleByImport')
        .mockReturnValue('/root/libs/proj/some-module.ts');

      const simpleProjects: Record<string, ProjectGraphProjectNode> = {
        proj: {
          name: 'proj',
          type: 'lib',
          data: { root: 'libs/proj' },
        },
      };

      const testLocator = new TargetProjectLocator(
        simpleProjects,
        {},
        new Map()
      );

      // Test with an absolute path - it should remain absolute
      (testLocator as any).resolveImportWithTypescript(
        'package-that-is-installed-in-workspace-root',
        '/root/libs/proj/index.ts'
      );

      // Verify that resolveModuleByImport was called with the same absolute path
      // We only care that the second parameter (filePath) remained absolute
      expect(resolveModuleByImportSpy).toHaveBeenCalled();
      const [[importExpr, filePath]] = resolveModuleByImportSpy.mock.calls;
      expect(importExpr).toBe('package-that-is-installed-in-workspace-root');
      expect(filePath).toBe('/root/libs/proj/index.ts');

      resolveModuleByImportSpy.mockRestore();
    });

    it('should resolve an import once with TypeScript for files that resolve it alike', async () => {
      const typescriptModule =
        await import('nx/src/plugins/js/utils/typescript');
      const resolveModuleByImportSpy = vi
        .spyOn(typescriptModule, 'resolveModuleByImport')
        .mockReturnValue('/root/libs/proj/some-module.ts');

      const simpleProjects: Record<string, ProjectGraphProjectNode> = {
        proj: {
          name: 'proj',
          type: 'lib',
          data: { root: 'libs/proj' },
        },
      };

      const testLocator = new TargetProjectLocator(
        simpleProjects,
        {},
        new Map()
      );

      for (const file of ['libs/proj/a.ts', 'libs/proj/nested/b.ts']) {
        (testLocator as any).resolveImportWithTypescript(
          'package-that-is-installed-in-workspace-root',
          file
        );
      }

      expect(resolveModuleByImportSpy).toHaveBeenCalledTimes(1);

      resolveModuleByImportSpy.mockRestore();
    });
  });

  describe('findTargetProjectWithImport (without tsconfig.json)', () => {
    let projects: Record<string, ProjectGraphProjectNode>;
    let npmProjects: Record<string, ProjectGraphExternalNode>;
    let fsJson: Record<string, string>;
    let targetProjectLocator: TargetProjectLocator;

    beforeEach(() => {
      const projectsConfigurations = {
        projects: {
          proj1: {},
        },
      };
      const nxJson = {
        npmScope: 'proj',
      };
      fsJson = {
        './workspace.json': JSON.stringify(projectsConfigurations),
        './nx.json': JSON.stringify(nxJson),
        './libs/proj/index.ts': `import {a} from '@proj/my-second-proj';
                                  import('@proj/project-3');
                                  const a = { loadChildren: '@proj/proj4ab#a' };
          `,
        './libs/proj2/index.ts': `export const a = 2;`,
        './libs/proj2/deep/index.ts': `export const a = 22;`,
        './libs/proj3a/index.ts': `export const a = 3;`,
        './libs/proj4ab/index.ts': `export const a = 4;`,
        './libs/proj5/index.ts': `export const a = 5;`,
        './libs/proj6/index.ts': `export const a = 6;`,
        './libs/proj7/index.ts': `export const a = 7;`,
        './libs/proj123/index.ts': 'export const a = 123',
        './libs/proj1234/index.ts': 'export const a = 1234',
        './libs/proj1234-child/index.ts': 'export const a = 12345',
        './node_modules/@proj/proj123-base/package.json': JSON.stringify({
          name: '@proj/proj123-base',
          version: '1.0.0',
        }),
        './node_modules/@ng/core/package.json': JSON.stringify({
          name: '@ng/core',
          version: '1.0.0',
        }),
        './node_modules/npm-package/package.json': JSON.stringify({
          name: 'npm-package',
          version: '1.0.0',
        }),
        './node_modules/@trpc/server/package.json': JSON.stringify({
          name: '@trpc/server',
          version: '1.0.0-rc.0+abc123',
        }),
        // minimatch is a real world example of a multi module format package with nested package.json files.
        // node will resolve the dist/cjs/package.json file when using require.resolve('minimatch') in commonjs
        // but we need to traverse up to find the parent package.json containing the name and version.
        './node_modules/minimatch/package.json': JSON.stringify({
          name: 'minimatch',
          description: 'a glob matcher in javascript',
          version: '9.0.3',
        }),
        './node_modules/minimatch/dist/cjs/package.json': JSON.stringify({
          type: 'commonjs',
        }),
        './node_modules/@json2csv/plainjs/package.json': JSON.stringify({
          name: '@json2csv/plainjs',
          description: 'something json to csv',
          version: '7.0.6',
        }),
        './node_modules/@json2csv/plainjs/dist/cjs/package.json':
          JSON.stringify({
            type: 'commonjs',
          }),
        './node_modules/@rerouted/pkg/package.json': JSON.stringify({
          name: '@rerouted/pkg',
          version: '2.0.0',
        }),
        './node_modules/@rerouted/pkg/dist/cjs/package.json': JSON.stringify({
          type: 'commonjs',
        }),
        // exports hide ./package.json, and a nested manifest carries its own name.
        './node_modules/@hidden-exports/pkg/package.json': JSON.stringify({
          name: '@hidden-exports/pkg',
          version: '4.44.2',
        }),
        './node_modules/@hidden-exports/pkg/internal/package.json':
          JSON.stringify({
            name: '@hidden-exports/pkg/internal',
            version: '4.44.2',
          }),
        './node_modules/hidden-exports-pkg/package.json': JSON.stringify({
          name: 'hidden-exports-pkg',
          version: '1.2.3',
        }),
        './node_modules/hidden-exports-pkg/internal/package.json':
          JSON.stringify({
            name: 'hidden-exports-internal',
            version: '9.9.9',
          }),
        './node_modules/exports-only/package.json': JSON.stringify({
          name: 'exports-only',
          version: '5.0.0',
          exports: { './*': './dist/*' },
        }),
        '/opt/packages/@hidden-exports/linked/package.json': JSON.stringify({
          name: '@hidden-exports/linked',
          version: '5.0.0',
        }),
        '/opt/packages/@hidden-exports/linked/internal/package.json':
          JSON.stringify({
            name: '@hidden-exports/linked/internal',
            version: '5.0.0',
          }),
      };
      vol.fromJSON(fsJson, '/root');

      projects = {
        '@org/proj1': {
          name: '@org/proj1',
          type: 'lib',
          data: {
            root: 'libs/proj1',
          },
        },
        proj3a: {
          name: 'proj3a',
          type: 'lib',
          data: {
            root: 'libs/proj3a',
          },
        },
        proj2: {
          name: 'proj2',
          type: 'lib',
          data: {
            root: 'libs/proj2',
          },
        },
        proj: {
          name: 'proj',
          type: 'lib',
          data: {
            root: 'libs/proj',
          },
        },
        proj1234: {
          name: 'proj1234',
          type: 'lib',
          data: {
            root: 'libs/proj1234',
          },
        },
        proj123: {
          name: 'proj123',
          type: 'lib',
          data: {
            root: 'libs/proj123',
          },
        },
        proj4ab: {
          name: 'proj4ab',
          type: 'lib',
          data: {
            root: 'libs/proj4ab',
          },
        },
        proj5: {
          name: 'proj5',
          type: 'lib',
          data: {
            root: 'libs/proj5',
          },
        },
        proj6: {
          name: 'proj6',
          type: 'lib',
          data: {
            root: 'libs/proj6',
          },
        },
        proj7: {
          name: 'proj7',
          type: 'lib',
          data: {
            root: 'libs/proj7',
          },
        },
        'proj1234-child': {
          name: 'proj1234-child',
          type: 'lib',
          data: {
            root: 'libs/proj1234-child',
          },
        },
      };
      npmProjects = {
        'npm:@ng/core': {
          name: 'npm:@ng/core',
          type: 'npm',
          data: {
            version: '1.0.0',
            packageName: '@ng/core',
          },
        },
        'npm:@ng/common': {
          name: 'npm:@ng/common',
          type: 'npm',
          data: {
            version: '1.0.0',
            packageName: '@ng/common',
          },
        },
        'npm:npm-package': {
          name: 'npm:npm-package',
          type: 'npm',
          data: {
            version: '1.0.0',
            packageName: 'npm-package',
          },
        },
        'npm:@proj/my-second-proj': {
          name: 'npm:@proj/my-second-proj',
          type: 'npm',
          data: {
            version: '1.0.0',
            packageName: '@proj/my-second-proj',
          },
        },
        'npm:@proj/proj5': {
          name: 'npm:@proj/proj5',
          type: 'npm',
          data: {
            version: '1.0.0',
            packageName: '@proj/proj5',
          },
        },
        'npm:@proj/proj6': {
          name: 'npm:@proj/proj6',
          type: 'npm',
          data: {
            version: '1.0.0',
            packageName: '@proj/proj6',
          },
        },
        'npm:@proj/proj7': {
          name: 'npm:@proj/proj7',
          type: 'npm',
          data: {
            version: '1.0.0',
            packageName: '@proj/proj7',
          },
        },
        'npm:@proj/proj123-base': {
          name: 'npm:@proj/proj123-base',
          type: 'npm',
          data: {
            version: '1.0.0',
            packageName: '@proj/proj123-base',
          },
        },
        /**
         * These @nx/nx-win32-x64-msvc external nodes have intentionally not had their locations on disk
         * mocked so that we can evaluate the fallback behavior of the target project locator.
         *
         * We want to preferentially match the unversioned node out of these two, as it is the root dependency.
         */
        'npm:@nx/nx-win32-x64-msvc@17.1.2': {
          type: 'npm',
          name: 'npm:@nx/nx-win32-x64-msvc@17.1.2',
          data: {
            version: '17.1.2',
            packageName: '@nx/nx-win32-x64-msvc',
            hash: 'sha512-oxKCKunuo4wRusMlNu7PlhBijhtNy7eBZPAWyqUsdfnb+CjY2QncjCguW3fnsG9gHQFCa+y0b1WkSkvJ5G1DiQ==',
          },
        },
        'npm:@nx/nx-win32-x64-msvc': {
          type: 'npm',
          name: 'npm:@nx/nx-win32-x64-msvc',
          data: {
            version: '19.2.0-beta.2',
            packageName: '@nx/nx-win32-x64-msvc',
            hash: 'sha512-ggewenDQWc5azOEM/HI7AREuIHXSPO0STL+ehAG2PvoQPHglCdfLQy904D85ttm9wS7AKdK+d3wqMzSQaj7FsA==',
          },
        },
        'npm:@trpc/server': {
          type: 'npm',
          name: 'npm:@trpc/server',
          data: {
            version: '1.0.0-rc.0',
            packageName: '@trpc/server',
            hash: 'sha512-ggewenDQWc5azOEM/HI7AREuIHXSPO0STL+ehAG2PvoQPHglCdfLQy904D85ttm9wS7AKdK+d3wqMzSQaj7FsA==',
          },
        },
        /**
         * We use minimatch as an example of a multiple module format package.
         */
        'npm:minimatch': {
          type: 'npm',
          name: 'npm:minimatch',
          data: {
            version: '9.0.3',
            packageName: 'minimatch',
            hash: 'sha512-RHiac9mvaRw0x3AYRgDC1CxAP7HTcNrrECeA8YYJeWnpo+2Q5CegtZjaotWTWxDG3UeGA1coE05iH1mPjT/2mg==',
          },
        },
        /**
         * We use @json2csv/plainjs as an example of a package where package.json is rerouted to an improper package.json.
         */
        'npm:@json2csv/plainjs': {
          type: 'npm',
          name: 'npm:@json2csv/plainjs',
          data: {
            version: '7.0.6',
            packageName: '@json2csv/plainjs',
            hash: 'sha512-4Md7RPDCSYpmW1HWIpWBOqCd4vWfIqm53S3e/uzQ62iGi7L3r34fK/8nhOMEe+/eVfCx8+gdSCt1d74SlacQHw==',
          },
        },
        // Versioned-only: a nested manifest must not be able to satisfy the lookup.
        'npm:@hidden-exports/pkg@4.44.2': {
          type: 'npm',
          name: 'npm:@hidden-exports/pkg@4.44.2',
          data: {
            version: '4.44.2',
            packageName: '@hidden-exports/pkg',
          },
        },
        'npm:hidden-exports-pkg@1.2.3': {
          type: 'npm',
          name: 'npm:hidden-exports-pkg@1.2.3',
          data: {
            version: '1.2.3',
            packageName: 'hidden-exports-pkg',
          },
        },
        'npm:exports-only@5.0.0': {
          type: 'npm',
          name: 'npm:exports-only@5.0.0',
          data: { version: '5.0.0', packageName: 'exports-only' },
        },
        'npm:@hidden-exports/linked@5.0.0': {
          type: 'npm',
          name: 'npm:@hidden-exports/linked@5.0.0',
          data: {
            version: '5.0.0',
            packageName: '@hidden-exports/linked',
          },
        },
        // Keep this versioned-only so resolution cannot use the unversioned fallback.
        'npm:@rerouted/pkg@2.0.0': {
          type: 'npm',
          name: 'npm:@rerouted/pkg@2.0.0',
          data: {
            version: '2.0.0',
            packageName: '@rerouted/pkg',
            hash: 'sha512-4Md7RPDCSYpmW1HWIpWBOqCd4vWfIqm53S3e/uzQ62iGi7L3r34fK/8nhOMEe+/eVfCx8+gdSCt1d74SlacQHw==',
          },
        },
      };

      targetProjectLocator = new TargetProjectLocator(projects, npmProjects);
    });

    it('should work without a tsconfig file', () => {
      expect(targetProjectLocator).toBeDefined();
    });

    it('should be able to resolve a module by using relative paths', () => {
      const res1 = targetProjectLocator.findProjectFromImport(
        './class.ts',
        'libs/proj/index.ts'
      );
      const res2 = targetProjectLocator.findProjectFromImport(
        '../index.ts',
        'libs/proj/src/index.ts'
      );
      const res3 = targetProjectLocator.findProjectFromImport(
        '../proj/../proj2/index.ts',
        'libs/proj/index.ts'
      );
      const res4 = targetProjectLocator.findProjectFromImport(
        '../proj/../index.ts',
        'libs/proj/src/index.ts'
      );

      expect(res1).toEqual('proj');
      expect(res2).toEqual('proj');
      expect(res3).toEqual('proj2');
      expect(res4).toEqual('proj');
    });

    it('should be able to resolve local project', () => {
      vi.spyOn(
        targetProjectLocator as any,
        'resolveImportWithRequire'
      ).mockReturnValue('libs/proj1/index.ts');

      const result1 = targetProjectLocator.findProjectFromImport(
        '@org/proj1',
        'libs/proj1/index.ts'
      );
      expect(result1).toEqual('@org/proj1');

      vi.spyOn(
        targetProjectLocator as any,
        'resolveImportWithRequire'
      ).mockReturnValue('libs/proj1/some/nested/file.ts');
      const result2 = targetProjectLocator.findProjectFromImport(
        '@org/proj1/some/nested/path',
        'libs/proj1/index.ts'
      );
      expect(result2).toEqual('@org/proj1');
    });

    it('should not match Windows node_modules paths to the workspace root project', () => {
      const targetProjectLocator = new TargetProjectLocator(
        {
          ...projects,
          root: {
            name: 'root',
            type: 'app',
            data: {
              root: '.',
            },
          },
        },
        {}
      );

      vi.spyOn(
        targetProjectLocator as any,
        'resolveImportWithRequire'
      ).mockReturnValue('node_modules\\external-package\\index.js');

      const result = targetProjectLocator.findProjectFromImport(
        'external-package',
        'libs/proj1/index.ts'
      );

      expect(result).toBeUndefined();
      expect(
        (targetProjectLocator as any).findProjectOfResolvedModule(
          '..\\..\\node_modules\\external-package\\index.js'
        )
      ).toBeUndefined();
    });

    it('should be able to npm dependencies', () => {
      const result1 = targetProjectLocator.findProjectFromImport(
        '@ng/core',
        'libs/proj1/index.ts'
      );
      const result2 = targetProjectLocator.findProjectFromImport(
        'npm-package',
        'libs/proj1/index.ts'
      );

      expect(result1).toEqual('npm:@ng/core');
      expect(result2).toEqual('npm:npm-package');
    });

    it('should be able to resolve npm projects', () => {
      const similarImportFromNpm = targetProjectLocator.findProjectFromImport(
        '@proj/proj123-base',
        'libs/proj/index.ts'
      );
      expect(similarImportFromNpm).toEqual('npm:@proj/proj123-base');

      const similarDeepImportFromNpm =
        targetProjectLocator.findProjectFromImport(
          '@proj/proj123-base/deep',
          'libs/proj/index.ts'
        );
      expect(similarDeepImportFromNpm).toEqual('npm:@proj/proj123-base');
    });

    it('should be able to resolve npm projects with unclean versions', () => {
      const trpcProject = targetProjectLocator.findProjectFromImport(
        '@trpc/server',
        'libs/proj/index.ts'
      );
      expect(trpcProject).toEqual('npm:@trpc/server');
    });

    it('should return null for native modules', () => {
      const result = targetProjectLocator.findProjectFromImport(
        'path',
        'libs/proj/index.ts'
      );
      expect(result).toEqual(null);
    });

    it('should return null for unresolved paths', () => {
      const result = targetProjectLocator.findProjectFromImport(
        'unresolved-path',
        'libs/proj/index.ts'
      );
      expect(result).toEqual(null);
    });

    it('should fall back to matching external nodes from the graph if they could not be resolved on disk', () => {
      const result = targetProjectLocator.findProjectFromImport(
        '@nx/nx-win32-x64-msvc',
        'libs/proj/index.ts'
      );
      // We don't want to match npm:@nx/nx-win32-x64-msvc@17.1.2 in this fallback case even though it came first
      // in the external nodes list
      expect(result).toEqual('npm:@nx/nx-win32-x64-msvc');
    });

    it('should handle resolving multi module build packages such as minimatch', () => {
      const result = targetProjectLocator.findProjectFromImport(
        'minimatch',
        'libs/proj/index.ts'
      );
      expect(result).toEqual('npm:minimatch');
    });

    it('should handle resolving packages which reroutes package.json', () => {
      const result = targetProjectLocator.findProjectFromImport(
        '@json2csv/plainjs',
        'libs/proj/index.ts'
      );
      expect(result).toEqual('npm:@json2csv/plainjs');
    });

    it('should resolve a rerouted package.json to its versioned node when no root-level node exists', () => {
      const result = targetProjectLocator.findProjectFromImport(
        '@rerouted/pkg/some/subpath',
        'libs/proj/index.ts'
      );
      expect(result).toEqual('npm:@rerouted/pkg@2.0.0');
    });

    it('should resolve a package whose exports omit package.json when a nested package.json is closer to the entry', () => {
      const scoped = targetProjectLocator.findProjectFromImport(
        '@hidden-exports/pkg',
        'libs/proj/index.ts'
      );
      const scopedSubpath = targetProjectLocator.findProjectFromImport(
        '@hidden-exports/pkg/testing',
        'libs/proj/index.ts'
      );
      const unscoped = targetProjectLocator.findProjectFromImport(
        'hidden-exports-pkg',
        'libs/proj/index.ts'
      );

      expect(scoped).toEqual('npm:@hidden-exports/pkg@4.44.2');
      expect(scopedSubpath).toEqual('npm:@hidden-exports/pkg@4.44.2');
      expect(unscoped).toEqual('npm:hidden-exports-pkg@1.2.3');

      const linked = targetProjectLocator.findProjectFromImport(
        '@hidden-exports/linked',
        'libs/proj/index.ts'
      );
      expect(linked).toEqual('npm:@hidden-exports/linked@5.0.0');
    });

    it('should resolve a versioned package when exports block both Node resolution paths', () => {
      expect(
        targetProjectLocator.findProjectFromImport(
          'exports-only',
          'libs/proj/index.ts'
        )
      ).toEqual('npm:exports-only@5.0.0');
    });

    it('should prefer a workspace package entry point over an installed exports-only copy that does not export it', () => {
      const name = 'exports-only-workspace';
      vol.fromJSON(
        {
          [`node_modules/${name}/package.json`]: JSON.stringify({
            name,
            version: '1.0.0',
            exports: { './exported': './exported.js' },
          }),
        },
        '/root'
      );
      const locator = new TargetProjectLocator(
        {
          ...projects,
          [name]: {
            name,
            type: 'lib',
            data: {
              root: `packages/${name}`,
              metadata: {
                js: {
                  packageName: name,
                  packageExports: { './unbuilt': './dist/unbuilt.js' },
                  isInPackageManagerWorkspaces: true,
                },
              },
            },
          },
        },
        {
          [`npm:${name}@1.0.0`]: {
            type: 'npm',
            name: `npm:${name}@1.0.0`,
            data: { version: '1.0.0', packageName: name },
          },
        },
        new Map()
      );

      expect(
        locator.findProjectFromImport(`${name}/unbuilt`, 'libs/proj/index.ts')
      ).toEqual(name);
      expect(
        locator.findProjectFromImport(`${name}/exported`, 'libs/proj/index.ts')
      ).toEqual(`npm:${name}@1.0.0`);
    });

    it('should not resolve an exports-only package linked from outside node_modules to a registry node', () => {
      const store = (name: string) =>
        `/root/node_modules/.pnpm/${name}@1.0.0/node_modules/${name}`;
      // memfs resolves a relative link target against the cwd, so the targets
      // are absolute.
      const installs: Record<
        string,
        { manifestDir: string; links: [link: string, target: string][] }
      > = {
        'exports-only-linked': {
          manifestDir: '/root/packages/exports-only-linked',
          links: [
            [
              '/root/node_modules/exports-only-linked',
              '/root/packages/exports-only-linked',
            ],
          ],
        },
        'exports-only-chain-linked': {
          manifestDir: '/root/packages/exports-only-chain-linked',
          links: [
            [
              '/root/node_modules/exports-only-chain-linked',
              '/root/node_modules/.pnpm/node_modules/exports-only-chain-linked',
            ],
            [
              '/root/node_modules/.pnpm/node_modules/exports-only-chain-linked',
              '/root/packages/exports-only-chain-linked',
            ],
          ],
        },
        '@exports-only-scope/pkg': {
          manifestDir: '/root/packages/scope-dir/pkg',
          links: [
            [
              '/root/node_modules/@exports-only-scope',
              '/root/packages/scope-dir',
            ],
          ],
        },
        'exports-only-pnpm': {
          manifestDir: store('exports-only-pnpm'),
          links: [
            [
              '/root/node_modules/exports-only-pnpm',
              store('exports-only-pnpm'),
            ],
          ],
        },
        'exports-only-chain-pnpm': {
          manifestDir: store('exports-only-chain-pnpm'),
          links: [
            [
              '/root/node_modules/exports-only-chain-pnpm',
              '/root/links/exports-only-chain-pnpm',
            ],
            [
              '/root/links/exports-only-chain-pnpm',
              store('exports-only-chain-pnpm'),
            ],
          ],
        },
        'exports-only-shared': {
          manifestDir: '/root/shared-deps/exports-only-shared',
          links: [['/root/libs/proj/node_modules', '/root/shared-deps']],
        },
      };
      for (const [name, { manifestDir, links }] of Object.entries(installs)) {
        vol.fromJSON({
          [`${manifestDir}/package.json`]: JSON.stringify({
            name,
            version: '1.0.0',
          }),
        });
        for (const [link, target] of links) {
          vol.mkdirSync(dirname(link), { recursive: true });
          vol.symlinkSync(target, link);
        }
      }
      const externalNodes = Object.fromEntries(
        Object.keys(installs).map((packageName) => [
          `npm:${packageName}@1.0.0`,
          {
            type: 'npm' as const,
            name: `npm:${packageName}@1.0.0` as const,
            data: { version: '1.0.0', packageName },
          },
        ])
      );
      const locator = new TargetProjectLocator(
        projects,
        externalNodes,
        new Map()
      );
      const resolved = Object.fromEntries(
        Object.keys(installs).map((name) => [
          name,
          locator.findNpmProjectFromImport(name, 'libs/proj/index.ts'),
        ])
      );

      expect(resolved).toEqual({
        'exports-only-linked': null,
        'exports-only-chain-linked': null,
        '@exports-only-scope/pkg': null,
        'exports-only-pnpm': 'npm:exports-only-pnpm@1.0.0',
        'exports-only-chain-pnpm': 'npm:exports-only-chain-pnpm@1.0.0',
        'exports-only-shared': 'npm:exports-only-shared@1.0.0',
      });
    });

    it('should read an exports-only manifest only from the nearest node_modules that Node searches', () => {
      const manifest = (name: string, version?: string) =>
        JSON.stringify({ name, version });
      vol.fromJSON(
        {
          'libs/node_modules/exports-only-versionless/package.json': manifest(
            'exports-only-versionless'
          ),
          'node_modules/exports-only-versionless/package.json': manifest(
            'exports-only-versionless',
            '1.0.0'
          ),
          'node_modules/node_modules/exports-only-nested/package.json':
            manifest('exports-only-nested', '1.0.0'),
          'node_modules/exports-only-nested/package.json': manifest(
            'exports-only-nested',
            '2.0.0'
          ),
        },
        '/root'
      );
      const externalNodes = Object.fromEntries(
        [
          'exports-only-versionless@1.0.0',
          'exports-only-nested@1.0.0',
          'exports-only-nested@2.0.0',
        ].map((nameAndVersion) => [
          `npm:${nameAndVersion}`,
          {
            type: 'npm' as const,
            name: `npm:${nameAndVersion}` as const,
            data: {
              version: nameAndVersion.split('@')[1],
              packageName: nameAndVersion.split('@')[0],
            },
          },
        ])
      );
      const locator = new TargetProjectLocator(
        projects,
        externalNodes,
        new Map()
      );

      expect(
        locator.findNpmProjectFromImport(
          'exports-only-versionless',
          'libs/proj/index.ts'
        )
      ).toBeNull();
      expect(
        locator.findNpmProjectFromImport(
          'exports-only-nested',
          'node_modules/src/index.ts'
        )
      ).toEqual('npm:exports-only-nested@2.0.0');
    });

    it.each([
      ['a tarball path', '../vendor/exports-only-vendored.tgz'],
      ['a folder path', 'vendor/exports-only-vendored'],
      [
        'an alias to a local tarball',
        'npm:exports-only-vendored@file:../vendor/exports-only-vendored.tgz',
      ],
    ])(
      'should not resolve an exports-only copy to a registry node when another node of the package has %s as its version',
      (_, localPathVersion) => {
        const name = 'exports-only-vendored';
        vol.fromJSON(
          {
            [`node_modules/${name}/package.json`]: JSON.stringify({
              name,
              version: '2.0.0',
            }),
          },
          '/root'
        );
        const node = (nodeName: `npm:${string}`, version: string) => ({
          type: 'npm' as const,
          name: nodeName,
          data: { version, packageName: name },
        });
        const locator = new TargetProjectLocator(
          projects,
          {
            [`npm:${name}`]: node(`npm:${name}`, localPathVersion),
            [`npm:${name}@2.0.0`]: node(`npm:${name}@2.0.0`, '2.0.0'),
          },
          new Map()
        );

        expect(
          locator.findNpmProjectFromImport(name, 'libs/proj/index.ts')
        ).toEqual(`npm:${name}`);
      }
    );

    it('should not resolve an exports-only copy with build metadata to the registry node of its base version', () => {
      const name = 'exports-only-build-metadata';
      vol.fromJSON(
        {
          [`node_modules/${name}/package.json`]: JSON.stringify({
            name,
            version: '2.0.0+local',
          }),
        },
        '/root'
      );
      const node = (nodeName: `npm:${string}`, version: string) => ({
        type: 'npm' as const,
        name: nodeName,
        data: { version, packageName: name },
      });
      const locator = new TargetProjectLocator(
        projects,
        {
          [`npm:${name}`]: node(`npm:${name}`, '2.0.0+local'),
          [`npm:${name}@2.0.0`]: node(`npm:${name}@2.0.0`, '2.0.0'),
        },
        new Map()
      );

      expect(
        locator.findNpmProjectFromImport(name, 'libs/proj/index.ts')
      ).toEqual(`npm:${name}`);
    });

    it('should read a relinked exports-only manifest again when locators share the package.json resolution cache', () => {
      const name = 'exports-only-relinked';
      const manifestLink = `/root/node_modules/${name}/package.json`;
      const versions = ['1.0.0', '2.0.0'];
      vol.fromJSON(
        Object.fromEntries(
          versions.map((version) => [
            `/root/manifests/${version}/package.json`,
            JSON.stringify({ name, version }),
          ])
        )
      );
      vol.mkdirSync(dirname(manifestLink), { recursive: true });
      const externalNodes = Object.fromEntries(
        versions.map((version) => [
          `npm:${name}@${version}`,
          {
            type: 'npm' as const,
            name: `npm:${name}@${version}` as const,
            data: { version, packageName: name },
          },
        ])
      );
      const packageJsonResolutionCache = new Map();

      const resolved = versions.map((version, index) => {
        if (index > 0) {
          vol.unlinkSync(manifestLink);
        }
        // memfs resolves a relative link target against the cwd
        vol.symlinkSync(
          `/root/manifests/${version}/package.json`,
          manifestLink
        );
        return new TargetProjectLocator(
          projects,
          externalNodes,
          new Map(),
          packageJsonResolutionCache
        ).findNpmProjectFromImport(name, 'libs/proj/index.ts');
      });

      expect(resolved).toEqual([`npm:${name}@1.0.0`, `npm:${name}@2.0.0`]);
    });

    it('should resolve an import again for a graph that renamed its node', () => {
      const name = 'renamed-node';
      vol.fromJSON(
        {
          [`node_modules/${name}/package.json`]: JSON.stringify({
            name,
            version: '1.0.0',
          }),
        },
        '/root'
      );
      const node = (nodeName: `npm:${string}`, version: string) => ({
        type: 'npm' as const,
        name: nodeName,
        data: { version, packageName: name },
      });
      const otherVersion = {
        [`npm:${name}@2.0.0`]: node(`npm:${name}@2.0.0`, '2.0.0'),
      };
      const before = new TargetProjectLocator(projects, {
        [`npm:${name}`]: node(`npm:${name}`, '1.0.0'),
        ...otherVersion,
      });
      const after = new TargetProjectLocator(projects, {
        [`npm:${name}@1.0.0`]: node(`npm:${name}@1.0.0`, '1.0.0'),
        ...otherVersion,
      });

      // The earlier graph's locator resolves after the new one exists
      expect(
        before.findNpmProjectFromImport(name, 'libs/proj/index.ts')
      ).toEqual(`npm:${name}`);
      expect(
        after.findNpmProjectFromImport(name, 'libs/proj/index.ts')
      ).toEqual(`npm:${name}@1.0.0`);
    });

    it('should walk again when node_modules moves to a folder that no longer holds the linked exports-only copy', () => {
      const name = 'exports-only-outside';
      vol.fromJSON({
        '/root/a/deps/store/package.json': JSON.stringify({
          name,
          version: '1.0.0',
        }),
      });
      vol.mkdirSync('/root/b/deps', { recursive: true });
      // memfs resolves a relative link target against the cwd
      vol.symlinkSync('/root/a/deps/store', `/root/a/deps/${name}`);
      vol.mkdirSync('/root/libs/outside', { recursive: true });
      vol.symlinkSync('/root/a/deps', '/root/libs/outside/node_modules');
      const npmResolutionCache = new Map();
      const resolve = () =>
        new TargetProjectLocator(
          projects,
          {
            [`npm:${name}@1.0.0`]: {
              type: 'npm',
              name: `npm:${name}@1.0.0`,
              data: { version: '1.0.0', packageName: name },
            },
          },
          npmResolutionCache
        ).findNpmProjectFromImport(name, 'libs/outside/index.ts');

      const beforeMove = resolve();
      vol.renameSync(`/root/a/deps/${name}`, `/root/b/deps/${name}`);
      vol.unlinkSync('/root/libs/outside/node_modules');
      vol.symlinkSync('/root/b/deps', '/root/libs/outside/node_modules');

      expect([beforeMove, resolve()]).toEqual([`npm:${name}@1.0.0`, null]);
    });

    it('should remember a manifest that matches no external node only for its own graph', () => {
      const npmResolutionCache = new Map();
      const locator = new TargetProjectLocator(
        projects,
        {},
        npmResolutionCache
      );

      expect(
        locator.findNpmProjectFromImport('exports-only', 'libs/proj/index.ts')
      ).toBeNull();
      vi.mocked(resolveRelativeToDir).mockClear();
      expect(
        locator.findNpmProjectFromImport('exports-only', 'libs/proj/index.ts')
      ).toBeNull();
      expect(resolveRelativeToDir).not.toHaveBeenCalled();
      // A source import also reaches the fallback that caches unresolved imports
      expect(
        locator.findProjectFromImport('exports-only', 'libs/proj/index.ts')
      ).toBeNull();

      const locatorOfLaterGraph = new TargetProjectLocator(
        projects,
        {
          'npm:exports-only@5.0.0': {
            type: 'npm',
            name: 'npm:exports-only@5.0.0',
            data: { version: '5.0.0', packageName: 'exports-only' },
          },
        },
        npmResolutionCache
      );
      expect(
        locatorOfLaterGraph.findProjectFromImport(
          'exports-only',
          'libs/proj/index.ts'
        )
      ).toEqual('npm:exports-only@5.0.0');
    });
  });

  describe('findNpmProjectFromImport', () => {
    afterEach(() => {
      mockedWorkspaceRoot.path = '/root';
    });

    it('should resolve external node when the version does not match its own package.json (i.e. git remote) ', () => {
      const projects = {
        proj: {
          name: 'proj',
          type: 'lib' as const,
          data: {
            root: 'proj',
          },
        },
      };
      const npmProjects = {
        'npm:foo': {
          name: 'npm:foo' as const,
          type: 'npm' as const,
          data: {
            version:
              'git+ssh://git@github.com/example/foo.git#6f4b450fc642abba540535f0755c990b42a16026',
            packageName: 'foo',
          },
        },
      };

      const targetProjectLocator = new TargetProjectLocator(
        projects,
        npmProjects,
        new Map()
      );
      targetProjectLocator['readPackageJson'] = () => ({
        name: 'foo',
        version: '0.0.1',
      });
      const result = targetProjectLocator.findNpmProjectFromImport(
        'lodash',
        'proj/index.ts'
      );

      expect(result).toEqual('npm:foo');
    });

    it('should resolve a specific version of external node', () => {
      const projects = {
        proj: {
          name: 'proj',
          type: 'lib' as const,
          data: {
            root: 'proj',
          },
        },
      };
      const npmProjects = {
        'npm:foo@0.0.1': {
          name: 'npm:foo@0.0.1' as const,
          type: 'npm' as const,
          data: {
            version: '0.0.1',
            packageName: 'foo',
          },
        },
      };

      const targetProjectLocator = new TargetProjectLocator(
        projects,
        npmProjects,
        new Map()
      );
      targetProjectLocator['readPackageJson'] = () => ({
        name: 'foo',
        version: '0.0.1',
      });
      const result = targetProjectLocator.findNpmProjectFromImport(
        'lodash',
        'proj/index.ts'
      );

      expect(result).toEqual('npm:foo@0.0.1');
    });

    // lib installs its own vendored `x` 2.0.0. The root installs a vendored
    // copy, which Bun names by path and then bare, or the registry package of
    // the same version.
    const rootVendoredX = {
      rootCopy: 'a vendored copy',
      rootVersion: '1.0.0',
      rootNodes: [
        ['npm:x@file:vendor/x', 'file:vendor/x'],
        ['npm:x', 'file:vendor/x'],
      ],
      rootInstalled: { '.': { x: 'npm:x@file:vendor/x' } },
      appNode: 'npm:x@file:vendor/x',
    };
    it.each([
      { workspaceRoot: '/root', ...rootVendoredX },
      { workspaceRoot: '/root/', ...rootVendoredX },
      {
        workspaceRoot: '/root',
        rootCopy: 'the registry package of the same version',
        rootVersion: '2.0.0',
        rootNodes: [['npm:x', '2.0.0']],
        rootInstalled: {},
        appNode: 'npm:x',
      },
    ])(
      'should resolve a local package to the copy the nearest importer installs when the workspace root is $workspaceRoot and the root installs $rootCopy',
      ({ workspaceRoot, rootVersion, rootNodes, rootInstalled, appNode }) => {
        mockedWorkspaceRoot.path = workspaceRoot;
        vol.fromJSON(
          {
            'node_modules/x/package.json': JSON.stringify({
              name: 'x',
              version: rootVersion,
            }),
            'libs/lib/node_modules/x/package.json': JSON.stringify({
              name: 'x',
              version: '2.0.0',
            }),
            // Declares lib's copy, but the lockfile records no such importer
            'apps/app/fixtures/package.json': JSON.stringify({
              dependencies: { x: 'file:../../../libs/vendor/x' },
            }),
          },
          '/root'
        );
        const externalNodes = Object.fromEntries(
          [
            ...rootNodes,
            ['npm:x@file:libs/vendor/x', 'file:libs/vendor/x'],
          ].map(([name, version]) => [
            name,
            {
              name,
              type: 'npm' as const,
              data: { version, packageName: 'x' },
            },
          ])
        );
        const targetProjectLocator = new TargetProjectLocator(
          {},
          externalNodes,
          new Map(),
          new Map(),
          {
            ...rootInstalled,
            'libs/lib': { x: 'npm:x@file:libs/vendor/x' },
          }
        );

        expect(
          targetProjectLocator.findNpmProjectFromImport(
            'x',
            'libs/lib/src/index.ts'
          )
        ).toEqual('npm:x@file:libs/vendor/x');
        expect(
          targetProjectLocator.findNpmProjectFromImport(
            'x',
            'apps/app/fixtures/index.ts'
          )
        ).toEqual(appNode);
      }
    );

    // The lockfile records the vendored x apps/parent installs and none for
    // apps/parent/child, which imports x.
    it.each([
      {
        scenario: 'nothing installs x',
        parentLinked: false,
        manifest: null,
        expected: 'npm:x',
      },
      {
        scenario: "apps/parent's link to x is missing its target",
        parentLinked: true,
        manifest: null,
        expected: 'npm:x@file:vendor/x',
      },
      {
        scenario: "apps/parent's link to x loads a package named y",
        parentLinked: true,
        manifest: { name: 'y', version: '1.0.0' },
        expected: 'npm:x@file:vendor/x',
      },
    ])(
      'should resolve a local package imported from a nested workspace when $scenario',
      ({ parentLinked, manifest, expected }) => {
        vol.reset();
        vol.fromJSON({ 'apps/parent/child/package.json': '{}' }, '/root');
        if (parentLinked) {
          vol.mkdirSync('/root/apps/parent/node_modules', { recursive: true });
          vol.symlinkSync(
            '../../../vendor/x/dist',
            '/root/apps/parent/node_modules/x'
          );
        }
        const externalNodes = Object.fromEntries(
          [
            ['npm:x', '1.0.0'],
            ['npm:x@file:vendor/x', 'file:vendor/x'],
          ].map(([name, version]) => [
            name,
            {
              name,
              type: 'npm' as const,
              data: { version, packageName: 'x' },
            },
          ])
        );
        const targetProjectLocator = new TargetProjectLocator(
          {},
          externalNodes,
          new Map(),
          new Map(),
          { 'apps/parent': { x: 'npm:x@file:vendor/x' } }
        );
        targetProjectLocator['readPackageJson'] = () => manifest;

        expect(
          targetProjectLocator.findNpmProjectFromImport(
            'x',
            'apps/parent/child/src/main.ts'
          )
        ).toEqual(expected);
      }
    );

    it.each([
      // One lookup from the workspace root and one from libs/b
      { scenario: 'node_modules folders', pnp: undefined, lookups: 2 },
      // Plug'n'Play resolves by the package that owns each directory
      { scenario: "Yarn Plug'n'Play", pnp: '3', lookups: 6 },
    ])(
      'should share a package lookup only between importers that resolve it alike with $scenario',
      ({ pnp, lookups }) => {
        vol.reset();
        vol.fromJSON(
          {
            'node_modules/x/package.json': JSON.stringify({
              name: 'x',
              version: '1.0.0',
            }),
            'libs/b/node_modules/x/package.json': JSON.stringify({
              name: 'x',
              version: '2.0.0',
            }),
          },
          '/root'
        );
        const externalNodes = Object.fromEntries(
          ['1.0.0', '2.0.0'].map((version) => [
            `npm:x@${version}`,
            {
              type: 'npm' as const,
              name: `npm:x@${version}` as const,
              data: { version, packageName: 'x' },
            },
          ])
        );
        // Node loads the copy in the nearest node_modules folder
        const resolveLikeNode = (request: string, dir: string) => {
          for (; ; dir = dirname(dir)) {
            const candidate = join(dir, 'node_modules', request);
            if (vol.existsSync(candidate)) {
              return candidate;
            }
            if (dir === dirname(dir)) {
              return null;
            }
          }
        };
        const importers = [
          'libs/a/src/index.ts',
          'libs/a/src/lib/one.ts',
          'libs/a/src/lib/deep/two.ts',
          'libs/c/src/index.ts',
          'libs/b/src/index.ts',
          'libs/b/src/lib/one.ts',
        ];

        const locator = new TargetProjectLocator(
          {},
          externalNodes,
          new Map(),
          new Map()
        );
        const resolved: (string | null)[] = [];
        const resolveMock = vi.mocked(resolveRelativeToDir);
        resolveMock.mockClear();
        const outerPnp = process.versions.pnp;
        process.versions.pnp = pnp;
        try {
          resolveMock.withImplementation(resolveLikeNode, () => {
            for (const file of importers) {
              resolved.push(locator.findNpmProjectFromImport('x', file));
            }
          });
        } finally {
          if (outerPnp === undefined) {
            delete process.versions.pnp;
          } else {
            process.versions.pnp = outerPnp;
          }
        }

        expect(resolved).toEqual([
          'npm:x@1.0.0',
          'npm:x@1.0.0',
          'npm:x@1.0.0',
          'npm:x@1.0.0',
          'npm:x@2.0.0',
          'npm:x@2.0.0',
        ]);
        expect(resolveMock).toHaveBeenCalledTimes(lookups);
      }
    );
  });

  describe('findDependencyInWorkspaceProjects', () => {
    it.each`
      exports
      ${undefined}
      ${'dist/index.js'}
      ${{}}
      ${{ '.': 'dist/index.js' }}
      ${{ './subpath': './dist/subpath.js' }}
      ${{ import: './dist/index.js', default: './dist/index.js' }}
    `(
      'should find "@org/pkg1" package as "pkg1" project when exports="$exports"',
      ({ exports }) => {
        let projects: Record<string, ProjectGraphProjectNode> = {
          pkg1: {
            name: 'pkg1',
            type: 'lib' as const,
            data: {
              root: 'pkg1',
              metadata: {
                js: {
                  packageName: '@org/pkg1',
                  packageExports: exports,
                  isInPackageManagerWorkspaces: true,
                },
              },
            },
          },
        };

        const targetProjectLocator = new TargetProjectLocator(
          projects,
          {},
          new Map()
        );
        const result = targetProjectLocator.findDependencyInWorkspaceProjects(
          '',
          '@org/pkg1',
          '*'
        );

        expect(result).toEqual('pkg1');
      }
    );

    it('should not match "@org/pkg2" when there is no workspace project with that package name', () => {
      let projects: Record<string, ProjectGraphProjectNode> = {
        pkg1: {
          name: 'pkg1',
          type: 'lib' as const,
          data: {
            root: 'pkg1',
            metadata: {
              js: {
                packageName: '@org/pkg1',
                isInPackageManagerWorkspaces: true,
              },
            },
          },
        },
      };

      const targetProjectLocator = new TargetProjectLocator(
        projects,
        {},
        new Map()
      );
      const result = targetProjectLocator.findDependencyInWorkspaceProjects(
        '',
        '@org/pkg2',
        '*'
      );

      expect(result).toBeFalsy();
    });
  });

  describe('findImportInWorkspaceProjects', () => {
    it.each`
      exports                                                      | importPath
      ${'dist/index.js'}                                           | ${'@org/pkg1'}
      ${{ '.': 'dist/index.js' }}                                  | ${'@org/pkg1'}
      ${{ './subpath': './dist/subpath.js' }}                      | ${'@org/pkg1/subpath'}
      ${{ './*': './dist/*.js' }}                                  | ${'@org/pkg1/subpath'}
      ${{ './*': './dist/*.js' }}                                  | ${'@org/pkg1/subpath/extra-path'}
      ${{ './*': './dist/foo/*/index.js' }}                        | ${'@org/pkg1/foo/subpath'}
      ${{ './*': './dist/foo/*/index.js' }}                        | ${'@org/pkg1/foo/subpath/extra-path'}
      ${{ './features/*.js': './dist/features/*.js' }}             | ${'@org/pkg1/features/some-file.js'}
      ${{ import: './dist/index.js', default: './dist/index.js' }} | ${'@org/pkg1'}
    `(
      'should find lib "$importPath" as "pkg1" project when exports="$exports"',
      ({ exports, importPath }) => {
        let projects: Record<string, ProjectGraphProjectNode> = {
          pkg1: {
            name: 'pkg1',
            type: 'lib' as const,
            data: {
              root: 'pkg1',
              metadata: {
                js: {
                  packageName: '@org/pkg1',
                  packageExports: exports,
                  isInPackageManagerWorkspaces: true,
                },
              },
            },
          },
        };

        const targetProjectLocator = new TargetProjectLocator(
          projects,
          {},
          new Map()
        );
        const result =
          targetProjectLocator.findImportInWorkspaceProjects(importPath);

        expect(result).toEqual('pkg1');
      }
    );

    it.each`
      exports                     | importPath
      ${'dist/index.js'}          | ${'app1'}
      ${{ '.': 'dist/index.js' }} | ${'app1/subpath'}
    `(
      'should find app "$importPath" as "app1" project when exports="$exports"',
      ({ exports, importPath }) => {
        let projects: Record<string, ProjectGraphProjectNode> = {
          app1: {
            name: 'app1',
            type: 'app' as const,
            data: {
              root: 'app1',
              metadata: {
                js: {
                  packageName: 'app1',
                  packageExports: exports,
                  isInPackageManagerWorkspaces: true,
                },
              },
            },
          },
        };

        const targetProjectLocator = new TargetProjectLocator(
          projects,
          {},
          new Map()
        );
        const result =
          targetProjectLocator.findImportInWorkspaceProjects(importPath);

        expect(result).toEqual('app1');
      }
    );

    it.each`
      exports                                                      | importPath
      ${'dist/index.js'}                                           | ${'@org/pkg1'}
      ${{ '.': 'dist/index.js' }}                                  | ${'@org/pkg1'}
      ${{ './subpath': './dist/subpath.js' }}                      | ${'@org/pkg1/subpath'}
      ${{ './*': './dist/*.js' }}                                  | ${'@org/pkg1/subpath'}
      ${{ './*': './dist/*.js' }}                                  | ${'@org/pkg1/subpath/extra-path'}
      ${{ './*': './dist/foo/*/index.js' }}                        | ${'@org/pkg1/foo/subpath'}
      ${{ './*': './dist/foo/*/index.js' }}                        | ${'@org/pkg1/foo/subpath/extra-path'}
      ${{ './features/*.js': './dist/features/*.js' }}             | ${'@org/pkg1/features/some-file.js'}
      ${{ import: './dist/index.js', default: './dist/index.js' }} | ${'@org/pkg1'}
    `(
      'should not find "$importPath" as "pkg1" project when exports="$exports" and isInPackageManagerWorkspaces is false',
      ({ exports, importPath }) => {
        let projects: Record<string, ProjectGraphProjectNode> = {
          pkg1: {
            name: 'pkg1',
            type: 'lib' as const,
            data: {
              root: 'pkg1',
              metadata: {
                js: {
                  packageName: '@org/pkg1',
                  packageExports: exports,
                  isInPackageManagerWorkspaces: false,
                },
              },
            },
          },
        };

        const targetProjectLocator = new TargetProjectLocator(
          projects,
          {},
          new Map()
        );
        const result =
          targetProjectLocator.findImportInWorkspaceProjects(importPath);

        expect(result).toBeFalsy();
      }
    );

    it.each`
      exports                                                      | importPath
      ${undefined}                                                 | ${'@org/pkg1'}
      ${{}}                                                        | ${'@org/pkg1'}
      ${{ '.': 'dist/index.js' }}                                  | ${'@org/pkg1/subpath'}
      ${{ './subpath/*': 'dist/subpath/*.js' }}                    | ${'@org/pkg1/foo'}
      ${{ './subpath': './dist/subpath.js' }}                      | ${'@org/pkg1/subpath/extra-path'}
      ${{ './feature': null }}                                     | ${'@org/pkg1/feature'}
      ${{ import: './dist/index.js', default: './dist/index.js' }} | ${'@org/pkg1/subpath'}
    `(
      'should not match "$importPath" when exports="$exports"',
      ({ exports, importPath }) => {
        let projects: Record<string, ProjectGraphProjectNode> = {
          pkg1: {
            name: 'pkg1',
            type: 'lib' as const,
            data: {
              root: 'pkg1',
              metadata: {
                js: {
                  packageName: '@org/pkg1',
                  packageExports: exports,
                  isInPackageManagerWorkspaces: true,
                },
              },
            },
          },
        };

        const targetProjectLocator = new TargetProjectLocator(
          projects,
          {},
          new Map()
        );
        const result =
          targetProjectLocator.findImportInWorkspaceProjects(importPath);

        expect(result).toBeFalsy();
      }
    );
  });
});

describe('isBuiltinModuleImport()', () => {
  const withExclusions = builtinModules
    .concat(
      builtinModules.map((s) =>
        // Node 24 includes node:sea, node:sqlite, etc. that already prefixes with `node:`.
        s.startsWith('node:') ? s : 'node:' + s
      )
    )
    .concat(['node:test', 'node:sqlite']);

  it.each(withExclusions)(
    `should return true for %s builtin module`,
    (builtinModule) => {
      expect(isBuiltinModuleImport(builtinModule)).toBe(true);
    }
  );

  it.each(['bun', 'bun:test', 'bun:sqlite'])(
    `should return true for %s bun builtin module`,
    (builtinModule) => {
      expect(isBuiltinModuleImport(builtinModule)).toBe(true);
    }
  );

  it.each(['bunyan', 'bun-types'])(
    `should return false for %s package that only starts with bun`,
    (importExpr) => {
      expect(isBuiltinModuleImport(importExpr)).toBe(false);
    }
  );
});
