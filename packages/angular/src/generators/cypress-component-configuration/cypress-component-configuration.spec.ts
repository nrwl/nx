import { getInstalledCypressMajorVersion } from '@nx/cypress/internal';
import { DependencyType } from '@nx/devkit/graph-plugins';
import { joinPathFragments } from '@nx/devkit/utils';
import { ProjectGraph } from '@nx/devkit/project-graph';
import {
  readJson,
  readProjectConfiguration,
  Tree,
  updateJson,
  updateProjectConfiguration,
} from '@nx/devkit/generators';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { mockCjsModule } from '@nx/devkit/internal-testing-utils';
import { createRequire } from 'module';

let projectGraph: ProjectGraph = { nodes: {}, dependencies: {} };
const mocks = vi.hoisted(() => ({
  createProjectGraphAsync: vi.fn().mockImplementation(async () => projectGraph),
  readCachedProjectGraph: vi.fn().mockImplementation(() => projectGraph),
  getInstalledCypressMajorVersion: vi.fn(),
}));
vi.mock('@nx/devkit/project-graph', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/project-graph')),
  createProjectGraphAsync: mocks.createProjectGraphAsync,
}));

import { componentGenerator } from '../component/component';
import { librarySecondaryEntryPointGenerator } from '../library-secondary-entry-point/library-secondary-entry-point';
import { generateTestApplication, generateTestLibrary } from '../utils/testing';
import { cypressComponentConfiguration } from './cypress-component-configuration';

vi.mock('@nx/cypress/internal', async () => ({
  ...(await vi.importActual<any>('@nx/cypress/internal')),
  getInstalledCypressMajorVersion: mocks.getInstalledCypressMajorVersion,
}));
// nested code imports graph from the repo, which might have innacurate graph version
vi.mock('nx/src/project-graph/project-graph', async () => ({
  ...(await vi.importActual<any>('nx/src/project-graph/project-graph')),
  readCachedProjectGraph: mocks.readCachedProjectGraph,
}));
// The generator `require`s @nx/cypress/internal, which reaches the graph and
// @nx/devkit on the CJS channel; register those first so cypress loads them.
const cjsRequire = createRequire(__filename);
mockCjsModule(__filename, 'nx/src/project-graph/project-graph', {
  ...cjsRequire('nx/src/project-graph/project-graph'),
  readCachedProjectGraph: mocks.readCachedProjectGraph,
});
mockCjsModule(__filename, '@nx/devkit/project-graph', {
  ...cjsRequire('@nx/devkit/project-graph'),
  createProjectGraphAsync: mocks.createProjectGraphAsync,
});
mockCjsModule(__filename, '@nx/cypress/internal', {
  ...cjsRequire('@nx/cypress/internal'),
  getInstalledCypressMajorVersion: mocks.getInstalledCypressMajorVersion,
});

function readTargets(tree: Tree, projectName: string) {
  const { targets } = readProjectConfiguration(tree, projectName);
  if (!targets) {
    throw new Error(`Project "${projectName}" has no targets.`);
  }
  return targets;
}

// Cypress below 15.20.1 can't run component tests on Angular 22.1+, so tests
// exercising older Cypress behavior pin Angular below 22.1.
// See: https://github.com/cypress-io/cypress/issues/34461
function useAngularSupportedByCypress(tree: Tree) {
  updateJson(tree, 'package.json', (json) => {
    json.dependencies = {
      ...json.dependencies,
      '@angular/core': '~22.0.0',
      '@angular-devkit/build-angular': '~22.0.0',
    };
    return json;
  });
}

describe('Cypress Component Testing Configuration', () => {
  let tree: Tree;
  const mockedInstalledCypressVersion = vi.mocked(
    getInstalledCypressMajorVersion
  );
  // TODO(@leosvelperez): Turn this to adding the plugin

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
    tree.write('.gitignore', '');
    mockedInstalledCypressVersion.mockReturnValue(10);
    projectGraph = {
      dependencies: {},
      nodes: {},
    };
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  describe('updateProjectConfig', () => {
    // `component-test` is inferred by `@nx/cypress/plugin`; the generator only
    // writes the cypress config the plugin reads.
    it('should add project config with --target=<project>:<target>', async () => {
      await generateTestApplication(tree, {
        directory: 'fancy-app',
        zoneless: false,
        skipFormat: true,
      });

      await generateTestLibrary(tree, {
        directory: 'fancy-lib',
        skipFormat: true,
      });
      await componentGenerator(tree, {
        name: 'fancy-cmp',
        path: 'fancy-lib/src/lib/fancy-cmp/fancy-cmp',
        export: true,
        skipFormat: true,
      });
      projectGraph = {
        nodes: {
          'fancy-app': {
            name: 'fancy-app',
            type: 'app',
            data: {
              ...readProjectConfiguration(tree, 'fancy-app'),
            },
          },
          'fancy-lib': {
            name: 'fancy-lib',
            type: 'lib',
            data: {
              ...readProjectConfiguration(tree, 'fancy-lib'),
            },
          },
        } as any,
        dependencies: {
          'fancy-app': [
            {
              type: DependencyType.static,
              source: 'fancy-app',
              target: 'fancy-lib',
            },
          ],
        },
      };
      await cypressComponentConfiguration(tree, {
        project: 'fancy-lib',
        buildTarget: 'fancy-app:build',
        generateTests: false,
        skipFormat: true,
      });

      expect(
        tree.exists('fancy-lib/src/lib/fancy-cmp/fancy-cmp.component.cy.ts')
      ).toBeFalsy();
      expect(readTargets(tree, 'fancy-lib')['component-test']).toBeUndefined();
    });

    it('should add project config with --target=<project>:<target>:<config>', async () => {
      await generateTestApplication(tree, {
        directory: 'fancy-app',
        zoneless: false,
        skipFormat: true,
      });

      await generateTestLibrary(tree, {
        directory: 'fancy-lib',
        skipFormat: true,
      });
      await componentGenerator(tree, {
        name: 'fancy-cmp',
        path: 'fancy-lib/src/lib/fancy-cmp/fancy-cmp',
        export: true,
        skipFormat: true,
      });
      projectGraph = {
        nodes: {
          'fancy-app': {
            name: 'fancy-app',
            type: 'app',
            data: {
              ...readProjectConfiguration(tree, 'fancy-app'),
            },
          } as any,
          'fancy-lib': {
            name: 'fancy-lib',
            type: 'lib',
            data: {
              ...readProjectConfiguration(tree, 'fancy-lib'),
            } as any,
          },
        },
        dependencies: {
          'fancy-app': [
            {
              type: DependencyType.static,
              source: 'fancy-app',
              target: 'fancy-lib',
            },
          ],
        },
      };
      await cypressComponentConfiguration(tree, {
        project: 'fancy-lib',
        buildTarget: 'fancy-app:build:development',
        generateTests: false,
        skipFormat: true,
      });

      expect(
        tree.exists('fancy-lib/src/lib/fancy-cmp/fancy-cmp.component.cy.ts')
      ).toBeFalsy();
      expect(readTargets(tree, 'fancy-lib')['component-test']).toBeUndefined();
    });

    it('should not throw with invalid --build-target', async () => {
      await generateTestApplication(tree, {
        directory: 'fancy-app',
        zoneless: false,
        skipFormat: true,
      });

      await generateTestLibrary(tree, {
        directory: 'fancy-lib',
        skipFormat: true,
      });
      await componentGenerator(tree, {
        name: 'fancy-cmp',
        path: 'fancy-lib/src/lib/fancy-cmp/fancy-cmp/',
        export: true,
        skipFormat: true,
      });

      vi.clearAllMocks();

      const appConfig = readProjectConfiguration(tree, 'fancy-app');
      const buildTarget = appConfig.targets?.['build'];
      if (!buildTarget) {
        throw new Error('fancy-app has no build target');
      }
      buildTarget.executor = 'something/else';
      updateProjectConfiguration(tree, 'fancy-app', appConfig);
      projectGraph = {
        nodes: {
          'fancy-app': {
            name: 'fancy-app',
            type: 'app',
            data: {
              ...appConfig,
            } as any,
          },
          'fancy-lib': {
            name: 'fancy-lib',
            type: 'lib',
            data: {
              ...readProjectConfiguration(tree, 'fancy-lib'),
            } as any,
          },
        },
        dependencies: {
          'fancy-app': [
            {
              type: DependencyType.static,
              source: 'fancy-app',
              target: 'fancy-lib',
            },
          ],
        },
      };
      await cypressComponentConfiguration(tree, {
        project: 'fancy-lib',
        buildTarget: 'fancy-app:build',
        generateTests: false,
        skipFormat: true,
      });
    });

    it('should throw when no build target can be found', async () => {
      await generateTestApplication(tree, {
        directory: 'fancy-app',
        zoneless: false,
        skipFormat: true,
      });
      await generateTestLibrary(tree, {
        directory: 'fancy-lib',
        buildable: true,
        skipFormat: true,
      });

      // no edge between the lib and the app, so there is no app build target to borrow
      projectGraph = {
        nodes: {
          'fancy-app': {
            name: 'fancy-app',
            type: 'app',
            data: { ...readProjectConfiguration(tree, 'fancy-app') } as any,
          },
          'fancy-lib': {
            name: 'fancy-lib',
            type: 'lib',
            data: { ...readProjectConfiguration(tree, 'fancy-lib') } as any,
          },
        },
        dependencies: {},
      };

      await expect(
        cypressComponentConfiguration(tree, {
          project: 'fancy-lib',
          generateTests: false,
          skipFormat: true,
        })
      ).rejects.toThrow(
        'Unable to find a valid build configuration. Try passing in a target for an Angular app (e.g. --build-target=<project>:<target>[:<configuration>]).'
      );
    });

    it('should use own project config', async () => {
      await generateTestApplication(tree, {
        directory: 'fancy-app',
        bundler: 'webpack',
        zoneless: false,
        skipFormat: true,
      });
      await componentGenerator(tree, {
        name: 'fancy-cmp',
        path: 'fancy-app/src/lib/fancy-cmp/fancy-cmp',
        export: true,
        skipFormat: true,
      });
      projectGraph = {
        nodes: {
          'fancy-app': {
            name: 'fancy-app',
            type: 'app',
            data: {
              ...readProjectConfiguration(tree, 'fancy-app'),
            } as any,
          },
        },
        dependencies: {},
      };
      await cypressComponentConfiguration(tree, {
        project: 'fancy-app',
        generateTests: false,
        skipFormat: true,
      });

      expect(readTargets(tree, 'fancy-app')['component-test']).toBeUndefined();
    });

    it('should use the project graph to find the correct project config', async () => {
      await generateTestApplication(tree, {
        directory: 'fancy-app',
        bundler: 'webpack',
        zoneless: false,
        skipFormat: true,
      });

      await generateTestLibrary(tree, {
        directory: 'fancy-lib',
        skipFormat: true,
      });
      await componentGenerator(tree, {
        name: 'fancy-cmp',
        path: 'fancy-app/src/app/fancy-lib/fancy-lib',
        export: true,
        skipFormat: true,
      });
      tree.write(
        'fancy-app/src/app/blah.component.ts',
        `import {FancyCmpComponent} from '@something/fancy-lib'`
      );
      projectGraph = {
        nodes: {
          'fancy-app': {
            name: 'fancy-app',
            type: 'app',
            data: {
              ...readProjectConfiguration(tree, 'fancy-app'),
            } as any,
          },
          'fancy-lib': {
            name: 'fancy-lib',
            type: 'lib',
            data: {
              ...readProjectConfiguration(tree, 'fancy-lib'),
            } as any,
          },
        },
        dependencies: {
          'fancy-app': [
            {
              type: DependencyType.static,
              source: 'fancy-app',
              target: 'fancy-lib',
            },
          ],
        },
      };
      await cypressComponentConfiguration(tree, {
        project: 'fancy-lib',
        generateTests: false,
        skipFormat: true,
      });

      expect(readTargets(tree, 'fancy-lib')['component-test']).toBeUndefined();
    });
  });

  it('should setup angular specific configs', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {
        ...json.dependencies,
        'zone.js': '~0.16.0',
      };
      return json;
    });
    await generateTestLibrary(tree, {
      linter: 'eslint',
      directory: 'my-lib',
      skipFormat: true,
    });
    await setup(tree, {
      project: 'my-lib',
      name: 'something',
      standalone: false,
    });
    projectGraph = {
      nodes: {
        something: {
          name: 'something',
          type: 'app',
          data: {
            ...readProjectConfiguration(tree, 'something'),
          } as any,
        },
        'my-lib': {
          name: 'my-lib',
          type: 'lib',
          data: {
            ...readProjectConfiguration(tree, 'my-lib'),
          } as any,
        },
      },
      dependencies: {
        'my-lib': [
          {
            type: DependencyType.static,
            source: 'my-lib',
            target: 'something',
          },
        ],
      },
    };
    await cypressComponentConfiguration(tree, {
      project: 'my-lib',
      buildTarget: 'something:build',
      generateTests: true,
      skipFormat: true,
    });

    expect(tree.read('my-lib/cypress.config.ts', 'utf-8'))
      .toMatchInlineSnapshot(`
        "const { nxComponentTestingPreset } = require('@nx/angular/plugins/component-testing');
        const { defineConfig } = require('cypress');

        module.exports = defineConfig({
          component: nxComponentTestingPreset(__filename, { "buildTarget": "something:build" })
        });
        "
      `);
    expect(
      tree.read('my-lib/cypress/support/component.ts', 'utf-8')
    ).toMatchSnapshot('component.ts');
  });

  it('should disable justInTimeCompile on Cypress 14+', async () => {
    mockedInstalledCypressVersion.mockReturnValue(14);
    await generateTestLibrary(tree, { directory: 'my-lib', skipFormat: true });
    await setup(tree, {
      project: 'my-lib',
      name: 'something',
      standalone: false,
    });
    projectGraph = {
      nodes: {
        something: {
          name: 'something',
          type: 'app',
          data: { ...readProjectConfiguration(tree, 'something') } as any,
        },
        'my-lib': {
          name: 'my-lib',
          type: 'lib',
          data: { ...readProjectConfiguration(tree, 'my-lib') } as any,
        },
      },
      dependencies: {
        'my-lib': [
          {
            type: DependencyType.static,
            source: 'my-lib',
            target: 'something',
          },
        ],
      },
    };

    await cypressComponentConfiguration(tree, {
      project: 'my-lib',
      buildTarget: 'something:build',
      generateTests: false,
      skipFormat: true,
    });

    const config = tree.read('my-lib/cypress.config.ts', 'utf-8');
    // No explicit target carries `devServerTarget` any more, so the preset
    // call receives the build target directly.
    expect(config).toContain(
      '...nxComponentTestingPreset(__filename, { "buildTarget": "something:build" })'
    );
    expect(config).toContain('justInTimeCompile: false');
  });

  it('should work with simple components', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {
        ...json.dependencies,
        'zone.js': '~0.16.0',
      };
      return json;
    });
    await generateTestLibrary(tree, {
      directory: 'my-lib',
      skipFormat: true,
    });
    await setup(tree, {
      project: 'my-lib',
      name: 'something',
      standalone: false,
    });
    projectGraph = {
      nodes: {
        something: {
          name: 'something',
          type: 'app',
          data: {
            ...readProjectConfiguration(tree, 'something'),
          } as any,
        },
        'my-lib': {
          name: 'my-lib',
          type: 'lib',
          data: {
            ...readProjectConfiguration(tree, 'my-lib'),
          } as any,
        },
      },
      dependencies: {
        'my-lib': [
          {
            type: DependencyType.static,
            source: 'my-lib',
            target: 'something',
          },
        ],
      },
    };
    await cypressComponentConfiguration(tree, {
      project: 'my-lib',
      buildTarget: 'something:build',
      generateTests: true,
      skipFormat: true,
    });

    const [one, two, three] = getCmpsFromTree(tree, {
      basePath: 'my-lib/src/lib',
      name: 'something',
    });
    expect(one.cy).toMatchSnapshot();
    expect(two.cy).toMatchSnapshot();
    expect(three.cy).toMatchSnapshot();
  });

  it('should work with standalone component', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {
        ...json.dependencies,
        'zone.js': '~0.16.0',
      };
      return json;
    });
    await generateTestLibrary(tree, {
      directory: 'my-lib-standalone',
      skipFormat: true,
    });
    await setup(tree, {
      project: 'my-lib-standalone',
      name: 'something',
      standalone: true,
    });
    projectGraph = {
      nodes: {
        something: {
          name: 'something',
          type: 'app',
          data: {
            ...readProjectConfiguration(tree, 'something'),
          } as any,
        },
        'my-lib-standalone': {
          name: 'my-lib-standalone',
          type: 'lib',
          data: {
            ...readProjectConfiguration(tree, 'my-lib-standalone'),
          } as any,
        },
      },
      dependencies: {
        'my-lib-standalone': [
          {
            type: DependencyType.static,
            source: 'my-lib-standalone',
            target: 'something',
          },
        ],
      },
    };
    await cypressComponentConfiguration(tree, {
      project: 'my-lib-standalone',
      buildTarget: 'something:build',
      generateTests: true,
    });

    const [one, two, three] = getCmpsFromTree(tree, {
      basePath: 'my-lib-standalone/src/lib',
      name: 'something',
    });
    expect(one.cy).toMatchSnapshot();
    expect(two.cy).toMatchSnapshot();
    expect(three.cy).toMatchSnapshot();
  });

  it('should work with complex component', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {
        ...json.dependencies,
        'zone.js': '~0.16.0',
      };
      return json;
    });
    await generateTestLibrary(tree, {
      directory: 'with-inputs-cmp',
      skipFormat: true,
    });
    await setup(tree, {
      project: 'with-inputs-cmp',
      name: 'something',
      standalone: false,
      withInputs: true,
      basePath: 'with-inputs-cmp/src/lib',
    });
    projectGraph = {
      nodes: {
        something: {
          name: 'something',
          type: 'app',
          data: {
            ...readProjectConfiguration(tree, 'something'),
          } as any,
        },
        'with-inputs-cmp': {
          name: 'with-inputs-cmp',
          type: 'lib',
          data: {
            ...readProjectConfiguration(tree, 'with-inputs-cmp'),
          } as any,
        },
      },
      dependencies: {
        'with-inputs-cmp': [
          {
            type: DependencyType.static,
            source: 'with-inputs-cmp',
            target: 'something',
          },
        ],
      },
    };
    await cypressComponentConfiguration(tree, {
      project: 'with-inputs-cmp',
      buildTarget: 'something:build',
      generateTests: true,
      skipFormat: true,
    });

    const [one, two, three] = getCmpsFromTree(tree, {
      basePath: 'with-inputs-cmp/src/lib',
      name: 'something',
    });
    expect(one.cy).toMatchSnapshot();
    expect(two.cy).toMatchSnapshot();
    expect(three.cy).toMatchSnapshot();
  });

  it('should work with complex standalone component', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {
        ...json.dependencies,
        'zone.js': '~0.16.0',
      };
      return json;
    });
    await generateTestLibrary(tree, {
      directory: 'with-inputs-standalone-cmp',
      skipFormat: true,
    });
    await setup(tree, {
      project: 'with-inputs-standalone-cmp',
      name: 'something',
      standalone: true,
      withInputs: true,
      basePath: 'with-inputs-standalone-cmp/src/lib',
    });
    projectGraph = {
      nodes: {
        something: {
          name: 'something',
          type: 'app',
          data: {
            ...readProjectConfiguration(tree, 'something'),
          } as any,
        },
        'with-inputs-standalone-cmp': {
          name: 'with-inputs-standalone-cmp',
          type: 'lib',
          data: {
            ...readProjectConfiguration(tree, 'with-inputs-standalone-cmp'),
          } as any,
        },
      },
      dependencies: {
        'with-inputs-standalone-cmp': [
          {
            type: DependencyType.static,
            source: 'with-inputs-standalone-cmp',
            target: 'something',
          },
        ],
      },
    };
    await cypressComponentConfiguration(tree, {
      project: 'with-inputs-standalone-cmp',
      buildTarget: 'something:build',
      generateTests: true,
    });

    const [one, two, three] = getCmpsFromTree(tree, {
      basePath: 'with-inputs-standalone-cmp/src/lib',
      name: 'something',
    });
    expect(one.cy).toMatchSnapshot();
    expect(two.cy).toMatchSnapshot();
    expect(three.cy).toMatchSnapshot();
  });

  it('should work with secondary entry point libs', async () => {
    await generateTestApplication(tree, {
      directory: 'my-cool-app',
      zoneless: false,
      skipFormat: true,
    });
    await generateTestLibrary(tree, {
      directory: 'secondary',
      buildable: true,
      skipFormat: true,
    });
    await librarySecondaryEntryPointGenerator(tree, {
      name: 'button',
      library: 'secondary',
      skipFormat: true,
    });
    await componentGenerator(tree, {
      name: 'fancy-button',
      path: 'secondary/src/lib/button/fancy-button',
      skipFormat: true,
    });
    await componentGenerator(tree, {
      name: 'standalone-fancy-button',
      path: 'secondary/src/lib/button/standalone-fancy-button',
      standalone: true,
      skipFormat: true,
    });
    projectGraph = {
      nodes: {
        'my-cool-app': {
          name: 'my-cool-app',
          type: 'app',
          data: {
            ...readProjectConfiguration(tree, 'my-cool-app'),
          } as any,
        },
        secondary: {
          name: 'secondary',
          type: 'lib',
          data: {
            ...readProjectConfiguration(tree, 'secondary'),
          } as any,
        },
      },
      dependencies: {},
    };
    await cypressComponentConfiguration(tree, {
      generateTests: true,
      project: 'secondary',
      buildTarget: 'my-cool-app:build',
      skipFormat: true,
    });

    expect(
      tree.read('secondary/src/lib/button/fancy-button.cy.ts', 'utf-8')
    ).toMatchSnapshot();
    expect(
      tree.read(
        'secondary/src/lib/button/standalone-fancy-button.cy.ts',
        'utf-8'
      )
    ).toMatchSnapshot();
  });

  it('should not overwrite existing component test', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {
        ...json.dependencies,
        'zone.js': '~0.16.0',
      };
      return json;
    });
    await generateTestLibrary(tree, {
      directory: 'cool-lib',
      flat: true,
      skipFormat: true,
    });
    await setup(tree, { project: 'cool-lib', name: 'abc', standalone: false });
    tree.write(
      'cool-lib/src/lib/abc-one/abc-one.cy.ts',
      `const msg = 'should not overwrite abc-one';`
    );
    tree.write(
      'cool-lib/src/lib/abc-two/abc-two.cy.ts',
      `const msg = 'should not overwrite abc-two';`
    );
    tree.write(
      'cool-lib/src/lib/abc-three/abc-three.cy.ts',
      `const msg = 'should not overwrite abc-three';`
    );
    projectGraph = {
      nodes: {
        abc: {
          name: 'abc',
          type: 'app',
          data: {
            ...readProjectConfiguration(tree, 'abc'),
          } as any,
        },
        'cool-lib': {
          name: 'cool-lib',
          type: 'lib',
          data: {
            ...readProjectConfiguration(tree, 'cool-lib'),
          } as any,
        },
      },
      dependencies: {},
    };
    await cypressComponentConfiguration(tree, {
      project: 'cool-lib',
      buildTarget: 'abc:build',
      generateTests: true,
      skipFormat: true,
    });

    const [one, two, three] = getCmpsFromTree(tree, {
      name: 'abc',
      basePath: 'cool-lib/src/lib',
    });
    expect(one.cy).toMatchInlineSnapshot(
      `"const msg = 'should not overwrite abc-one';"`
    );
    expect(two.cy).toMatchInlineSnapshot(
      `"const msg = 'should not overwrite abc-two';"`
    );
    expect(three.cy).toMatchInlineSnapshot(
      `"const msg = 'should not overwrite abc-three';"`
    );
  });

  it('should generate a zoneless support file for zoneless applications with cypress 15.8.0+', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {
        ...json.dependencies,
        cypress: '15.8.0',
      };
      return json;
    });
    await generateTestApplication(tree, {
      linter: 'eslint',
      directory: 'zoneless-app',
      bundler: 'webpack',
      skipFormat: true,
    });
    // Apps are zoneless by default, no need to modify

    projectGraph = {
      nodes: {
        'zoneless-app': {
          name: 'zoneless-app',
          type: 'app',
          data: { ...readProjectConfiguration(tree, 'zoneless-app') } as any,
        },
      },
      dependencies: {},
    };
    useAngularSupportedByCypress(tree);
    await cypressComponentConfiguration(tree, {
      project: 'zoneless-app',
      generateTests: false,
      skipFormat: true,
    });

    expect(tree.read('zoneless-app/cypress/support/component.ts', 'utf-8'))
      .toMatchInlineSnapshot(`
        "import { mount } from 'cypress/angular-zoneless';
        // ***********************************************************
        // This example support/component.ts is processed and
        // loaded automatically before your test files.
        //
        // This is a great place to put global configuration and
        // behavior that modifies Cypress.
        //
        // You can change the location of this file or turn off
        // automatically serving support files with the
        // 'supportFile' configuration option.
        //
        // You can read more here:
        // https://on.cypress.io/configuration
        // ***********************************************************

        // Import commands.ts using ES2015 syntax:
        import './commands';

        // add component testing only related command here, such as mount
        declare global {
          // eslint-disable-next-line @typescript-eslint/no-namespace
          namespace Cypress {
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            interface Chainable<Subject> {
              mount: typeof mount;
            }
          }
        }

        Cypress.Commands.add('mount', mount);"
      `);
  });

  it('should generate a zoneless support file for zoneless libraries with cypress 15.8.0+', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {
        ...json.dependencies,
        cypress: '15.8.0',
      };
      return json;
    });
    await generateTestLibrary(tree, {
      linter: 'eslint',
      directory: 'zoneless-lib',
      skipFormat: true,
    });

    projectGraph = {
      nodes: {
        'zoneless-lib': {
          name: 'zoneless-lib',
          type: 'lib',
          data: { ...readProjectConfiguration(tree, 'zoneless-lib') } as any,
        },
      },
      dependencies: {},
    };
    useAngularSupportedByCypress(tree);
    await cypressComponentConfiguration(tree, {
      project: 'zoneless-lib',
      buildTarget: 'zoneless-lib:build',
      generateTests: false,
      skipFormat: true,
    });

    expect(tree.read('zoneless-lib/cypress/support/component.ts', 'utf-8'))
      .toMatchInlineSnapshot(`
        "import { mount } from 'cypress/angular-zoneless';
        // ***********************************************************
        // This example support/component.ts is processed and
        // loaded automatically before your test files.
        //
        // This is a great place to put global configuration and
        // behavior that modifies Cypress.
        //
        // You can change the location of this file or turn off
        // automatically serving support files with the
        // 'supportFile' configuration option.
        //
        // You can read more here:
        // https://on.cypress.io/configuration
        // ***********************************************************

        // Import commands.ts using ES2015 syntax:
        import './commands';

        // add component testing only related command here, such as mount
        declare global {
          // eslint-disable-next-line @typescript-eslint/no-namespace
          namespace Cypress {
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            interface Chainable<Subject> {
              mount: typeof mount;
            }
          }
        }

        Cypress.Commands.add('mount', mount);"
      `);
  });

  it('should import mount from cypress/angular for zoneless applications with cypress 16+', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {
        ...json.dependencies,
        cypress: '16.0.0',
      };
      return json;
    });
    await generateTestApplication(tree, {
      directory: 'zoneless-app',
      bundler: 'webpack',
      skipFormat: true,
    });
    // Apps are zoneless by default, no need to modify

    projectGraph = {
      nodes: {
        'zoneless-app': {
          name: 'zoneless-app',
          type: 'app',
          data: { ...readProjectConfiguration(tree, 'zoneless-app') } as any,
        },
      },
      dependencies: {},
    };

    useAngularSupportedByCypress(tree);
    await cypressComponentConfiguration(tree, {
      project: 'zoneless-app',
      generateTests: false,
      skipFormat: true,
    });

    expect(
      tree.read('zoneless-app/cypress/support/component.ts', 'utf-8')
    ).toContain(`import { mount } from 'cypress/angular';`);
  });

  it('should generate component tests for a zone-based application on cypress 16 without @angular/platform-browser-dynamic', async () => {
    mockedInstalledCypressVersion.mockReturnValue(16);
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {
        ...json.dependencies,
        cypress: '16.0.0',
      };
      return json;
    });
    await generateTestApplication(tree, {
      directory: 'zone-app',
      bundler: 'webpack',
      zoneless: false,
      skipFormat: true,
    });
    await componentGenerator(tree, {
      name: 'fancy-cmp',
      path: 'zone-app/src/app/fancy-cmp/fancy-cmp',
      skipFormat: true,
    });
    projectGraph = {
      nodes: {
        'zone-app': {
          name: 'zone-app',
          type: 'app',
          data: { ...readProjectConfiguration(tree, 'zone-app') } as any,
        },
      },
      dependencies: {},
    };

    useAngularSupportedByCypress(tree);
    await cypressComponentConfiguration(tree, {
      project: 'zone-app',
      generateTests: true,
      skipFormat: true,
    });

    expect(
      tree.read('zone-app/cypress/support/component.ts', 'utf-8')
    ).toContain(`import { mount } from 'cypress/angular';`);
    expect(tree.exists('zone-app/src/app/fancy-cmp/fancy-cmp.cy.ts')).toBe(
      true
    );
    const { dependencies, devDependencies } = readJson(tree, 'package.json');
    expect(dependencies['@angular/platform-browser-dynamic']).toBeUndefined();
    expect(
      devDependencies['@angular/platform-browser-dynamic']
    ).toBeUndefined();
  });

  it('should import mount from cypress/angular when the installed cypress 16 satisfies a range spanning majors', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {
        ...json.dependencies,
        cypress: '>=15.20.1 <17',
      };
      return json;
    });
    tree.write(
      'node_modules/cypress/package.json',
      JSON.stringify({ name: 'cypress', version: '16.0.0' })
    );
    await generateTestApplication(tree, {
      directory: 'zoneless-app',
      bundler: 'webpack',
      skipFormat: true,
    });

    projectGraph = {
      nodes: {
        'zoneless-app': {
          name: 'zoneless-app',
          type: 'app',
          data: { ...readProjectConfiguration(tree, 'zoneless-app') } as any,
        },
      },
      dependencies: {},
    };

    useAngularSupportedByCypress(tree);
    await cypressComponentConfiguration(tree, {
      project: 'zoneless-app',
      generateTests: false,
      skipFormat: true,
    });

    expect(
      tree.read('zoneless-app/cypress/support/component.ts', 'utf-8')
    ).toContain(`import { mount } from 'cypress/angular';`);
  });

  it.each([
    ['nothing is installed', null],
    ['16.0.0-beta.1 is installed', '16.0.0-beta.1'],
  ])(
    'should import mount from cypress/angular when a cypress 16 prerelease range is declared and %s',
    async (_, installed) => {
      updateJson(tree, 'package.json', (json) => {
        json.dependencies = {
          ...json.dependencies,
          cypress: '^16.0.0-beta.1',
        };
        return json;
      });
      if (installed) {
        tree.write(
          'node_modules/cypress/package.json',
          JSON.stringify({ name: 'cypress', version: installed })
        );
      }
      await generateTestApplication(tree, {
        directory: 'zoneless-app',
        bundler: 'webpack',
        skipFormat: true,
      });

      projectGraph = {
        nodes: {
          'zoneless-app': {
            name: 'zoneless-app',
            type: 'app',
            data: { ...readProjectConfiguration(tree, 'zoneless-app') } as any,
          },
        },
        dependencies: {},
      };

      useAngularSupportedByCypress(tree);
      await cypressComponentConfiguration(tree, {
        project: 'zoneless-app',
        generateTests: false,
        skipFormat: true,
      });

      expect(
        tree.read('zoneless-app/cypress/support/component.ts', 'utf-8')
      ).toContain(`import { mount } from 'cypress/angular';`);
    }
  );

  it('should import mount from cypress/angular when a range spanning majors is declared and cypress is not installed', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {
        ...json.dependencies,
        cypress: '>=15.20.1 <17',
      };
      return json;
    });
    await generateTestApplication(tree, {
      directory: 'zoneless-app',
      bundler: 'webpack',
      skipFormat: true,
    });

    projectGraph = {
      nodes: {
        'zoneless-app': {
          name: 'zoneless-app',
          type: 'app',
          data: { ...readProjectConfiguration(tree, 'zoneless-app') } as any,
        },
      },
      dependencies: {},
    };

    useAngularSupportedByCypress(tree);
    await cypressComponentConfiguration(tree, {
      project: 'zoneless-app',
      generateTests: false,
      skipFormat: true,
    });

    expect(
      tree.read('zoneless-app/cypress/support/component.ts', 'utf-8')
    ).toContain(`import { mount } from 'cypress/angular';`);
  });

  it.each(['>=14 <15.10', '<16 >=15.8.0'])(
    'should generate a zoneless support file when the declared range %s reaches 15.8.0 and cypress is not installed',
    async (range) => {
      updateJson(tree, 'package.json', (json) => {
        json.dependencies = {
          ...json.dependencies,
          cypress: range,
        };
        return json;
      });
      await generateTestApplication(tree, {
        directory: 'zoneless-app',
        bundler: 'webpack',
        skipFormat: true,
      });

      projectGraph = {
        nodes: {
          'zoneless-app': {
            name: 'zoneless-app',
            type: 'app',
            data: { ...readProjectConfiguration(tree, 'zoneless-app') } as any,
          },
        },
        dependencies: {},
      };

      useAngularSupportedByCypress(tree);
      await cypressComponentConfiguration(tree, {
        project: 'zoneless-app',
        generateTests: false,
        skipFormat: true,
      });

      expect(
        tree.read('zoneless-app/cypress/support/component.ts', 'utf-8')
      ).toContain(`import { mount } from 'cypress/angular-zoneless';`);
    }
  );

  it('should throw an error when the application is zoneless and the declared cypress range is capped below 15.8.0', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {
        ...json.dependencies,
        cypress: '>=14 <15.8',
      };
      return json;
    });
    await generateTestApplication(tree, {
      directory: 'zoneless-app',
      bundler: 'webpack',
      skipFormat: true,
    });

    projectGraph = {
      nodes: {
        'zoneless-app': {
          name: 'zoneless-app',
          type: 'app',
          data: { ...readProjectConfiguration(tree, 'zoneless-app') } as any,
        },
      },
      dependencies: {},
    };
    useAngularSupportedByCypress(tree);
    await expect(
      cypressComponentConfiguration(tree, {
        project: 'zoneless-app',
        generateTests: false,
        skipFormat: true,
      })
    ).rejects.toThrow(/zoneless.*>=14 <15\.8/i);
  });

  it('should throw an error when the application is zoneless and the installed cypress is below 15.8.0 in a range reaching it', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {
        ...json.dependencies,
        cypress: '>=14 <15.10',
      };
      return json;
    });
    tree.write(
      'node_modules/cypress/package.json',
      JSON.stringify({ name: 'cypress', version: '15.7.0' })
    );
    await generateTestApplication(tree, {
      directory: 'zoneless-app',
      bundler: 'webpack',
      skipFormat: true,
    });

    projectGraph = {
      nodes: {
        'zoneless-app': {
          name: 'zoneless-app',
          type: 'app',
          data: { ...readProjectConfiguration(tree, 'zoneless-app') } as any,
        },
      },
      dependencies: {},
    };
    useAngularSupportedByCypress(tree);
    await expect(
      cypressComponentConfiguration(tree, {
        project: 'zoneless-app',
        generateTests: false,
        skipFormat: true,
      })
    ).rejects.toThrow(/zoneless.*15\.7\.0/i);
  });

  it('should throw an error when the application is zoneless and cypress version is less than 15.8.0', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {
        ...json.dependencies,
        cypress: '15.7.0',
      };
      return json;
    });
    await generateTestApplication(tree, {
      directory: 'zoneless-app',
      bundler: 'webpack',
      skipFormat: true,
    });
    // Apps are zoneless by default, no need to modify

    projectGraph = {
      nodes: {
        'zoneless-app': {
          name: 'zoneless-app',
          type: 'app',
          data: { ...readProjectConfiguration(tree, 'zoneless-app') } as any,
        },
      },
      dependencies: {},
    };
    useAngularSupportedByCypress(tree);
    await expect(
      cypressComponentConfiguration(tree, {
        project: 'zoneless-app',
        generateTests: false,
        skipFormat: true,
      })
    ).rejects.toThrow(/zoneless/i);
  });

  it('should throw an error when the library is in a zoneless workspace and cypress version is less than 15.8.0', async () => {
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = {
        ...json.dependencies,
        cypress: '15.7.0',
      };
      return json;
    });
    await generateTestLibrary(tree, {
      directory: 'zoneless-lib',
      skipFormat: true,
    });

    projectGraph = {
      nodes: {
        'zoneless-lib': {
          name: 'zoneless-lib',
          type: 'lib',
          data: { ...readProjectConfiguration(tree, 'zoneless-lib') } as any,
        },
      },
      dependencies: {},
    };
    useAngularSupportedByCypress(tree);
    await expect(
      cypressComponentConfiguration(tree, {
        project: 'zoneless-lib',
        generateTests: false,
        skipFormat: true,
      })
    ).rejects.toThrow(/zoneless/i);
  });

  it('should throw an error when the cypress version does not support the angular version', async () => {
    // this cypress version also fails the zoneless check, which the angular
    // version check must take precedence over
    updateJson(tree, 'package.json', (json) => {
      json.dependencies = { ...json.dependencies, cypress: '15.7.0' };
      return json;
    });
    await generateTestApplication(tree, {
      directory: 'zoneless-app',
      bundler: 'webpack',
      skipFormat: true,
    });

    projectGraph = {
      nodes: {
        'zoneless-app': {
          name: 'zoneless-app',
          type: 'app',
          data: { ...readProjectConfiguration(tree, 'zoneless-app') } as any,
        },
      },
      dependencies: {},
    };
    await expect(
      cypressComponentConfiguration(tree, {
        project: 'zoneless-app',
        generateTests: false,
        skipFormat: true,
      })
    ).rejects.toThrow(/requires Cypress 16\.4\.0 or higher/);
  });
});

async function setup(
  tree: Tree,
  options: {
    name: string;
    project: string;
    standalone?: boolean;
    withInputs?: boolean;
    basePath?: string;
  }
) {
  await generateTestApplication(tree, {
    directory: options.name,
    standalone: options.standalone,
    skipFormat: true,
  });
  for (const name of [
    `${options.name}-one`,
    `${options.name}-two`,
    `${options.name}-three`,
  ]) {
    await componentGenerator(tree, {
      path: `${options.project}/src/lib/${name}/${name}`,
      name,
      skipFormat: true,
    });

    if (options.withInputs) {
      if (!options.basePath) {
        throw new Error('basePath is required when withInputs is set');
      }
      const cmpPath = joinPathFragments(options.basePath, name, `${name}.ts`);
      const oldContent = readFile(tree, cmpPath);

      const newContent = oldContent.replace(
        'constructor()',
        `
  @Input('buttonType') type = 'button';
  @Input() style: 'default' | 'fancy' | 'link' = 'default';
  @Input() age?: number;
  @Input() isOn = false;
  @Input() message: string | undefined;
  @Input() anotherProp: any;
  @Input() anotherNeverProp: never;

  constructor()`
      );

      tree.write(cmpPath, newContent);
    }
  }
}

function getCmpsFromTree(
  tree: Tree,
  options: { basePath: string; name: string }
) {
  return [
    `${options.name}-one`,
    `${options.name}-two`,
    `${options.name}-three`,
  ].map((n) => {
    expect(
      tree.exists(joinPathFragments(options.basePath, n, `${n}.ts`))
    ).toBeTruthy();
    expect(
      tree.exists(joinPathFragments(options.basePath, n, `${n}.cy.ts`))
    ).toBeTruthy();
    return {
      cmp: tree.read(
        joinPathFragments(options.basePath, n, `${n}.ts`),
        'utf-8'
      ),
      cy: tree.read(
        joinPathFragments(options.basePath, n, `${n}.cy.ts`),
        'utf-8'
      ),
    };
  });
}

function readFile(tree: Tree, path: string): string {
  const content = tree.read(path, 'utf-8');
  if (content === null) throw new Error(`${path} not found`);
  return content;
}
