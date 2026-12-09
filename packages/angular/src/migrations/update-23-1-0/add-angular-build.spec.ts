import {
  addProjectConfiguration,
  readJson,
  updateJson,
  writeJson,
  type Tree,
} from '@nx/devkit/generators';
import { type NxJsonConfiguration } from '@nx/devkit/workspace';
import { withPnpm } from '@nx/devkit/internal-testing-utils';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import migration from './add-angular-build';

const angularBuildExecutors = [
  '@nx/angular:application',
  '@nx/angular:unit-test',
  '@angular/build:application',
  '@angular/build:dev-server',
];

describe('add-angular-build migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
    updateJson(tree, 'package.json', (json) => ({
      ...json,
      dependencies: { '@angular/core': '^22.1.0' },
    }));
  });

  function getAngularBuildVersion(): string | undefined {
    return readJson(tree, 'package.json').devDependencies?.['@angular/build'];
  }

  test.each(angularBuildExecutors)(
    'should add @angular/build when a target uses the "%s" executor',
    async (executor) => {
      addProjectConfiguration(tree, 'app1', {
        root: 'apps/app1',
        projectType: 'application',
        targets: { build: { executor, options: {} } },
      });

      await migration(tree);

      expect(getAngularBuildVersion()).toBe('~22.1.0');
    }
  );

  it('should add @angular/build at the installed @angular-devkit/build-angular version', async () => {
    updateJson(tree, 'package.json', (json) => ({
      ...json,
      devDependencies: { '@angular-devkit/build-angular': '^22.1.0' },
    }));
    writeJson(tree, 'node_modules/@angular-devkit/build-angular/package.json', {
      name: '@angular-devkit/build-angular',
      version: '22.1.3',
    });
    addProjectConfiguration(tree, 'app1', {
      root: 'apps/app1',
      projectType: 'application',
      targets: { build: { executor: '@nx/angular:application', options: {} } },
    });

    await migration(tree);

    expect(getAngularBuildVersion()).toBe('~22.1.3');
  });

  it('should detect the executor in a library project (no projectType gate)', async () => {
    addProjectConfiguration(tree, 'lib1', {
      root: 'libs/lib1',
      projectType: 'library',
      targets: { test: { executor: '@nx/angular:unit-test', options: {} } },
    });

    await migration(tree);

    expect(getAngularBuildVersion()).toBe('~22.1.0');
  });

  it('should not add @angular/build when no target uses a relevant executor', async () => {
    addProjectConfiguration(tree, 'app1', {
      root: 'apps/app1',
      projectType: 'application',
      targets: {
        build: {
          executor: '@angular-devkit/build-angular:browser',
          options: {},
        },
      },
    });

    await migration(tree);

    expect(getAngularBuildVersion()).toBeUndefined();
  });

  it('should bail out early when @angular/build is already a devDependency', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.devDependencies = {
        ...json.devDependencies,
        '@angular/build': '~21.0.0',
      };
      return json;
    });
    addProjectConfiguration(tree, 'app1', {
      root: 'apps/app1',
      projectType: 'application',
      targets: { build: { executor: '@nx/angular:application', options: {} } },
    });

    await migration(tree);

    expect(getAngularBuildVersion()).toBe('~21.0.0');
  });

  it('should bail out early when @angular/build is already a dependency (not duplicated into devDependencies)', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {
        ...json.dependencies,
        '@angular/build': '~21.0.0',
      };
      return json;
    });
    addProjectConfiguration(tree, 'app1', {
      root: 'apps/app1',
      projectType: 'application',
      targets: { build: { executor: '@nx/angular:application', options: {} } },
    });

    await migration(tree);

    const packageJson = readJson(tree, 'package.json');
    expect(packageJson.dependencies['@angular/build']).toBe('~21.0.0');
    expect(getAngularBuildVersion()).toBeUndefined();
  });

  describe('nx.json targetDefaults', () => {
    it('should detect an executor inherited from a record-shaped targetDefault keyed by target name', async () => {
      // A project `build` target with no executor inherits it from the default.
      addProjectConfiguration(tree, 'app1', {
        root: 'apps/app1',
        projectType: 'application',
        targets: { build: {} },
      });
      updateJson<NxJsonConfiguration>(tree, 'nx.json', (nxJson) => {
        nxJson.targetDefaults = {
          build: { executor: '@nx/angular:application', options: {} },
        };
        return nxJson;
      });

      await migration(tree);

      expect(getAngularBuildVersion()).toBe('~22.1.0');
    });

    it('should detect a record-shaped targetDefault keyed by the executor', async () => {
      updateJson<NxJsonConfiguration>(tree, 'nx.json', (nxJson) => {
        nxJson.targetDefaults = {
          '@angular/build:application': { options: {} },
        };
        return nxJson;
      });

      await migration(tree);

      expect(getAngularBuildVersion()).toBe('~22.1.0');
    });

    it('should not add @angular/build when targetDefaults do not use a relevant executor', async () => {
      updateJson<NxJsonConfiguration>(tree, 'nx.json', (nxJson) => {
        nxJson.targetDefaults = {
          build: {
            executor: '@angular-devkit/build-angular:browser',
            options: {},
          },
        };
        return nxJson;
      });

      await migration(tree);

      expect(getAngularBuildVersion()).toBeUndefined();
    });
  });
  describe('pnpm 11 build scripts', () => {
    it('should deny the build scripts @angular/build pulls in', async () => {
      addProjectConfiguration(tree, 'app1', {
        root: 'apps/app1',
        projectType: 'application',
        targets: {
          build: { executor: '@nx/angular:application', options: {} },
        },
      });

      await withPnpm(tree, '11.2.2', () => migration(tree));

      const workspaceYaml = tree.read('pnpm-workspace.yaml', 'utf-8');
      expect(workspaceYaml).toMatch(/['"]?esbuild['"]?: false/);
      expect(workspaceYaml).toMatch(/['"]?lmdb['"]?: false/);
      expect(workspaceYaml).toMatch(/['"]?msgpackr-extract['"]?: false/);
      expect(workspaceYaml).toMatch(/['"]@parcel\/watcher['"]: false/);
    });

    it('should not record decisions when @angular/build is not added', async () => {
      addProjectConfiguration(tree, 'app1', {
        root: 'apps/app1',
        projectType: 'application',
        targets: {
          build: {
            executor: '@angular-devkit/build-angular:browser',
            options: {},
          },
        },
      });

      await withPnpm(tree, '11.2.2', () => migration(tree));

      expect(tree.exists('pnpm-workspace.yaml')).toBe(false);
    });
  });
});
