import { CreateNodesContext } from '@nx/devkit/graph-plugins';
import { defineConfig } from 'cypress';

import { createNodesV2, type CypressPluginOptions } from './plugin';
import { join } from 'path';
import { nxE2EPreset } from '../../plugins/cypress-preset';
import {
  mockCjsModule,
  resetCjsMocks,
  TempFs,
} from '@nx/devkit/internal-testing-utils';
import { resetWorkspaceContext } from '@nx/devkit/internals/workspace';

// `var` so the hoisted mock reads the empty value instead of hitting the TDZ.
var mockWorkspaceDataDir = '';
vi.mock('nx/src/utils/cache-directory', async () => {
  const actual = await vi.importActual<any>('nx/src/utils/cache-directory');
  return {
    ...actual,
    get workspaceDataDirectory() {
      return mockWorkspaceDataDir || actual.workspaceDataDirectory;
    },
  };
});

describe('@nx/cypress/plugin', () => {
  const createNodesFunction: (typeof createNodesV2)[1] = (
    configFiles,
    options,
    context
  ) =>
    createNodesV2[1](
      configFiles,
      { installBinary: false, ...options },
      context
    );
  let context: CreateNodesContext;
  let tempFs: TempFs;
  let cwd = process.cwd();
  let originalCacheProjectGraph: string | undefined;

  beforeEach(async () => {
    tempFs = new TempFs('cypress-plugin');

    await tempFs.createFiles({
      'package.json': '{}',
      'package-lock.json': '{}',
      'cypress.config.js': '',
      'src/test.cy.ts': '',
    });
    context = {
      nxJsonConfiguration: {
        // These defaults should be overridden by plugin
        targetDefaults: {
          e2e: {
            cache: false,
            inputs: ['foo', '^foo'],
          },
        },
        namedInputs: {
          default: ['{projectRoot}/**/*'],
          production: ['!{projectRoot}/**/*.spec.ts'],
        },
      },
      workspaceRoot: tempFs.tempDir,
    };

    process.chdir(tempFs.tempDir);
    originalCacheProjectGraph = process.env.NX_CACHE_PROJECT_GRAPH;
    process.env.NX_CACHE_PROJECT_GRAPH = 'false';
  });

  afterEach(() => {
    vi.resetModules();
    resetCjsMocks();
    process.chdir(cwd);
    tempFs.cleanup();
    tempFs = null;
    process.env.NX_CACHE_PROJECT_GRAPH = originalCacheProjectGraph;
  });

  afterAll(() => {
    resetWorkspaceContext();
  });

  it('should add a target for e2e', async () => {
    mockCypressConfig(
      defineConfig({
        e2e: {
          ...nxE2EPreset('.', {
            webServerCommands: {
              default: 'nx run my-app:serve',
              production: 'nx run my-app:serve:production',
            },
          }),
          videosFolder: './dist/videos',
          screenshotsFolder: './dist/screenshots',
        },
      })
    );
    const nodes = await createNodesFunction(
      ['cypress.config.js'],
      {
        targetName: 'e2e',
      },
      context
    );

    expect(nodes).toMatchInlineSnapshot(`
      [
        [
          "cypress.config.js",
          {
            "projects": {
              ".": {
                "metadata": undefined,
                "projectType": "application",
                "targets": {
                  "e2e": {
                    "cache": true,
                    "command": "cypress run",
                    "configurations": {
                      "production": {
                        "command": "cypress run --env webServerCommand="nx run my-app:serve:production"",
                      },
                    },
                    "dependsOn": [
                      {
                        "projects": [
                          "my-app",
                        ],
                        "target": "serve",
                        "waitFor": "ready",
                      },
                    ],
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                      {
                        "env": "CI",
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Tests",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos",
                      "{projectRoot}/dist/screenshots",
                    ],
                  },
                  "open-cypress": {
                    "command": "cypress open",
                    "metadata": {
                      "description": "Opens Cypress",
                      "help": {
                        "command": "npx cypress open --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--e2e",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                  },
                },
              },
            },
          },
        ],
      ]
    `);
  });

  it('should add a target for component testing', async () => {
    mockCypressConfig(
      defineConfig({
        component: {
          videosFolder: './dist/videos',
          screenshotsFolder: './dist/screenshots',
          devServer: {
            framework: 'react',
            bundler: 'webpack',
          },
        },
      })
    );
    const nodes = await createNodesFunction(
      ['cypress.config.js'],
      {
        componentTestingTargetName: 'component-test',
      },
      context
    );

    expect(nodes).toMatchInlineSnapshot(`
      [
        [
          "cypress.config.js",
          {
            "projects": {
              ".": {
                "metadata": undefined,
                "projectType": "application",
                "targets": {
                  "component-test": {
                    "cache": true,
                    "command": "cypress run --component",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Component Tests",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos",
                      "{projectRoot}/dist/screenshots",
                    ],
                  },
                  "open-cypress": {
                    "command": "cypress open",
                    "metadata": {
                      "description": "Opens Cypress",
                      "help": {
                        "command": "npx cypress open --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--e2e",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                  },
                },
              },
            },
          },
        ],
      ]
    `);
  });

  it('should use ciDevServerTarget to create additional configurations', async () => {
    mockCypressConfig(
      defineConfig({
        e2e: {
          ...nxE2EPreset(join(tempFs.tempDir, 'cypress.config.js'), {
            webServerCommands: {
              default: 'my-app:serve',
              production: 'my-app:serve:production',
            },
            ciWebServerCommand: 'my-app:serve-static',
          }),
          specPattern: '**/*.cy.ts',
          videosFolder: './dist/videos',
          screenshotsFolder: './dist/screenshots',
        },
      })
    );
    const nodes = await createNodesFunction(
      ['cypress.config.js'],
      {
        componentTestingTargetName: 'component-test',
      },
      context
    );

    expect(nodes).toMatchInlineSnapshot(`
      [
        [
          "cypress.config.js",
          {
            "projects": {
              ".": {
                "metadata": {
                  "targetGroups": {
                    "E2E (CI)": [
                      "e2e-ci--src/test.cy.ts",
                      "e2e-ci",
                    ],
                  },
                },
                "projectType": "application",
                "targets": {
                  "e2e": {
                    "cache": true,
                    "command": "cypress run",
                    "configurations": {
                      "production": {
                        "command": "cypress run --env webServerCommand="my-app:serve:production"",
                      },
                    },
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                      {
                        "env": "CI",
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Tests",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos",
                      "{projectRoot}/dist/screenshots",
                    ],
                    "parallelism": false,
                  },
                  "e2e-ci": {
                    "cache": true,
                    "dependsOn": [
                      {
                        "options": "forward",
                        "params": "forward",
                        "target": "e2e-ci--src/test.cy.ts",
                      },
                    ],
                    "executor": "nx:noop",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Tests in CI",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "nonAtomizedTarget": "e2e",
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos",
                      "{projectRoot}/dist/screenshots",
                    ],
                    "parallelism": false,
                  },
                  "e2e-ci--src/test.cy.ts": {
                    "cache": true,
                    "command": "cypress run --env webServerCommand="my-app:serve-static" --spec src/test.cy.ts --config="{\\"e2e\\":{\\"videosFolder\\":\\"dist/videos/src-test-cy-ts\\",\\"screenshotsFolder\\":\\"dist/screenshots/src-test-cy-ts\\"}}"",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Tests in src/test.cy.ts in CI",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                      "testFileDirectives": {
                        "file": "src/test.cy.ts",
                        "ignore-server-inputs": true,
                      },
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos/src-test-cy-ts",
                      "{projectRoot}/dist/screenshots/src-test-cy-ts",
                    ],
                    "parallelism": false,
                  },
                  "open-cypress": {
                    "command": "cypress open",
                    "metadata": {
                      "description": "Opens Cypress",
                      "help": {
                        "command": "npx cypress open --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--e2e",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                  },
                },
              },
            },
          },
        ],
      ]
    `);
  });

  it('should infer dependsOn using the task run in the webServerCommands.default and ciWebServerCommand for the e2e and atomized e2e-ci targets respectively and not set parallelism to false', async () => {
    mockCypressConfig(
      defineConfig({
        e2e: {
          ...nxE2EPreset(join(tempFs.tempDir, 'cypress.config.js'), {
            webServerCommands: {
              default: 'npx nx run my-app:serve',
              production: 'npx nx run my-app:serve:production',
            },
            ciWebServerCommand: 'npx nx run my-app:serve-static',
          }),
          specPattern: '**/*.cy.ts',
          videosFolder: './dist/videos',
          screenshotsFolder: './dist/screenshots',
        },
      })
    );
    const nodes = await createNodesFunction(
      ['cypress.config.js'],
      { targetName: 'e2e' },
      context
    );

    expect(nodes).toMatchInlineSnapshot(`
      [
        [
          "cypress.config.js",
          {
            "projects": {
              ".": {
                "metadata": {
                  "targetGroups": {
                    "E2E (CI)": [
                      "e2e-ci--src/test.cy.ts",
                      "e2e-ci",
                    ],
                  },
                },
                "projectType": "application",
                "targets": {
                  "e2e": {
                    "cache": true,
                    "command": "cypress run",
                    "configurations": {
                      "production": {
                        "command": "cypress run --env webServerCommand="npx nx run my-app:serve:production"",
                      },
                    },
                    "dependsOn": [
                      {
                        "projects": [
                          "my-app",
                        ],
                        "target": "serve",
                        "waitFor": "ready",
                      },
                    ],
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                      {
                        "env": "CI",
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Tests",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos",
                      "{projectRoot}/dist/screenshots",
                    ],
                  },
                  "e2e-ci": {
                    "cache": true,
                    "dependsOn": [
                      {
                        "options": "forward",
                        "params": "forward",
                        "target": "e2e-ci--src/test.cy.ts",
                      },
                    ],
                    "executor": "nx:noop",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Tests in CI",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "nonAtomizedTarget": "e2e",
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos",
                      "{projectRoot}/dist/screenshots",
                    ],
                  },
                  "e2e-ci--src/test.cy.ts": {
                    "cache": true,
                    "command": "cypress run --env webServerCommand="npx nx run my-app:serve-static" --spec src/test.cy.ts --config="{\\"e2e\\":{\\"videosFolder\\":\\"dist/videos/src-test-cy-ts\\",\\"screenshotsFolder\\":\\"dist/screenshots/src-test-cy-ts\\"}}"",
                    "dependsOn": [
                      {
                        "projects": [
                          "my-app",
                        ],
                        "target": "serve-static",
                        "waitFor": "ready",
                      },
                    ],
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Tests in src/test.cy.ts in CI",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                      "testFileDirectives": {
                        "file": "src/test.cy.ts",
                        "ignore-server-inputs": true,
                      },
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos/src-test-cy-ts",
                      "{projectRoot}/dist/screenshots/src-test-cy-ts",
                    ],
                  },
                  "open-cypress": {
                    "command": "cypress open",
                    "metadata": {
                      "description": "Opens Cypress",
                      "help": {
                        "command": "npx cypress open --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--e2e",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                  },
                },
              },
            },
          },
        ],
      ]
    `);
  });

  describe('a spec file with an @nx-depends-on directive', () => {
    async function atomizedTargets() {
      mockCypressConfig(
        defineConfig({
          e2e: {
            ...nxE2EPreset(join(tempFs.tempDir, 'cypress.config.js'), {
              webServerCommands: { default: 'npx nx run my-app:serve' },
              ciWebServerCommand: 'npx nx run my-app:serve-static',
            }),
            specPattern: '**/*.cy.ts',
          },
        })
      );
      const nodes = await createNodesFunction(
        ['cypress.config.js'],
        { targetName: 'e2e' },
        context
      );
      return nodes[0][1].projects['.'].targets;
    }

    it("scopes its atomized target's dependency inputs and server edge", async () => {
      await tempFs.createFiles({
        'src/feature.cy.ts':
          '/*\n * @nx-depends-on: feature, feature-utils\n */\ndescribe("feature", () => {});\n',
      });

      const targets = await atomizedTargets();

      expect(targets['e2e-ci--src/feature.cy.ts'].inputs).toEqual([
        'default',
        {
          input: 'production',
          projects: ['feature', 'feature-utils'],
          always: true,
        },
        {
          input: 'production',
          projects: ['feature', 'feature-utils'],
          dependencies: true,
          always: true,
        },
        { externalDependencies: ['cypress'] },
      ]);
      expect(targets['e2e-ci--src/feature.cy.ts'].dependsOn).toEqual([
        {
          target: 'serve-static',
          projects: ['my-app'],
          waitFor: 'ready',
          inputs: false,
        },
      ]);
      // Files without the directive keep today's targets exactly.
      expect(targets['e2e-ci--src/test.cy.ts'].inputs).toEqual([
        'default',
        '^production',
        { externalDependencies: ['cypress'] },
      ]);
      expect(targets['e2e-ci--src/test.cy.ts'].dependsOn).toEqual([
        { target: 'serve-static', projects: ['my-app'], waitFor: 'ready' },
      ]);
    });

    it('ignores a directive that lists no projects, with a warning naming the spec', async () => {
      await tempFs.createFiles({
        'src/feature.cy.ts': '// @nx-depends-on: ,\n',
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const targets = await atomizedTargets();

        expect(targets['e2e-ci--src/feature.cy.ts'].inputs).toEqual([
          'default',
          '^production',
          { externalDependencies: ['cypress'] },
        ]);
        expect(targets['e2e-ci--src/feature.cy.ts'].dependsOn).toEqual([
          { target: 'serve-static', projects: ['my-app'], waitFor: 'ready' },
        ]);
        expect(warn).toHaveBeenCalledWith(
          'src/feature.cy.ts: "@nx-depends-on:" lists no projects, so Nx ignores it. List the projects the test depends on, separated by commas.'
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('keeps the server inputs out and the inputs unchanged with "@nx-ignore-server-inputs"', async () => {
      await tempFs.createFiles({
        'src/feature.cy.ts':
          '// @nx-ignore-server-inputs\nimport "../../my-app/src/feature";\n',
      });

      const targets = await atomizedTargets();

      expect(targets['e2e-ci--src/feature.cy.ts'].inputs).toEqual([
        'default',
        '^production',
        { externalDependencies: ['cypress'] },
      ]);
      expect(targets['e2e-ci--src/feature.cy.ts'].dependsOn).toEqual([
        {
          target: 'serve-static',
          projects: ['my-app'],
          waitFor: 'ready',
          inputs: false,
        },
      ]);
    });
  });

  it('should not wait for the web server to be ready when waitForServerReady is false', async () => {
    mockCypressConfig(
      defineConfig({
        e2e: {
          ...nxE2EPreset(join(tempFs.tempDir, 'cypress.config.js'), {
            webServerCommands: { default: 'npx nx run my-app:serve' },
            ciWebServerCommand: 'npx nx run my-app:serve-static',
          }),
          specPattern: '**/*.cy.ts',
        },
      })
    );
    const nodes = await createNodesFunction(
      ['cypress.config.js'],
      { targetName: 'e2e', ciTargetName: 'e2e-ci', waitForServerReady: false },
      context
    );
    const targets = nodes[0][1].projects['.'].targets;

    expect(targets['e2e'].dependsOn).toEqual([
      { projects: ['my-app'], target: 'serve' },
    ]);
    expect(targets['e2e-ci--src/test.cy.ts'].dependsOn).toEqual([
      { target: 'serve-static', projects: ['my-app'] },
    ]);
    expect(targets['e2e-ci'].dependsOn).toEqual([
      {
        target: 'e2e-ci--src/test.cy.ts',
        params: 'forward',
        options: 'forward',
      },
    ]);
  });

  it('should set parallelism to false and not infer commands in dependsOn if reuseExistingServer is false', async () => {
    mockCypressConfig(
      defineConfig({
        e2e: {
          ...nxE2EPreset(join(tempFs.tempDir, 'cypress.config.js'), {
            webServerCommands: {
              default: 'npx nx run my-app:serve',
              production: 'npx nx run my-app:serve:production',
            },
            ciWebServerCommand: 'npx nx run my-app:serve-static',
            webServerConfig: {
              reuseExistingServer: false,
            },
          }),
          specPattern: '**/*.cy.ts',
          videosFolder: './dist/videos',
          screenshotsFolder: './dist/screenshots',
        },
      })
    );
    const nodes = await createNodesFunction(
      ['cypress.config.js'],
      { targetName: 'e2e' },
      context
    );

    expect(nodes).toMatchInlineSnapshot(`
      [
        [
          "cypress.config.js",
          {
            "projects": {
              ".": {
                "metadata": {
                  "targetGroups": {
                    "E2E (CI)": [
                      "e2e-ci--src/test.cy.ts",
                      "e2e-ci",
                    ],
                  },
                },
                "projectType": "application",
                "targets": {
                  "e2e": {
                    "cache": true,
                    "command": "cypress run",
                    "configurations": {
                      "production": {
                        "command": "cypress run --env webServerCommand="npx nx run my-app:serve:production"",
                      },
                    },
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                      {
                        "env": "CI",
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Tests",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos",
                      "{projectRoot}/dist/screenshots",
                    ],
                    "parallelism": false,
                  },
                  "e2e-ci": {
                    "cache": true,
                    "dependsOn": [
                      {
                        "options": "forward",
                        "params": "forward",
                        "target": "e2e-ci--src/test.cy.ts",
                      },
                    ],
                    "executor": "nx:noop",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Tests in CI",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "nonAtomizedTarget": "e2e",
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos",
                      "{projectRoot}/dist/screenshots",
                    ],
                    "parallelism": false,
                  },
                  "e2e-ci--src/test.cy.ts": {
                    "cache": true,
                    "command": "cypress run --env webServerCommand="npx nx run my-app:serve-static" --spec src/test.cy.ts --config="{\\"e2e\\":{\\"videosFolder\\":\\"dist/videos/src-test-cy-ts\\",\\"screenshotsFolder\\":\\"dist/screenshots/src-test-cy-ts\\"}}"",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Tests in src/test.cy.ts in CI",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                      "testFileDirectives": {
                        "file": "src/test.cy.ts",
                        "ignore-server-inputs": true,
                      },
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos/src-test-cy-ts",
                      "{projectRoot}/dist/screenshots/src-test-cy-ts",
                    ],
                    "parallelism": false,
                  },
                  "open-cypress": {
                    "command": "cypress open",
                    "metadata": {
                      "description": "Opens Cypress",
                      "help": {
                        "command": "npx cypress open --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--e2e",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                  },
                },
              },
            },
          },
        ],
      ]
    `);
  });

  it('should infer atomized tasks for component testing when "ciComponentTestingTargetName" is provided', async () => {
    mockCypressConfig(
      defineConfig({
        component: {
          videosFolder: './dist/videos',
          screenshotsFolder: './dist/screenshots',
          devServer: {
            framework: 'react',
            bundler: 'webpack',
          },
        },
      })
    );
    // add a second test file to see multiple atomized tasks are created
    await tempFs.createFiles({ 'src/test-2.cy.ts': '' });

    const nodes = await createNodesFunction(
      ['cypress.config.js'],
      {
        componentTestingTargetName: 'component-test',
        ciComponentTestingTargetName: 'component-test-ci',
      },
      context
    );

    expect(nodes).toMatchInlineSnapshot(`
      [
        [
          "cypress.config.js",
          {
            "projects": {
              ".": {
                "metadata": {
                  "targetGroups": {
                    "Component Testing (CI)": [
                      "component-test-ci--src/test-2.cy.ts",
                      "component-test-ci--src/test.cy.ts",
                      "component-test-ci",
                    ],
                  },
                },
                "projectType": "application",
                "targets": {
                  "component-test": {
                    "cache": true,
                    "command": "cypress run --component",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Component Tests",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos",
                      "{projectRoot}/dist/screenshots",
                    ],
                  },
                  "component-test-ci": {
                    "cache": true,
                    "dependsOn": [
                      {
                        "options": "forward",
                        "params": "forward",
                        "target": "component-test-ci--src/test-2.cy.ts",
                      },
                      {
                        "options": "forward",
                        "params": "forward",
                        "target": "component-test-ci--src/test.cy.ts",
                      },
                    ],
                    "executor": "nx:noop",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Component Tests in CI",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "nonAtomizedTarget": "component-test",
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos",
                      "{projectRoot}/dist/screenshots",
                    ],
                  },
                  "component-test-ci--src/test-2.cy.ts": {
                    "cache": true,
                    "command": "cypress run --component --spec src/test-2.cy.ts --config="{\\"component\\":{\\"videosFolder\\":\\"dist/videos/src-test-2-cy-ts\\",\\"screenshotsFolder\\":\\"dist/screenshots/src-test-2-cy-ts\\"}}"",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Component Tests for src/test-2.cy.ts in CI",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos/src-test-2-cy-ts",
                      "{projectRoot}/dist/screenshots/src-test-2-cy-ts",
                    ],
                    "parallelism": false,
                  },
                  "component-test-ci--src/test.cy.ts": {
                    "cache": true,
                    "command": "cypress run --component --spec src/test.cy.ts --config="{\\"component\\":{\\"videosFolder\\":\\"dist/videos/src-test-cy-ts\\",\\"screenshotsFolder\\":\\"dist/screenshots/src-test-cy-ts\\"}}"",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Component Tests for src/test.cy.ts in CI",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos/src-test-cy-ts",
                      "{projectRoot}/dist/screenshots/src-test-cy-ts",
                    ],
                    "parallelism": false,
                  },
                  "open-cypress": {
                    "command": "cypress open",
                    "metadata": {
                      "description": "Opens Cypress",
                      "help": {
                        "command": "npx cypress open --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--e2e",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                  },
                },
              },
            },
          },
        ],
      ]
    `);
  });

  it('should normalize absolute screenshotsFolder and videosFolder for e2e and atomized e2e-ci targets', async () => {
    mockCypressConfig(
      defineConfig({
        e2e: {
          ...nxE2EPreset(join(tempFs.tempDir, 'cypress.config.js'), {
            webServerCommands: {
              default: 'my-app:serve',
            },
            ciWebServerCommand: 'my-app:serve-static',
          }),
          specPattern: '**/*.cy.ts',
          videosFolder: join(tempFs.tempDir, 'dist/videos'),
          screenshotsFolder: join(tempFs.tempDir, 'dist/screenshots'),
        },
      })
    );
    const nodes = await createNodesFunction(['cypress.config.js'], {}, context);

    expect(nodes).toMatchInlineSnapshot(`
      [
        [
          "cypress.config.js",
          {
            "projects": {
              ".": {
                "metadata": {
                  "targetGroups": {
                    "E2E (CI)": [
                      "e2e-ci--src/test.cy.ts",
                      "e2e-ci",
                    ],
                  },
                },
                "projectType": "application",
                "targets": {
                  "e2e": {
                    "cache": true,
                    "command": "cypress run",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                      {
                        "env": "CI",
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Tests",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos",
                      "{projectRoot}/dist/screenshots",
                    ],
                    "parallelism": false,
                  },
                  "e2e-ci": {
                    "cache": true,
                    "dependsOn": [
                      {
                        "options": "forward",
                        "params": "forward",
                        "target": "e2e-ci--src/test.cy.ts",
                      },
                    ],
                    "executor": "nx:noop",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Tests in CI",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "nonAtomizedTarget": "e2e",
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos",
                      "{projectRoot}/dist/screenshots",
                    ],
                    "parallelism": false,
                  },
                  "e2e-ci--src/test.cy.ts": {
                    "cache": true,
                    "command": "cypress run --env webServerCommand="my-app:serve-static" --spec src/test.cy.ts --config="{\\"e2e\\":{\\"videosFolder\\":\\"dist/videos/src-test-cy-ts\\",\\"screenshotsFolder\\":\\"dist/screenshots/src-test-cy-ts\\"}}"",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Tests in src/test.cy.ts in CI",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                      "testFileDirectives": {
                        "file": "src/test.cy.ts",
                        "ignore-server-inputs": true,
                      },
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos/src-test-cy-ts",
                      "{projectRoot}/dist/screenshots/src-test-cy-ts",
                    ],
                    "parallelism": false,
                  },
                  "open-cypress": {
                    "command": "cypress open",
                    "metadata": {
                      "description": "Opens Cypress",
                      "help": {
                        "command": "npx cypress open --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--e2e",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                  },
                },
              },
            },
          },
        ],
      ]
    `);
  });

  it('should normalize absolute screenshotsFolder and videosFolder for atomized component-test-ci target', async () => {
    mockCypressConfig(
      defineConfig({
        component: {
          videosFolder: join(tempFs.tempDir, 'dist/videos'),
          screenshotsFolder: join(tempFs.tempDir, 'dist/screenshots'),
          devServer: {
            framework: 'react',
            bundler: 'webpack',
          },
        },
      })
    );
    await tempFs.createFiles({ 'src/test-2.cy.ts': '' });

    const nodes = await createNodesFunction(
      ['cypress.config.js'],
      {
        componentTestingTargetName: 'component-test',
        ciComponentTestingTargetName: 'component-test-ci',
      },
      context
    );

    expect(nodes).toMatchInlineSnapshot(`
      [
        [
          "cypress.config.js",
          {
            "projects": {
              ".": {
                "metadata": {
                  "targetGroups": {
                    "Component Testing (CI)": [
                      "component-test-ci--src/test-2.cy.ts",
                      "component-test-ci--src/test.cy.ts",
                      "component-test-ci",
                    ],
                  },
                },
                "projectType": "application",
                "targets": {
                  "component-test": {
                    "cache": true,
                    "command": "cypress run --component",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Component Tests",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos",
                      "{projectRoot}/dist/screenshots",
                    ],
                  },
                  "component-test-ci": {
                    "cache": true,
                    "dependsOn": [
                      {
                        "options": "forward",
                        "params": "forward",
                        "target": "component-test-ci--src/test-2.cy.ts",
                      },
                      {
                        "options": "forward",
                        "params": "forward",
                        "target": "component-test-ci--src/test.cy.ts",
                      },
                    ],
                    "executor": "nx:noop",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Component Tests in CI",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "nonAtomizedTarget": "component-test",
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos",
                      "{projectRoot}/dist/screenshots",
                    ],
                  },
                  "component-test-ci--src/test-2.cy.ts": {
                    "cache": true,
                    "command": "cypress run --component --spec src/test-2.cy.ts --config="{\\"component\\":{\\"videosFolder\\":\\"dist/videos/src-test-2-cy-ts\\",\\"screenshotsFolder\\":\\"dist/screenshots/src-test-2-cy-ts\\"}}"",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Component Tests for src/test-2.cy.ts in CI",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos/src-test-2-cy-ts",
                      "{projectRoot}/dist/screenshots/src-test-2-cy-ts",
                    ],
                    "parallelism": false,
                  },
                  "component-test-ci--src/test.cy.ts": {
                    "cache": true,
                    "command": "cypress run --component --spec src/test.cy.ts --config="{\\"component\\":{\\"videosFolder\\":\\"dist/videos/src-test-cy-ts\\",\\"screenshotsFolder\\":\\"dist/screenshots/src-test-cy-ts\\"}}"",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Component Tests for src/test.cy.ts in CI",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{projectRoot}/dist/videos/src-test-cy-ts",
                      "{projectRoot}/dist/screenshots/src-test-cy-ts",
                    ],
                    "parallelism": false,
                  },
                  "open-cypress": {
                    "command": "cypress open",
                    "metadata": {
                      "description": "Opens Cypress",
                      "help": {
                        "command": "npx cypress open --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--e2e",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": ".",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                  },
                },
              },
            },
          },
        ],
      ]
    `);
  });

  it('should emit {workspaceRoot} outputs and dotted-relative --config paths when folders sit outside the project root but inside the workspace', async () => {
    await tempFs.createFiles({
      'apps/myapp/package.json': '{}',
      'apps/myapp/cypress.config.js': '',
      'apps/myapp/src/test.cy.ts': '',
    });

    const cypressConfig = defineConfig({
      e2e: {
        ...nxE2EPreset(join(tempFs.tempDir, 'apps/myapp/cypress.config.js'), {
          webServerCommands: { default: 'my-app:serve' },
          ciWebServerCommand: 'my-app:serve-static',
        }),
        specPattern: '**/*.cy.ts',
        videosFolder: join(tempFs.tempDir, 'dist/videos'),
        screenshotsFolder: join(tempFs.tempDir, 'dist/screenshots'),
      },
    });
    // loadConfigFile `require`s the config, which `vi.mock` cannot reach.
    mockCjsModule(
      import.meta.url,
      join(tempFs.tempDir, 'apps/myapp/cypress.config.js'),
      { default: cypressConfig }
    );

    const nodes = await createNodesFunction(
      ['apps/myapp/cypress.config.js'],
      {},
      context
    );

    expect(nodes).toMatchInlineSnapshot(`
      [
        [
          "apps/myapp/cypress.config.js",
          {
            "projects": {
              "apps/myapp": {
                "metadata": {
                  "targetGroups": {
                    "E2E (CI)": [
                      "e2e-ci--src/test.cy.ts",
                      "e2e-ci",
                    ],
                  },
                },
                "projectType": "application",
                "targets": {
                  "e2e": {
                    "cache": true,
                    "command": "cypress run",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                      {
                        "env": "CI",
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Tests",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": "apps/myapp",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{workspaceRoot}/dist/videos",
                      "{workspaceRoot}/dist/screenshots",
                    ],
                    "parallelism": false,
                  },
                  "e2e-ci": {
                    "cache": true,
                    "dependsOn": [
                      {
                        "options": "forward",
                        "params": "forward",
                        "target": "e2e-ci--src/test.cy.ts",
                      },
                    ],
                    "executor": "nx:noop",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Tests in CI",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "nonAtomizedTarget": "e2e",
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "outputs": [
                      "{workspaceRoot}/dist/videos",
                      "{workspaceRoot}/dist/screenshots",
                    ],
                    "parallelism": false,
                  },
                  "e2e-ci--src/test.cy.ts": {
                    "cache": true,
                    "command": "cypress run --env webServerCommand="my-app:serve-static" --spec src/test.cy.ts --config="{\\"e2e\\":{\\"videosFolder\\":\\"../../dist/videos/src-test-cy-ts\\",\\"screenshotsFolder\\":\\"../../dist/screenshots/src-test-cy-ts\\"}}"",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "cypress",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Runs Cypress Tests in src/test.cy.ts in CI",
                      "help": {
                        "command": "npx cypress run --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--headed",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                      "testFileDirectives": {
                        "file": "apps/myapp/src/test.cy.ts",
                        "ignore-server-inputs": true,
                      },
                    },
                    "options": {
                      "cwd": "apps/myapp",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{workspaceRoot}/dist/videos/src-test-cy-ts",
                      "{workspaceRoot}/dist/screenshots/src-test-cy-ts",
                    ],
                    "parallelism": false,
                  },
                  "open-cypress": {
                    "command": "cypress open",
                    "metadata": {
                      "description": "Opens Cypress",
                      "help": {
                        "command": "npx cypress open --help",
                        "example": {
                          "args": [
                            "--dev",
                            "--e2e",
                          ],
                        },
                      },
                      "technologies": [
                        "cypress",
                      ],
                    },
                    "options": {
                      "cwd": "apps/myapp",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"customConditions":null}",
                      },
                    },
                  },
                },
              },
            },
          },
        ],
      ]
    `);
  });

  it('should rebuild cached targets when CI changes', async () => {
    const originalCI = process.env.CI;
    delete process.env.CI;
    process.env.NX_CACHE_PROJECT_GRAPH = 'true';
    mockWorkspaceDataDir = join(tempFs.tempDir, '.nx', 'workspace-data');

    try {
      await tempFs.createFiles({
        'apps/e2e/project.json': '{}',
        'apps/e2e/cypress.config.js': `module.exports = {
  e2e: {
    env: {
      webServerCommands: {
        default: process.env['CI'] ? 'nx run my-app:serve-static' : 'nx run my-app:serve',
      },
    },
  },
};`,
      });

      const run = async () =>
        (
          await createNodesFunction(['apps/e2e/cypress.config.js'], {}, context)
        )[0][1].projects['apps/e2e'].targets;

      expect((await run())['e2e'].dependsOn).toEqual([
        { projects: ['my-app'], target: 'serve', waitFor: 'ready' },
      ]);

      process.env.CI = 'true';
      expect((await run())['e2e'].dependsOn).toEqual([
        { projects: ['my-app'], target: 'serve-static', waitFor: 'ready' },
      ]);
    } finally {
      mockWorkspaceDataDir = '';
      process.env.NX_CACHE_PROJECT_GRAPH = 'false';
      if (originalCI === undefined) {
        delete process.env.CI;
      } else {
        process.env.CI = originalCI;
      }
    }
  });

  it('should reuse cached targets when the config sets an env var while loading', async () => {
    const originalComponentTest = process.env.NX_CYPRESS_COMPONENT_TEST;
    const globals = globalThis as { __cypressConfigLoads?: number };
    process.env.NX_CACHE_PROJECT_GRAPH = 'true';
    mockWorkspaceDataDir = join(tempFs.tempDir, '.nx', 'workspace-data');

    try {
      await tempFs.createFiles({
        'apps/e2e/project.json': '{}',
        // Sets the env var the way nxBaseCypressPreset does.
        'apps/e2e/cypress.config.js': `globalThis.__cypressConfigLoads = (globalThis.__cypressConfigLoads ?? 0) + 1;
process.env.NX_CYPRESS_COMPONENT_TEST = 'false';
module.exports = {
  e2e: {
    env: {
      webServerCommands: { default: 'nx run my-app:serve' },
    },
  },
};`,
      });

      // Each run starts with the var unset, as a fresh daemonless process does.
      const run = async () => {
        delete process.env.NX_CYPRESS_COMPONENT_TEST;
        await createNodesFunction(['apps/e2e/cypress.config.js'], {}, context);
      };

      await run();
      await run();

      expect(globals.__cypressConfigLoads).toBe(1);
    } finally {
      delete globals.__cypressConfigLoads;
      mockWorkspaceDataDir = '';
      process.env.NX_CACHE_PROJECT_GRAPH = 'false';
      if (originalComponentTest === undefined) {
        delete process.env.NX_CYPRESS_COMPONENT_TEST;
      } else {
        process.env.NX_CYPRESS_COMPONENT_TEST = originalComponentTest;
      }
    }
  });

  it('should keep the default web server command for configs that share preset options', async () => {
    const sharedOptions = {
      webServerCommands: { default: 'nx run my-app:serve' },
    };
    for (const project of ['a-e2e', 'b-e2e']) {
      const configFile = `apps/${project}/cypress.config.js`;
      tempFs.createFileSync(`apps/${project}/project.json`, '{}');
      tempFs.createFileSync(configFile, '');
      mockCjsModule(import.meta.url, join(tempFs.tempDir, configFile), {
        default: defineConfig({
          e2e: nxE2EPreset(join(tempFs.tempDir, configFile), sharedOptions),
        }),
      });
    }

    const [[, a], [, b]] = await createNodesFunction(
      ['apps/a-e2e/cypress.config.js', 'apps/b-e2e/cypress.config.js'],
      {},
      context
    );

    const serve = [{ projects: ['my-app'], target: 'serve', waitFor: 'ready' }];
    expect(a.projects['apps/a-e2e'].targets['e2e'].dependsOn).toEqual(serve);
    expect(b.projects['apps/b-e2e'].targets['e2e'].dependsOn).toEqual(serve);
  });

  describe('binary install', () => {
    const install = { projects: ['directory:.'], target: 'cypress-install' };
    const e2eSpecTarget = 'e2e-ci--cypress/e2e/run-me.cy.ts';
    const componentSpecTarget = 'component-test-ci--src/run-me.cy.ts';

    async function inferProjects(
      options?: CypressPluginOptions,
      e2eOptions: Parameters<typeof nxE2EPreset>[1] = {
        ciWebServerCommand: 'nx run my-app:serve-static',
      }
    ) {
      for (const project of ['a-e2e', 'b-e2e']) {
        const configFile = `apps/${project}/cypress.config.js`;
        await tempFs.createFiles({
          [`apps/${project}/project.json`]: '{}',
          [configFile]: '',
          [`apps/${project}/src/run-me.cy.ts`]: '',
        });
        tempFs.createFileSync(
          `apps/${project}/cypress/e2e/run-me.cy.ts`,
          project === 'a-e2e' ? '// @nx-depends-on: feature\n' : ''
        );
        mockCjsModule(import.meta.url, join(tempFs.tempDir, configFile), {
          default: defineConfig({
            e2e: {
              ...nxE2EPreset(join(tempFs.tempDir, configFile), e2eOptions),
              specPattern: 'cypress/e2e/**/*.cy.ts',
            },
            component: { specPattern: 'src/**/*.cy.ts' },
          }),
        });
      }

      const results = await createNodesV2[1](
        ['apps/a-e2e/cypress.config.js', 'apps/b-e2e/cypress.config.js'],
        { ciComponentTestingTargetName: 'component-test-ci', ...options },
        context
      );
      return results.map(([, { projects }]) => projects);
    }

    it('infers one install target on the workspace root that the targets running Cypress in every project depend on', async () => {
      const [a, b, ...rest] = await inferProjects();

      // Without a name, the root keeps the one it has
      expect(rest).toEqual([
        {
          '.': {
            targets: {
              'cypress-install': {
                executor: '@nx/cypress:install-binary',
                cache: false,
                options: {},
                metadata: {
                  technologies: ['cypress'],
                  description:
                    'Installs the Cypress binary the Cypress tests use.',
                },
              },
            },
          },
        },
      ]);
      for (const { targets } of [a['apps/a-e2e'], b['apps/b-e2e']]) {
        for (const name of [
          'e2e',
          'component-test',
          componentSpecTarget,
          'open-cypress',
        ]) {
          expect(targets[name].dependsOn).toEqual([install]);
        }
        expect(targets[e2eSpecTarget].dependsOn).toContainEqual(install);
        expect(targets['e2e-ci'].dependsOn).not.toContainEqual(install);
        expect(targets['component-test-ci'].dependsOn).not.toContainEqual(
          install
        );
      }
    });

    it('keeps the install dependency after the web server and test file directives', async () => {
      const [a] = await inferProjects(undefined, {
        webServerCommands: { default: 'nx run my-app:serve' },
        ciWebServerCommand: 'nx run my-app:serve-static',
      });

      const { targets } = a['apps/a-e2e'];
      expect(targets['e2e'].dependsOn).toEqual([
        { projects: ['my-app'], target: 'serve', waitFor: 'ready' },
        install,
      ]);
      expect(targets[e2eSpecTarget].dependsOn).toEqual([
        {
          target: 'serve-static',
          projects: ['my-app'],
          waitFor: 'ready',
          inputs: false,
        },
        install,
      ]);
    });

    it('uses the configured target name', async () => {
      const [a, , root] = await inferProjects({
        installBinary: { targetName: 'install-cypress' },
      });

      expect(Object.keys(root['.'].targets)).toEqual(['install-cypress']);
      expect(a['apps/a-e2e'].targets['e2e'].dependsOn).toEqual([
        { projects: ['directory:.'], target: 'install-cypress' },
      ]);
    });

    it('depends on the install once when component tests share the e2e target name', async () => {
      const [a] = await inferProjects({ componentTestingTargetName: 'e2e' });

      expect(a['apps/a-e2e'].targets['e2e'].dependsOn).toEqual([install]);
    });

    it('infers no install target when installBinary is false', async () => {
      const [a, b, ...rest] = await inferProjects({ installBinary: false });

      expect(rest).toEqual([]);
      for (const { targets } of [a['apps/a-e2e'], b['apps/b-e2e']]) {
        for (const name of [
          'e2e',
          'component-test',
          componentSpecTarget,
          'open-cypress',
        ]) {
          expect(targets[name].dependsOn).toBeUndefined();
        }
        expect(targets[e2eSpecTarget].dependsOn).not.toContainEqual(install);
      }
    });

    it('infers no install target when no config belongs to a project', async () => {
      await tempFs.createFiles({ 'docs/cypress.config.js': '' });

      const results = await createNodesV2[1](
        ['docs/cypress.config.js'],
        undefined,
        context
      );

      expect(results).toEqual([]);
    });
  });

  function mockCypressConfig(cypressConfig: Cypress.ConfigOptions) {
    // This isn't JS, but all that really matters here
    // is that the hash is different after updating the
    // config file. The actual config read is mocked below.
    tempFs.createFileSync('cypress.config.js', JSON.stringify(cypressConfig));
    mockCjsModule(import.meta.url, join(tempFs.tempDir, 'cypress.config.js'), {
      default: cypressConfig,
    });
  }
});
