import {
  addProjectConfiguration,
  readJson,
  updateJson,
  writeJson,
  type Tree,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import migration from './upgrade-to-angular-22-2';

describe('upgrade-to-angular-22-2 migration', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();
    updateJson(tree, 'package.json', (json) => ({
      ...json,
      dependencies: { '@angular/core': '~22.1.0' },
      devDependencies: {},
    }));
  });

  function readAngularCore(): string {
    return readJson(tree, 'package.json').dependencies['@angular/core'];
  }

  function addWebpackProject(
    name: string,
    target: Record<string, unknown>
  ): void {
    addProjectConfiguration(tree, name, {
      root: `apps/${name}`,
      targets: { build: target },
    });
  }

  it('should update the declared Angular packages and add @angular/core', async () => {
    updateJson(tree, 'package.json', (json) => ({
      ...json,
      dependencies: { '@angular/common': '~22.1.0' },
      devDependencies: {
        '@angular/cli': '~22.1.0',
        '@angular-devkit/architect': '~0.2201.0',
      },
    }));

    await migration(tree);

    const { dependencies, devDependencies } = readJson(tree, 'package.json');
    expect(dependencies).toEqual({
      '@angular/common': '~22.2.0',
      '@angular/core': '~22.2.0',
    });
    expect(devDependencies).toEqual({
      '@angular/cli': '~22.2.0',
      '@angular-devkit/architect': '~0.2202.0',
    });
  });

  function declareDevDependency(name: string, version: string): void {
    updateJson(tree, 'package.json', (json) => ({
      ...json,
      devDependencies: { ...json.devDependencies, [name]: version },
    }));
  }

  function installPackage(name: string, version: string): void {
    writeJson(tree, `node_modules/${name}/package.json`, { name, version });
  }

  test.each([
    `import { mount } from 'cypress/angular';`,
    `import { nxComponentTestingPreset } from '@nx/angular/plugins/component-testing';`,
  ])(
    'should keep Angular 22.1 for Cypress component testing on a Cypress below 16.4 (%s)',
    async (content) => {
      declareDevDependency('cypress', '~16.3.0');
      installPackage('cypress', '16.3.0');
      tree.write('libs/ui/cypress/support/component.ts', content);

      const result = await migration(tree);

      expect(readAngularCore()).toBe('~22.1.0');
      expect(result?.nextSteps).toEqual([
        'Kept Angular 22.1. Cypress component testing (libs/ui/cypress/support/component.ts) needs Cypress 16.4.0 or higher to run with the webpack-dev-server 6 that Angular 22.2 installs (https://github.com/cypress-io/cypress/issues/34259), and the workspace has Cypress 16.3.0. Update Cypress to 16.4.0 or higher, then update the Angular packages to 22.2.',
      ]);
    }
  );

  it('should update Angular for Cypress component testing on Cypress 16.4 or higher', async () => {
    declareDevDependency('cypress', '^16.4.0');
    tree.write(
      'libs/ui/cypress/support/component.ts',
      `import { mount } from 'cypress/angular';`
    );

    const result = await migration(tree);

    expect(readAngularCore()).toBe('~22.2.0');
    expect(result).toBeUndefined();
  });

  it("should keep Angular 22.1 for Cypress component testing when the root package.json doesn't declare Cypress", async () => {
    tree.write(
      'libs/ui/cypress/support/component.ts',
      `import { mount } from 'cypress/angular';`
    );

    const result = await migration(tree);

    expect(readAngularCore()).toBe('~22.1.0');
    expect(result?.nextSteps).toEqual([
      "Kept Angular 22.1. Cypress component testing (libs/ui/cypress/support/component.ts) needs Cypress 16.4.0 or higher to run with the webpack-dev-server 6 that Angular 22.2 installs (https://github.com/cypress-io/cypress/issues/34259), and the root package.json doesn't declare Cypress. Move the Angular packages to 22.2 by hand once these component tests run on Cypress 16.4.0 or higher.",
    ]);
  });

  it('should update Angular for an Angular webpack build that uses Module Federation', async () => {
    addWebpackProject('host', {
      executor: '@nx/angular:webpack-browser',
      options: { customWebpackConfig: { path: 'apps/host/webpack.config.js' } },
    });
    tree.write(
      'apps/host/webpack.config.js',
      `const { ModuleFederationPlugin } = require('@module-federation/enhanced/webpack');`
    );

    const result = await migration(tree);

    expect(readAngularCore()).toBe('~22.2.0');
    expect(result).toBeUndefined();
  });

  it('should update Angular when Cypress component testing appears only in comments', async () => {
    tree.write('libs/notes/src/index.ts', `// Moving to cypress/angular next.`);

    await migration(tree);

    expect(readAngularCore()).toBe('~22.2.0');
  });
});
