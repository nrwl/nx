import type { Mock } from 'vitest';
import { getInstalledCypressMajorVersion } from '@nx/cypress/internal';
import { DependencyType } from '@nx/devkit/graph-plugins';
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
import { applicationGenerator } from '../application/application';
import { componentGenerator } from '../component/component';
import { libraryGenerator } from '../library/library';
import { cypressComponentConfigGenerator } from './cypress-component-configuration';

let projectGraph: ProjectGraph;
const mocks = vi.hoisted(() => ({
  createProjectGraphAsync: vi.fn().mockImplementation(async () => projectGraph),
  getInstalledCypressMajorVersion: vi.fn(),
}));
vi.mock('@nx/devkit/project-graph', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/project-graph')),
  createProjectGraphAsync: mocks.createProjectGraphAsync,
}));
vi.mock('@nx/cypress/internal', async () => ({
  ...(await vi.importActual<any>('@nx/cypress/internal')),
  getInstalledCypressMajorVersion: mocks.getInstalledCypressMajorVersion,
}));
// The generator `require`s @nx/cypress/internal, which reaches @nx/devkit on
// the CJS channel; register devkit first so cypress loads the mocked copy.
const cjsRequire = createRequire(import.meta.url);
mockCjsModule(import.meta.url, '@nx/devkit/project-graph', {
  ...cjsRequire('@nx/devkit/project-graph'),
  createProjectGraphAsync: mocks.createProjectGraphAsync,
});
mockCjsModule(import.meta.url, '@nx/cypress/internal', {
  ...cjsRequire('@nx/cypress/internal'),
  getInstalledCypressMajorVersion: mocks.getInstalledCypressMajorVersion,
});
// nested code imports graph from the repo, which might have innacurate graph version
vi.mock('nx/src/project-graph/project-graph', async () => ({
  ...(await vi.importActual<any>('nx/src/project-graph/project-graph')),
  readCachedProjectGraph: vi.fn().mockImplementation(() => projectGraph),
}));

describe('React:CypressComponentTestConfiguration', () => {
  let tree: Tree;
  let mockedInstalledCypressVersion: Mock<
    ReturnType<typeof getInstalledCypressMajorVersion>
  > = getInstalledCypressMajorVersion as never;
  // TODO(@jaysoo): Turn this back to adding the plugin

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace();

    projectGraph = {
      nodes: {},
      dependencies: {},
    };

    mockedInstalledCypressVersion.mockReturnValue(14);
  });

  afterAll(() => {
    vi.clearAllMocks();
  });

  it('should generate cypress config with vite', async () => {
    await applicationGenerator(tree, {
      e2eTestRunner: 'none',
      linter: 'eslint',
      skipFormat: true,
      style: 'scss',
      unitTestRunner: 'none',
      directory: 'my-app',
      bundler: 'vite',
    });
    await libraryGenerator(tree, {
      linter: 'eslint',
      directory: 'some-lib',
      skipFormat: true,
      skipTsConfig: false,
      style: 'scss',
      unitTestRunner: 'none',
      component: true,
    });

    projectGraph = {
      nodes: {
        'my-app': {
          name: 'my-app',
          type: 'app',
          data: {
            ...readProjectConfiguration(tree, 'my-app'),
          } as any,
        },
        'some-lib': {
          name: 'some-lib',
          type: 'lib',
          data: {
            ...readProjectConfiguration(tree, 'some-lib'),
          } as any,
        },
      },
      dependencies: {
        'my-app': [
          { type: DependencyType.static, source: 'my-app', target: 'some-lib' },
        ],
      },
    };

    await cypressComponentConfigGenerator(tree, {
      project: 'some-lib',
      generateTests: false,
      buildTarget: 'my-app:build',
    });

    const config = tree.read('some-lib/cypress.config.ts', 'utf-8');
    expect(config).toMatchSnapshot();
  });

  it('should generate cypress component test config with --build-target', async () => {
    await applicationGenerator(tree, {
      e2eTestRunner: 'none',
      linter: 'eslint',
      skipFormat: true,
      style: 'scss',
      unitTestRunner: 'none',
      directory: 'my-app',
      bundler: 'vite',
    });
    await libraryGenerator(tree, {
      linter: 'eslint',
      directory: 'some-lib',
      skipFormat: true,
      skipTsConfig: false,
      style: 'scss',
      unitTestRunner: 'none',
      component: true,
    });
    // --build-target still needs the graph to parse the target string
    projectGraph = {
      nodes: {
        'my-app': {
          name: 'my-app',
          type: 'app',
          data: {
            ...readProjectConfiguration(tree, 'my-app'),
          } as any,
        },
        'some-lib': {
          name: 'some-lib',
          type: 'lib',
          data: {
            ...readProjectConfiguration(tree, 'some-lib'),
          } as any,
        },
      },
      dependencies: {
        'my-app': [
          { type: DependencyType.static, source: 'my-app', target: 'some-lib' },
        ],
      },
    };

    await cypressComponentConfigGenerator(tree, {
      project: 'some-lib',
      generateTests: false,
      buildTarget: 'my-app:build',
    });

    const config = tree.read('some-lib/cypress.config.ts', 'utf-8');
    expect(config).toMatchSnapshot();

    expect(
      readProjectConfiguration(tree, 'some-lib').targets['component-test']
    ).toBeUndefined();
  });

  it('should generate cypress component test config with project graph', async () => {
    await applicationGenerator(tree, {
      e2eTestRunner: 'none',
      linter: 'eslint',
      skipFormat: true,
      style: 'scss',
      unitTestRunner: 'none',
      directory: 'my-app',
      bundler: 'vite',
    });
    await libraryGenerator(tree, {
      linter: 'eslint',
      directory: 'some-lib',
      skipFormat: true,
      skipTsConfig: false,
      style: 'scss',
      unitTestRunner: 'none',
      component: true,
    });

    projectGraph = {
      nodes: {
        'my-app': {
          name: 'my-app',
          type: 'app',
          data: {
            ...readProjectConfiguration(tree, 'my-app'),
          } as any,
        },
        'some-lib': {
          name: 'some-lib',
          type: 'lib',
          data: {
            ...readProjectConfiguration(tree, 'some-lib'),
          } as any,
        },
      },
      dependencies: {
        'my-app': [
          { type: DependencyType.static, source: 'my-app', target: 'some-lib' },
        ],
      },
    };

    await cypressComponentConfigGenerator(tree, {
      project: 'some-lib',
      generateTests: false,
    });

    const config = tree.read('some-lib/cypress.config.ts', 'utf-8');
    expect(config).toMatchSnapshot();

    expect(
      readProjectConfiguration(tree, 'some-lib').targets['component-test']
    ).toBeUndefined();
  });

  it('should install the vite dev server when the bundler is inferred from the build target', async () => {
    await applicationGenerator(tree, {
      e2eTestRunner: 'none',
      linter: 'eslint',
      skipFormat: true,
      style: 'scss',
      unitTestRunner: 'none',
      directory: 'my-app',
      bundler: 'vite',
    });
    await libraryGenerator(tree, {
      linter: 'eslint',
      directory: 'some-lib',
      skipFormat: true,
      skipTsConfig: false,
      style: 'scss',
      unitTestRunner: 'none',
      component: true,
    });
    projectGraph = {
      nodes: {
        'my-app': {
          name: 'my-app',
          type: 'app',
          data: {
            ...readProjectConfiguration(tree, 'my-app'),
          } as any,
        },
        'some-lib': {
          name: 'some-lib',
          type: 'lib',
          data: {
            ...readProjectConfiguration(tree, 'some-lib'),
          } as any,
        },
      },
      dependencies: {
        'my-app': [
          { type: DependencyType.static, source: 'my-app', target: 'some-lib' },
        ],
      },
    };

    await cypressComponentConfigGenerator(tree, {
      project: 'some-lib',
      generateTests: false,
    });

    const { devDependencies } = readJson(tree, 'package.json');
    expect(devDependencies['@cypress/vite-dev-server']).toBeDefined();
    expect(devDependencies['@cypress/webpack-dev-server']).toBeUndefined();
  });

  it('should reject cypress 16 with a vite below 8', async () => {
    await applicationGenerator(tree, {
      e2eTestRunner: 'none',
      linter: 'eslint',
      skipFormat: true,
      style: 'scss',
      unitTestRunner: 'none',
      directory: 'my-app',
      bundler: 'vite',
    });
    await libraryGenerator(tree, {
      linter: 'eslint',
      directory: 'some-lib',
      skipFormat: true,
      skipTsConfig: false,
      style: 'scss',
      unitTestRunner: 'none',
      component: true,
    });
    projectGraph = {
      nodes: {
        'my-app': {
          name: 'my-app',
          type: 'app',
          data: {
            ...readProjectConfiguration(tree, 'my-app'),
          } as any,
        },
        'some-lib': {
          name: 'some-lib',
          type: 'lib',
          data: {
            ...readProjectConfiguration(tree, 'some-lib'),
          } as any,
        },
      },
      dependencies: {},
    };
    updateJson(tree, 'package.json', (json) => {
      for (const section of ['dependencies', 'devDependencies'] as const) {
        if (json[section]?.vite) {
          json[section].vite = '^7.0.0';
        }
      }
      json.devDependencies = { ...json.devDependencies, cypress: '^16.0.0' };
      return json;
    });
    tree.write(
      'node_modules/cypress/package.json',
      JSON.stringify({ name: 'cypress', version: '16.0.0' })
    );

    await expect(
      cypressComponentConfigGenerator(tree, {
        project: 'some-lib',
        generateTests: false,
        buildTarget: 'my-app:build',
        bundler: 'vite',
      })
    ).rejects.toThrow(
      'Cypress 16 component testing requires Vite 8. Found Vite 7.0.0. Update Vite to 8 or use Cypress 15.'
    );
  });

  it('should generate cypress component test config with webpack', async () => {
    await applicationGenerator(tree, {
      e2eTestRunner: 'none',
      linter: 'eslint',
      skipFormat: true,
      style: 'scss',
      unitTestRunner: 'none',
      directory: 'my-app',
      bundler: 'webpack',
    });
    await libraryGenerator(tree, {
      linter: 'eslint',
      directory: 'some-lib',
      skipFormat: true,
      skipTsConfig: false,
      style: 'scss',
      unitTestRunner: 'none',
      component: true,
    });

    projectGraph = {
      nodes: {
        'my-app': {
          name: 'my-app',
          type: 'app',
          data: {
            ...readProjectConfiguration(tree, 'my-app'),
          } as any,
        },
        'some-lib': {
          name: 'some-lib',
          type: 'lib',
          data: {
            ...readProjectConfiguration(tree, 'some-lib'),
          } as any,
        },
      },
      dependencies: {
        'my-app': [
          { type: DependencyType.static, source: 'my-app', target: 'some-lib' },
        ],
      },
    };

    await cypressComponentConfigGenerator(tree, {
      project: 'some-lib',
      generateTests: false,
    });

    const config = tree.read('some-lib/cypress.config.ts', 'utf-8');
    expect(config).toMatchSnapshot();

    expect(
      readProjectConfiguration(tree, 'some-lib').targets['component-test']
    ).toBeUndefined();
  });
  it('should generate tests for existing tsx components', async () => {
    await applicationGenerator(tree, {
      e2eTestRunner: 'none',
      linter: 'eslint',
      skipFormat: true,
      style: 'scss',
      unitTestRunner: 'none',
      directory: 'my-app',
      bundler: 'vite',
    });
    await libraryGenerator(tree, {
      linter: 'eslint',
      directory: 'some-lib',
      skipFormat: true,
      skipTsConfig: false,
      style: 'scss',
      unitTestRunner: 'jest',
      component: true,
    });
    await componentGenerator(tree, {
      name: 'another-cmp',
      path: 'some-lib/src/lib/another-cmp/another-cmp',
      style: 'scss',
    });

    await cypressComponentConfigGenerator(tree, {
      project: 'some-lib',
      generateTests: true,
      buildTarget: 'my-app:build',
    });

    expect(tree.exists('some-lib/src/lib/some-lib.cy.tsx')).toBeTruthy();
    const compTest = tree.read('some-lib/src/lib/some-lib.cy.tsx', 'utf-8');
    expect(compTest).toMatchSnapshot();
    expect(tree.exists('some-lib/src/lib/some-lib.cy.tsx')).toBeTruthy();
    const compTestNested = tree.read(
      'some-lib/src/lib/another-cmp/another-cmp.cy.tsx',
      'utf-8'
    );
    expect(compTestNested).toMatchSnapshot();
    expect(
      tree.exists('some-lib/src/lib/another-cmp/another-cmp.spec.cy.tsx')
    ).toBeFalsy();
  });
  it('should generate tests for existing js components', async () => {
    await applicationGenerator(tree, {
      e2eTestRunner: 'none',
      linter: 'eslint',
      skipFormat: true,
      style: 'scss',
      unitTestRunner: 'none',
      directory: 'my-app',
      bundler: 'vite',
    });
    await libraryGenerator(tree, {
      linter: 'eslint',
      directory: 'some-lib',
      skipFormat: true,
      skipTsConfig: false,
      style: 'scss',
      unitTestRunner: 'jest',
      js: true,
    });
    await componentGenerator(tree, {
      name: 'some-cmp',
      path: 'some-lib/src/lib/some-cmp.js',
      style: 'scss',
    });
    await componentGenerator(tree, {
      name: 'another-cmp',
      path: 'some-lib/src/lib/another-cmp/another-cmp.js',
      style: 'scss',
    });

    await cypressComponentConfigGenerator(tree, {
      project: 'some-lib',
      generateTests: true,
      buildTarget: 'my-app:build',
    });

    expect(tree.exists('some-lib/src/lib/some-cmp.cy.js')).toBeTruthy();
    const compTest = tree.read('some-lib/src/lib/some-cmp.cy.js', 'utf-8');
    expect(compTest).toMatchSnapshot();
    expect(
      tree.exists('some-lib/src/lib/another-cmp/another-cmp.cy.js')
    ).toBeTruthy();
    const compTestNested = tree.read(
      'some-lib/src/lib/another-cmp/another-cmp.cy.js',
      'utf-8'
    );
    expect(compTestNested).toMatchSnapshot();
    expect(
      tree.exists('some-lib/src/lib/another-cmp/another-cmp.spec.cy.js')
    ).toBeFalsy();
  });

  it.each([
    {
      buildTarget: 'my-app:build',
      keepViteConfig: true,
      error:
        '"my-app:build" is not one. It uses the "@nx/webpack:webpack" executor. Convert it to an inferred target first, for example with "nx g @nx/workspace:infer-targets --project=my-app".',
    },
    {
      buildTarget: undefined,
      keepViteConfig: true,
      error:
        '"my-app:build" is not one. It uses the "@nx/webpack:webpack" executor. Convert it to an inferred target first, for example with "nx g @nx/workspace:infer-targets --project=my-app".',
    },
    {
      buildTarget: undefined,
      keepViteConfig: false,
      error:
        'Unable to find a build target inferred by @nx/vite/plugin or @nx/webpack/plugin for project "some-lib"',
    },
  ])(
    'should throw when the build target is not inferred by the vite or webpack plugin (--build-target=$buildTarget, vite config: $keepViteConfig)',
    async ({ buildTarget, keepViteConfig, error }) => {
      await applicationGenerator(tree, {
        e2eTestRunner: 'none',
        linter: 'eslint',
        skipFormat: true,
        style: 'scss',
        unitTestRunner: 'none',
        directory: 'my-app',
        bundler: 'vite',
      });
      await libraryGenerator(tree, {
        directory: 'some-lib',
        style: 'scss',
        unitTestRunner: 'none',
        linter: 'none',
        skipFormat: false,
        skipTsConfig: false,
      });
      if (!keepViteConfig) {
        for (const file of tree.children('my-app')) {
          if (file.startsWith('vite.config.')) tree.delete(`my-app/${file}`);
        }
      }
      const appConfig = readProjectConfiguration(tree, 'my-app');
      appConfig.targets['build'] = { executor: '@nx/webpack:webpack' };
      updateProjectConfiguration(tree, 'my-app', appConfig);
      vi.clearAllMocks();
      projectGraph = {
        nodes: {
          'my-app': {
            name: 'my-app',
            type: 'app',
            data: {
              ...appConfig,
            } as any,
          },
          'some-lib': {
            name: 'some-lib',
            type: 'lib',
            data: {
              ...readProjectConfiguration(tree, 'some-lib'),
            } as any,
          },
        },
        dependencies: {
          'my-app': [
            {
              type: DependencyType.static,
              source: 'my-app',
              target: 'some-lib',
            },
          ],
        },
      };

      await expect(
        cypressComponentConfigGenerator(tree, {
          project: 'some-lib',
          generateTests: true,
          buildTarget,
        })
      ).rejects.toThrow(error);
      expect(mocks.createProjectGraphAsync).toHaveBeenCalled();
    }
  );

  it('should setup cypress config files correctly', async () => {
    await applicationGenerator(tree, {
      e2eTestRunner: 'none',
      linter: 'eslint',
      skipFormat: true,
      style: 'scss',
      unitTestRunner: 'none',
      directory: 'my-app',
      bundler: 'vite',
    });
    await libraryGenerator(tree, {
      linter: 'eslint',
      directory: 'some-lib',
      skipFormat: true,
      skipTsConfig: false,
      style: 'scss',
      unitTestRunner: 'none',
      component: true,
    });

    projectGraph = {
      nodes: {
        'my-app': {
          name: 'my-app',
          type: 'app',
          data: {
            ...readProjectConfiguration(tree, 'my-app'),
          } as any,
        },
        'some-lib': {
          name: 'some-lib',
          type: 'lib',
          data: {
            ...readProjectConfiguration(tree, 'some-lib'),
          } as any,
        },
      },
      dependencies: {
        'my-app': [
          { type: DependencyType.static, source: 'my-app', target: 'some-lib' },
        ],
      },
    };

    await cypressComponentConfigGenerator(tree, {
      project: 'some-lib',
      generateTests: false,
      buildTarget: 'my-app:build',
    });

    const config = tree.read('some-lib/cypress.config.ts', 'utf-8');
    expect(config).toMatchInlineSnapshot(`
      "const { nxComponentTestingPreset } = require('@nx/react/plugins/component-testing');
      const { defineConfig } = require('cypress');

      module.exports = defineConfig({
        component: nxComponentTestingPreset(__filename, { bundler: 'vite', buildTarget: 'my-app:build' }),
      });
      "
    `);
    expect(tree.read('some-lib/cypress/support/component.ts', 'utf-8'))
      .toMatchInlineSnapshot(`
        "import { mount } from 'cypress/react';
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

        Cypress.Commands.add('mount', mount);
        "
      `);
  });

  it('should import "mount" from "cypress/react18" when cypress version is lower than v14', async () => {
    mockedInstalledCypressVersion.mockReturnValue(13);

    await applicationGenerator(tree, {
      e2eTestRunner: 'none',
      linter: 'eslint',
      skipFormat: true,
      style: 'scss',
      unitTestRunner: 'none',
      directory: 'my-app',
      bundler: 'vite',
    });
    await libraryGenerator(tree, {
      linter: 'eslint',
      directory: 'some-lib',
      skipFormat: true,
      skipTsConfig: false,
      style: 'scss',
      unitTestRunner: 'none',
      component: true,
    });

    projectGraph = {
      nodes: {
        'my-app': {
          name: 'my-app',
          type: 'app',
          data: {
            ...readProjectConfiguration(tree, 'my-app'),
          } as any,
        },
        'some-lib': {
          name: 'some-lib',
          type: 'lib',
          data: {
            ...readProjectConfiguration(tree, 'some-lib'),
          } as any,
        },
      },
      dependencies: {
        'my-app': [
          { type: DependencyType.static, source: 'my-app', target: 'some-lib' },
        ],
      },
    };

    await cypressComponentConfigGenerator(tree, {
      project: 'some-lib',
      generateTests: false,
      buildTarget: 'my-app:build',
    });

    expect(tree.read('some-lib/cypress/support/component.ts', 'utf-8'))
      .toMatchInlineSnapshot(`
        "import { mount } from 'cypress/react18';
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

        Cypress.Commands.add('mount', mount);
        "
      `);
  });
});
