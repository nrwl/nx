import {
  CreateNodesContext,
  ProjectGraph,
  Task,
  workspaceRoot,
} from '@nx/devkit';
import {
  getEnvFilesForTask,
  getEnvPathsForTask,
  setWorkspaceRoot,
} from '@nx/devkit/internal';
import * as devkitInternal from '@nx/devkit/internal';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import * as jsUtils from '@nx/js';
import { PlaywrightTestConfig } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  _clearWarnedUnparseableCommands,
  createNodesV2,
  type PlaywrightPluginOptions,
} from './plugin';
import { getConfigBrowsers, readConnectEndpoint } from './config-browsers';
import {
  _setChildEval,
  normalizeWebServers,
  pickProbeEnv,
} from './webserver-readiness';

// The plugin writes its disk cache under `workspaceDataDirectory`, which is
// resolved from the real workspace root at import time. Redirect it into the
// test's temp dir so cache round-trips stay isolated from the repo. `var` so
// import-time readers of the export (nx's daemon tmp-dir) see the hoisted
// empty value and fall back to the actual path instead of hitting the TDZ.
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

// The production resolver forks a child whose worker only exists in dist. In
// tests, mirror the child by evaluating the config source in a fresh scope under
// the task env; the in-process module cache would otherwise return the ambient
// evaluation. Only handles the simple CJS configs the env tests use.
function installFreshConfigEval(
  onEval?: (env: NodeJS.ProcessEnv) => void
): void {
  _setChildEval(async (configFilePath, wsRoot, env) => {
    onEval?.(env);
    const source = readFileSync(join(wsRoot, configFilePath), 'utf8');
    const moduleShim: { exports: PlaywrightTestConfig } = { exports: {} };
    // Like the forked child, the config writes to its own copy of the env.
    const childEnv = { ...env };
    new Function('module', 'exports', 'process', source)(
      moduleShim,
      moduleShim.exports,
      { ...process, env: childEnv }
    );
    return {
      webServers: normalizeWebServers(moduleShim.exports.webServer),
      probeEnv: pickProbeEnv(childEnv),
      browsers: getConfigBrowsers(moduleShim.exports),
      connectEndpoint: readConnectEndpoint(
        env.PW_TEST_CONNECT_WS_ENDPOINT,
        childEnv
      ),
    };
  });
}

describe('@nx/playwright/plugin', () => {
  let createNodesFunction = createNodesV2[1];
  let context: CreateNodesContext;
  let tempFs: TempFs;
  let cwd = process.cwd();
  let originalCacheProjectGraph: string | undefined;

  beforeEach(async () => {
    tempFs = new TempFs('playwright-plugin');
    await tempFs.createFiles({
      'package.json': '{}',
      'package-lock.json': '{}',
      'playwright.config.js': 'module.exports = {}',
    });

    context = {
      nxJsonConfiguration: {
        namedInputs: {
          default: ['{projectRoot}/**/*'],
          production: ['!{projectRoot}/**/*.spec.ts'],
        },
      },
      workspaceRoot: tempFs.tempDir,
    };

    process.chdir(tempFs.tempDir);
    mockWorkspaceDataDir = join(tempFs.tempDir, '.nx', 'workspace-data');
    originalCacheProjectGraph = process.env.NX_CACHE_PROJECT_GRAPH;
    process.env.NX_CACHE_PROJECT_GRAPH = 'false';
    // The warn-once set outlives a test; without the reset, a warn assertion
    // is coupled to its (config, command) pair being unique in the file.
    _clearWarnedUnparseableCommands();
  });

  afterEach(() => {
    vi.resetModules();
    process.chdir(cwd);
    process.env.NX_CACHE_PROJECT_GRAPH = originalCacheProjectGraph;
  });

  it('should create nodes with default playwright configuration', async () => {
    await mockPlaywrightConfig(tempFs, {});
    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        targetName: 'e2e',
      },
      context
    );

    expect(results).toMatchInlineSnapshot(`
      [
        [
          "playwright.config.js",
          {
            "projects": {
              ".": {
                "metadata": {
                  "targetGroups": {
                    "E2E (CI)": [
                      "e2e-ci",
                      "e2e-ci--merge-reports",
                    ],
                  },
                },
                "root": ".",
                "targets": {
                  "e2e": {
                    "cache": true,
                    "command": "playwright test",
                    "dependsOn": [
                      {
                        "target": "playwright-install",
                      },
                    ],
                    "inputs": [
                      "default",
                      "^production",
                      "^{projectRoot}/tsconfig*.json",
                      {
                        "externalDependencies": [
                          "@playwright/test",
                        ],
                      },
                      {
                        "env": "CI",
                      },
                    ],
                    "metadata": {
                      "description": "Runs Playwright Tests",
                      "help": {
                        "command": "npx playwright test --help",
                        "example": {
                          "options": {
                            "workers": 1,
                          },
                        },
                      },
                      "technologies": [
                        "playwright",
                      ],
                    },
                    "options": {
                      "cwd": "{projectRoot}",
                    },
                    "outputs": [
                      "{projectRoot}/test-results",
                    ],
                    "parallelism": false,
                  },
                  "e2e-ci": {
                    "cache": true,
                    "dependsOn": [],
                    "executor": "nx:noop",
                    "inputs": [
                      "default",
                      "^production",
                      "^{projectRoot}/tsconfig*.json",
                      {
                        "externalDependencies": [
                          "@playwright/test",
                        ],
                      },
                      {
                        "env": "CI",
                      },
                    ],
                    "metadata": {
                      "description": "Runs Playwright Tests in CI",
                      "help": {
                        "command": "npx playwright test --help",
                        "example": {
                          "options": {
                            "workers": 1,
                          },
                        },
                      },
                      "nonAtomizedTarget": "e2e",
                      "technologies": [
                        "playwright",
                      ],
                    },
                    "outputs": [
                      "{projectRoot}/test-results",
                    ],
                    "parallelism": false,
                  },
                  "e2e-ci--merge-reports": {
                    "cache": true,
                    "continuous": false,
                    "executor": "@nx/playwright:merge-reports",
                    "inputs": [
                      "default",
                      "^production",
                      "^{projectRoot}/tsconfig*.json",
                      {
                        "externalDependencies": [
                          "@playwright/test",
                        ],
                      },
                      {
                        "env": "CI",
                      },
                    ],
                    "metadata": {
                      "description": "Merges Playwright blob reports from atomized tasks to produce unified reports for the configured reporters.",
                      "technologies": [
                        "playwright",
                      ],
                    },
                    "options": {
                      "config": "playwright.config.js",
                      "expectedSuites": 0,
                    },
                    "outputs": [],
                  },
                  "playwright-install": {
                    "cache": false,
                    "executor": "@nx/playwright:install-browsers",
                    "metadata": {
                      "description": "Installs the browsers the Playwright tests use.",
                      "technologies": [
                        "playwright",
                      ],
                    },
                    "options": {
                      "browsers": [
                        "chromium",
                      ],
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

  it('should create nodes with reporters configured', async () => {
    await mockPlaywrightConfig(tempFs, {
      reporter: [
        ['list'],
        [
          'json',
          // test absolute path
          { outputFile: join(tempFs.tempDir, 'test-results/report.json') },
        ],
        // test relative path
        ['html', { outputFolder: 'test-results/html' }],
      ],
    });
    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        targetName: 'e2e',
      },
      context
    );

    expect(results).toMatchInlineSnapshot(`
      [
        [
          "playwright.config.js",
          {
            "projects": {
              ".": {
                "metadata": {
                  "targetGroups": {
                    "E2E (CI)": [
                      "e2e-ci",
                      "e2e-ci--merge-reports",
                    ],
                  },
                },
                "root": ".",
                "targets": {
                  "e2e": {
                    "cache": true,
                    "command": "playwright test",
                    "dependsOn": [
                      {
                        "target": "playwright-install",
                      },
                    ],
                    "inputs": [
                      "default",
                      "^production",
                      "^{projectRoot}/tsconfig*.json",
                      {
                        "externalDependencies": [
                          "@playwright/test",
                        ],
                      },
                      {
                        "env": "CI",
                      },
                    ],
                    "metadata": {
                      "description": "Runs Playwright Tests",
                      "help": {
                        "command": "npx playwright test --help",
                        "example": {
                          "options": {
                            "workers": 1,
                          },
                        },
                      },
                      "technologies": [
                        "playwright",
                      ],
                    },
                    "options": {
                      "cwd": "{projectRoot}",
                    },
                    "outputs": [
                      "{projectRoot}/test-results",
                      "{projectRoot}/test-results/report.json",
                      "{projectRoot}/test-results/html",
                    ],
                    "parallelism": false,
                  },
                  "e2e-ci": {
                    "cache": true,
                    "dependsOn": [],
                    "executor": "nx:noop",
                    "inputs": [
                      "default",
                      "^production",
                      "^{projectRoot}/tsconfig*.json",
                      {
                        "externalDependencies": [
                          "@playwright/test",
                        ],
                      },
                      {
                        "env": "CI",
                      },
                    ],
                    "metadata": {
                      "description": "Runs Playwright Tests in CI",
                      "help": {
                        "command": "npx playwright test --help",
                        "example": {
                          "options": {
                            "workers": 1,
                          },
                        },
                      },
                      "nonAtomizedTarget": "e2e",
                      "technologies": [
                        "playwright",
                      ],
                    },
                    "outputs": [
                      "{projectRoot}/test-results",
                      "{projectRoot}/test-results/report.json",
                      "{projectRoot}/test-results/html",
                    ],
                    "parallelism": false,
                  },
                  "e2e-ci--merge-reports": {
                    "cache": true,
                    "continuous": false,
                    "executor": "@nx/playwright:merge-reports",
                    "inputs": [
                      "default",
                      "^production",
                      "^{projectRoot}/tsconfig*.json",
                      {
                        "externalDependencies": [
                          "@playwright/test",
                        ],
                      },
                      {
                        "env": "CI",
                      },
                    ],
                    "metadata": {
                      "description": "Merges Playwright blob reports from atomized tasks to produce unified reports for the configured reporters.",
                      "technologies": [
                        "playwright",
                      ],
                    },
                    "options": {
                      "config": "playwright.config.js",
                      "expectedSuites": 0,
                    },
                    "outputs": [
                      "{projectRoot}/test-results/report.json",
                      "{projectRoot}/test-results/html",
                    ],
                  },
                  "playwright-install": {
                    "cache": false,
                    "executor": "@nx/playwright:install-browsers",
                    "metadata": {
                      "description": "Installs the browsers the Playwright tests use.",
                      "technologies": [
                        "playwright",
                      ],
                    },
                    "options": {
                      "browsers": [
                        "chromium",
                      ],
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

  it('should create nodes for distributed CI', async () => {
    await mockPlaywrightConfig(
      tempFs,
      `module.exports = {
      testDir: 'tests',
      testIgnore: [/.*skip.*/, '**/ignored/**'],
      reporter: [
        ['html', { outputFolder: 'test-results/html' }],
        ['junit', { outputFile: 'test-results/report.xml' }],
      ],
    }`
    );
    await tempFs.createFiles({
      'tests/run-me.spec.ts': '',
      'tests/run-me-2.spec.ts': '',
      'tests/skip-me.spec.ts': '',
      'tests/ignored/run-me.spec.ts': '',
      'not-tests/run-me.spec.ts': '',
    });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
      },
      context
    );
    const project = results[0][1].projects['.'];
    const { targets } = project;
    expect(project.metadata.targetGroups).toMatchInlineSnapshot(`
      {
        "E2E (CI)": [
          "e2e-ci--tests/run-me-2.spec.ts",
          "e2e-ci--tests/run-me.spec.ts",
          "e2e-ci",
          "e2e-ci--merge-reports",
        ],
      }
    `);
    expect(targets['e2e-ci']).toMatchInlineSnapshot(`
      {
        "cache": true,
        "dependsOn": [
          {
            "options": "forward",
            "params": "forward",
            "target": "e2e-ci--tests/run-me-2.spec.ts",
          },
          {
            "options": "forward",
            "params": "forward",
            "target": "e2e-ci--tests/run-me.spec.ts",
          },
        ],
        "executor": "nx:noop",
        "inputs": [
          "default",
          "^production",
          "^{projectRoot}/tsconfig*.json",
          {
            "externalDependencies": [
              "@playwright/test",
            ],
          },
          {
            "env": "CI",
          },
        ],
        "metadata": {
          "description": "Runs Playwright Tests in CI",
          "help": {
            "command": "npx playwright test --help",
            "example": {
              "options": {
                "workers": 1,
              },
            },
          },
          "nonAtomizedTarget": "e2e",
          "technologies": [
            "playwright",
          ],
        },
        "outputs": [
          "{projectRoot}/test-results",
          "{projectRoot}/test-results/html",
          "{projectRoot}/test-results/report.xml",
        ],
        "parallelism": false,
      }
    `);
    expect(targets['e2e-ci--tests/run-me.spec.ts']).toMatchInlineSnapshot(`
      {
        "cache": true,
        "command": "playwright test tests/run-me.spec.ts --output=test-results/tests-run-me-spec-ts",
        "dependsOn": [
          {
            "target": "playwright-install",
          },
        ],
        "inputs": [
          "default",
          "^production",
          "^{projectRoot}/tsconfig*.json",
          {
            "externalDependencies": [
              "@playwright/test",
            ],
          },
          {
            "env": "CI",
          },
        ],
        "metadata": {
          "description": "Runs Playwright Tests in tests/run-me.spec.ts in CI",
          "help": {
            "command": "npx playwright test --help",
            "example": {
              "options": {
                "workers": 1,
              },
            },
          },
          "technologies": [
            "playwright",
          ],
          "testFileDirectives": {
            "file": "tests/run-me.spec.ts",
            "ignore-server-inputs": true,
          },
        },
        "options": {
          "cwd": "{projectRoot}",
          "env": {
            "PLAYWRIGHT_HTML_OUTPUT_DIR": "test-results/html/tests-run-me-spec-ts",
            "PLAYWRIGHT_HTML_REPORT": "test-results/html/tests-run-me-spec-ts",
            "PLAYWRIGHT_JUNIT_OUTPUT_FILE": "test-results/tests-run-me-spec-ts/report.xml",
          },
        },
        "outputs": [
          "{projectRoot}/test-results/tests-run-me-spec-ts",
          "{projectRoot}/test-results/html/tests-run-me-spec-ts",
          "{projectRoot}/test-results/tests-run-me-spec-ts/report.xml",
        ],
        "parallelism": false,
      }
    `);
    expect(targets['e2e-ci--tests/run-me-2.spec.ts']).toMatchInlineSnapshot(`
      {
        "cache": true,
        "command": "playwright test tests/run-me-2.spec.ts --output=test-results/tests-run-me-2-spec-ts",
        "dependsOn": [
          {
            "target": "playwright-install",
          },
        ],
        "inputs": [
          "default",
          "^production",
          "^{projectRoot}/tsconfig*.json",
          {
            "externalDependencies": [
              "@playwright/test",
            ],
          },
          {
            "env": "CI",
          },
        ],
        "metadata": {
          "description": "Runs Playwright Tests in tests/run-me-2.spec.ts in CI",
          "help": {
            "command": "npx playwright test --help",
            "example": {
              "options": {
                "workers": 1,
              },
            },
          },
          "technologies": [
            "playwright",
          ],
          "testFileDirectives": {
            "file": "tests/run-me-2.spec.ts",
            "ignore-server-inputs": true,
          },
        },
        "options": {
          "cwd": "{projectRoot}",
          "env": {
            "PLAYWRIGHT_HTML_OUTPUT_DIR": "test-results/html/tests-run-me-2-spec-ts",
            "PLAYWRIGHT_HTML_REPORT": "test-results/html/tests-run-me-2-spec-ts",
            "PLAYWRIGHT_JUNIT_OUTPUT_FILE": "test-results/tests-run-me-2-spec-ts/report.xml",
          },
        },
        "outputs": [
          "{projectRoot}/test-results/tests-run-me-2-spec-ts",
          "{projectRoot}/test-results/html/tests-run-me-2-spec-ts",
          "{projectRoot}/test-results/tests-run-me-2-spec-ts/report.xml",
        ],
        "parallelism": false,
      }
    `);
    expect(targets['e2e-ci--tests/skip-me.spec.ts']).not.toBeDefined();
    expect(targets['e2e-ci--tests/ignored/run-me.spec.ts']).not.toBeDefined();
    expect(targets['e2e-ci--not-tests/run-me.spec.ts']).not.toBeDefined();
  });

  it('should create nodes for distributed CI and merge reports', async () => {
    await mockPlaywrightConfig(
      tempFs,
      `module.exports = {
      testDir: 'tests',
      reporter: [
        ['html', { outputFolder: 'test-results/html' }],
        ['junit', { outputFile: 'test-results/report.xml' }],
        ['blob', { outputFile: 'blob-report/blob.zip' }],
      ],
    }`
    );
    await tempFs.createFiles({
      'tests/run-me.spec.ts': '',
      'tests/run-me-2.spec.ts': '',
    });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
      },
      context
    );
    const project = results[0][1].projects['.'];
    const { targets } = project;
    expect(project.metadata.targetGroups).toMatchInlineSnapshot(`
      {
        "E2E (CI)": [
          "e2e-ci--tests/run-me-2.spec.ts",
          "e2e-ci--tests/run-me.spec.ts",
          "e2e-ci",
          "e2e-ci--merge-reports",
        ],
      }
    `);
    expect(targets['e2e-ci']).toMatchInlineSnapshot(`
      {
        "cache": true,
        "dependsOn": [
          {
            "options": "forward",
            "params": "forward",
            "target": "e2e-ci--tests/run-me-2.spec.ts",
          },
          {
            "options": "forward",
            "params": "forward",
            "target": "e2e-ci--tests/run-me.spec.ts",
          },
        ],
        "executor": "nx:noop",
        "inputs": [
          "default",
          "^production",
          "^{projectRoot}/tsconfig*.json",
          {
            "externalDependencies": [
              "@playwright/test",
            ],
          },
          {
            "env": "CI",
          },
        ],
        "metadata": {
          "description": "Runs Playwright Tests in CI",
          "help": {
            "command": "npx playwright test --help",
            "example": {
              "options": {
                "workers": 1,
              },
            },
          },
          "nonAtomizedTarget": "e2e",
          "technologies": [
            "playwright",
          ],
        },
        "outputs": [
          "{projectRoot}/test-results",
          "{projectRoot}/test-results/html",
          "{projectRoot}/test-results/report.xml",
          "{projectRoot}/blob-report",
        ],
        "parallelism": false,
      }
    `);
    expect(targets['e2e-ci--tests/run-me.spec.ts']).toMatchInlineSnapshot(`
      {
        "cache": true,
        "command": "playwright test tests/run-me.spec.ts --output=test-results/tests-run-me-spec-ts",
        "dependsOn": [
          {
            "target": "playwright-install",
          },
        ],
        "inputs": [
          "default",
          "^production",
          "^{projectRoot}/tsconfig*.json",
          {
            "externalDependencies": [
              "@playwright/test",
            ],
          },
          {
            "env": "CI",
          },
        ],
        "metadata": {
          "description": "Runs Playwright Tests in tests/run-me.spec.ts in CI",
          "help": {
            "command": "npx playwright test --help",
            "example": {
              "options": {
                "workers": 1,
              },
            },
          },
          "technologies": [
            "playwright",
          ],
          "testFileDirectives": {
            "file": "tests/run-me.spec.ts",
            "ignore-server-inputs": true,
          },
        },
        "options": {
          "cwd": "{projectRoot}",
          "env": {
            "PLAYWRIGHT_BLOB_OUTPUT_FILE": "blob-report/tests-run-me-spec-ts.zip",
            "PLAYWRIGHT_HTML_OUTPUT_DIR": "test-results/html/tests-run-me-spec-ts",
            "PLAYWRIGHT_HTML_REPORT": "test-results/html/tests-run-me-spec-ts",
            "PLAYWRIGHT_JUNIT_OUTPUT_FILE": "test-results/tests-run-me-spec-ts/report.xml",
          },
        },
        "outputs": [
          "{projectRoot}/test-results/tests-run-me-spec-ts",
          "{projectRoot}/test-results/html/tests-run-me-spec-ts",
          "{projectRoot}/test-results/tests-run-me-spec-ts/report.xml",
          "{projectRoot}/blob-report/tests-run-me-spec-ts.zip",
        ],
        "parallelism": false,
      }
    `);
    expect(targets['e2e-ci--tests/run-me-2.spec.ts']).toMatchInlineSnapshot(`
      {
        "cache": true,
        "command": "playwright test tests/run-me-2.spec.ts --output=test-results/tests-run-me-2-spec-ts",
        "dependsOn": [
          {
            "target": "playwright-install",
          },
        ],
        "inputs": [
          "default",
          "^production",
          "^{projectRoot}/tsconfig*.json",
          {
            "externalDependencies": [
              "@playwright/test",
            ],
          },
          {
            "env": "CI",
          },
        ],
        "metadata": {
          "description": "Runs Playwright Tests in tests/run-me-2.spec.ts in CI",
          "help": {
            "command": "npx playwright test --help",
            "example": {
              "options": {
                "workers": 1,
              },
            },
          },
          "technologies": [
            "playwright",
          ],
          "testFileDirectives": {
            "file": "tests/run-me-2.spec.ts",
            "ignore-server-inputs": true,
          },
        },
        "options": {
          "cwd": "{projectRoot}",
          "env": {
            "PLAYWRIGHT_BLOB_OUTPUT_FILE": "blob-report/tests-run-me-2-spec-ts.zip",
            "PLAYWRIGHT_HTML_OUTPUT_DIR": "test-results/html/tests-run-me-2-spec-ts",
            "PLAYWRIGHT_HTML_REPORT": "test-results/html/tests-run-me-2-spec-ts",
            "PLAYWRIGHT_JUNIT_OUTPUT_FILE": "test-results/tests-run-me-2-spec-ts/report.xml",
          },
        },
        "outputs": [
          "{projectRoot}/test-results/tests-run-me-2-spec-ts",
          "{projectRoot}/test-results/html/tests-run-me-2-spec-ts",
          "{projectRoot}/test-results/tests-run-me-2-spec-ts/report.xml",
          "{projectRoot}/blob-report/tests-run-me-2-spec-ts.zip",
        ],
        "parallelism": false,
      }
    `);
    expect(targets['e2e-ci--merge-reports']).toMatchInlineSnapshot(`
      {
        "cache": true,
        "continuous": false,
        "executor": "@nx/playwright:merge-reports",
        "inputs": [
          "default",
          "^production",
          "^{projectRoot}/tsconfig*.json",
          {
            "externalDependencies": [
              "@playwright/test",
            ],
          },
          {
            "env": "CI",
          },
        ],
        "metadata": {
          "description": "Merges Playwright blob reports from atomized tasks to produce unified reports for the configured reporters.",
          "technologies": [
            "playwright",
          ],
        },
        "options": {
          "config": "playwright.config.js",
          "expectedSuites": 2,
        },
        "outputs": [
          "{projectRoot}/test-results/html",
          "{projectRoot}/test-results/report.xml",
        ],
      }
    `);
  });

  it('should quote atomized spec and output paths containing shell metacharacters', async () => {
    await mockPlaywrightConfig(tempFs, { testDir: 'tests' });
    await tempFs.createFiles({ 'tests/a$(touch pwned).spec.ts': '' });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      { targetName: 'e2e', ciTargetName: 'e2e-ci' },
      context
    );

    const { targets } = results[0][1].projects['.'];
    expect(targets['e2e-ci--tests/a$(touch pwned).spec.ts'].command).toBe(
      process.platform === 'win32'
        ? `playwright test "tests/a$(touch pwned).spec.ts" --output="test-results/tests-a$(touch pwned)-spec-ts"`
        : `playwright test 'tests/a$(touch pwned).spec.ts' --output='test-results/tests-a$(touch pwned)-spec-ts'`
    );
  });

  it('should infer dependsOn using the task run in the webServer.command and not set parallelism to false', async () => {
    await mockPlaywrightConfig(tempFs, {
      testDir: 'tests',
      webServer: {
        command: 'npx nx run app1:serve',
        reuseExistingServer: true,
      },
    });
    await tempFs.createFiles({
      'tests/run-me.spec.ts': '',
      'tests/run-me-2.spec.ts': '',
    });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
      },
      context
    );
    const project = results[0][1].projects['.'];
    const { targets } = project;
    expect(targets['e2e']).toMatchInlineSnapshot(`
      {
        "cache": true,
        "command": "playwright test",
        "dependsOn": [
          {
            "projects": [
              "app1",
            ],
            "target": "serve",
            "waitFor": "ready",
          },
          {
            "target": "playwright-install",
          },
        ],
        "inputs": [
          "default",
          "^production",
          "^{projectRoot}/tsconfig*.json",
          {
            "externalDependencies": [
              "@playwright/test",
            ],
          },
          {
            "env": "CI",
          },
        ],
        "metadata": {
          "description": "Runs Playwright Tests",
          "help": {
            "command": "npx playwright test --help",
            "example": {
              "options": {
                "workers": 1,
              },
            },
          },
          "technologies": [
            "playwright",
          ],
        },
        "options": {
          "cwd": "{projectRoot}",
        },
        "outputs": [
          "{projectRoot}/test-results",
        ],
      }
    `);
    expect(targets['e2e-ci']).toMatchInlineSnapshot(`
      {
        "cache": true,
        "dependsOn": [
          {
            "options": "forward",
            "params": "forward",
            "target": "e2e-ci--tests/run-me-2.spec.ts",
          },
          {
            "options": "forward",
            "params": "forward",
            "target": "e2e-ci--tests/run-me.spec.ts",
          },
        ],
        "executor": "nx:noop",
        "inputs": [
          "default",
          "^production",
          "^{projectRoot}/tsconfig*.json",
          {
            "externalDependencies": [
              "@playwright/test",
            ],
          },
          {
            "env": "CI",
          },
        ],
        "metadata": {
          "description": "Runs Playwright Tests in CI",
          "help": {
            "command": "npx playwright test --help",
            "example": {
              "options": {
                "workers": 1,
              },
            },
          },
          "nonAtomizedTarget": "e2e",
          "technologies": [
            "playwright",
          ],
        },
        "outputs": [
          "{projectRoot}/test-results",
        ],
      }
    `);
    expect(project.metadata.targetGroups).toMatchInlineSnapshot(`
      {
        "E2E (CI)": [
          "e2e-ci--tests/run-me-2.spec.ts",
          "e2e-ci--tests/run-me.spec.ts",
          "e2e-ci",
          "e2e-ci--merge-reports",
        ],
      }
    `);
    expect(targets['e2e-ci--tests/run-me.spec.ts']).toMatchInlineSnapshot(`
      {
        "cache": true,
        "command": "playwright test tests/run-me.spec.ts --output=test-results/tests-run-me-spec-ts",
        "dependsOn": [
          {
            "projects": [
              "app1",
            ],
            "target": "serve",
            "waitFor": "ready",
          },
          {
            "target": "playwright-install",
          },
        ],
        "inputs": [
          "default",
          "^production",
          "^{projectRoot}/tsconfig*.json",
          {
            "externalDependencies": [
              "@playwright/test",
            ],
          },
          {
            "env": "CI",
          },
        ],
        "metadata": {
          "description": "Runs Playwright Tests in tests/run-me.spec.ts in CI",
          "help": {
            "command": "npx playwright test --help",
            "example": {
              "options": {
                "workers": 1,
              },
            },
          },
          "technologies": [
            "playwright",
          ],
          "testFileDirectives": {
            "file": "tests/run-me.spec.ts",
            "ignore-server-inputs": true,
          },
        },
        "options": {
          "cwd": "{projectRoot}",
          "env": {},
        },
        "outputs": [
          "{projectRoot}/test-results/tests-run-me-spec-ts",
        ],
      }
    `);
    expect(targets['e2e-ci--tests/run-me-2.spec.ts']).toMatchInlineSnapshot(`
      {
        "cache": true,
        "command": "playwright test tests/run-me-2.spec.ts --output=test-results/tests-run-me-2-spec-ts",
        "dependsOn": [
          {
            "projects": [
              "app1",
            ],
            "target": "serve",
            "waitFor": "ready",
          },
          {
            "target": "playwright-install",
          },
        ],
        "inputs": [
          "default",
          "^production",
          "^{projectRoot}/tsconfig*.json",
          {
            "externalDependencies": [
              "@playwright/test",
            ],
          },
          {
            "env": "CI",
          },
        ],
        "metadata": {
          "description": "Runs Playwright Tests in tests/run-me-2.spec.ts in CI",
          "help": {
            "command": "npx playwright test --help",
            "example": {
              "options": {
                "workers": 1,
              },
            },
          },
          "technologies": [
            "playwright",
          ],
          "testFileDirectives": {
            "file": "tests/run-me-2.spec.ts",
            "ignore-server-inputs": true,
          },
        },
        "options": {
          "cwd": "{projectRoot}",
          "env": {},
        },
        "outputs": [
          "{projectRoot}/test-results/tests-run-me-2-spec-ts",
        ],
      }
    `);
  });

  it('should infer a wait-for-webserver task and wire the e2e and atomized CI tasks to it when the webServer defines a port', async () => {
    await mockPlaywrightConfig(tempFs, {
      testDir: 'tests',
      webServer: {
        command: 'npx nx run app1:serve',
        port: 4200,
        reuseExistingServer: true,
      },
    });
    await tempFs.createFiles({
      'tests/run-me.spec.ts': '',
      'tests/run-me-2.spec.ts': '',
    });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        waitForWebServer: true,
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
        installBrowsers: false,
      },
      context
    );
    const project = results[0][1].projects['.'];
    const { targets } = project;

    expect(targets['e2e--wait-for-webserver']).toEqual({
      executor: '@nx/playwright:wait-for-webserver',
      cache: false,
      options: { servers: [{ port: 4200 }] },
      dependsOn: [{ projects: ['app1'], target: 'serve', waitFor: 'ready' }],
      metadata: {
        technologies: ['playwright'],
        description:
          'Waits for the E2E web server(s) to be ready before the Playwright test tasks run.',
      },
    });
    // atomized CI tasks keep the continuous serve dependency (to keep it alive)
    // and add the discrete readiness gate as a barrier.
    expect(targets['e2e-ci--tests/run-me.spec.ts'].dependsOn).toEqual([
      { projects: ['app1'], target: 'serve', waitFor: 'ready' },
      { target: 'e2e--wait-for-webserver' },
    ]);
    expect(targets['e2e-ci--tests/run-me-2.spec.ts'].dependsOn).toEqual([
      { projects: ['app1'], target: 'serve', waitFor: 'ready' },
      { target: 'e2e--wait-for-webserver' },
    ]);
    // the non-CI e2e task shares the same readiness gate as a barrier on top of
    // the continuous serve dependency.
    expect(targets['e2e'].dependsOn).toEqual([
      { projects: ['app1'], target: 'serve', waitFor: 'ready' },
      { target: 'e2e--wait-for-webserver' },
    ]);
    expect(project.metadata.targetGroups['E2E (CI)']).not.toContain(
      'e2e--wait-for-webserver'
    );
  });

  it('waits only for the serve task to start when waitForServerReady is false', async () => {
    await mockPlaywrightConfig(tempFs, {
      testDir: 'tests',
      webServer: {
        command: 'npx nx run app1:serve',
        port: 4200,
        reuseExistingServer: true,
      },
    });
    await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        waitForWebServer: true,
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
        installBrowsers: false,
        waitForServerReady: false,
      },
      context
    );
    const { targets } = results[0][1].projects['.'];

    const withGate = [
      { projects: ['app1'], target: 'serve' },
      { target: 'e2e--wait-for-webserver' },
    ];
    expect(targets['e2e'].dependsOn).toEqual(withGate);
    expect(targets['e2e-ci--tests/run-me.spec.ts'].dependsOn).toEqual(withGate);
    expect(targets['e2e--wait-for-webserver'].dependsOn).toEqual([
      { projects: ['app1'], target: 'serve' },
    ]);
  });

  it("runs the wait-for-webserver task under its own env files, not the atomized target group's", async () => {
    // A task in the CI target group loads the group's `nonAtomizedTarget`
    // dotenv files at run time; the gate's probe env is checked at graph time
    // against the files named after the gate, so the two must agree.
    await mockPlaywrightConfig(tempFs, {
      testDir: 'tests',
      webServer: {
        command: 'npx nx run app1:serve',
        port: 4200,
        reuseExistingServer: true,
      },
    });
    await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      { targetName: 'e2e', ciTargetName: 'e2e-ci' },
      context
    );
    const project = results[0][1].projects['.'];
    const graph: ProjectGraph = {
      nodes: {
        proj: { name: 'proj', type: 'app', data: { root: '.', ...project } },
      },
      dependencies: {},
    };
    const taskFor = (target: string): Task =>
      ({
        id: `proj:${target}`,
        target: { project: 'proj', target },
        projectRoot: '.',
        overrides: {},
        outputs: [],
        parallelism: true,
      }) as Task;

    expect(
      getEnvFilesForTask(taskFor('e2e--wait-for-webserver'), graph)
    ).toEqual(getEnvPathsForTask('.', 'e2e--wait-for-webserver'));
    expect(
      getEnvFilesForTask(taskFor('e2e-ci--tests/run-me.spec.ts'), graph)
    ).toEqual(getEnvPathsForTask('.', 'e2e-ci', undefined, 'e2e'));
  });

  it('resolves testMatch and testIgnore whose elements read env the config wrote while loading', async () => {
    // The getters run when the pattern elements are read, not when the config
    // loads, so they only see the config's env writes if the plugin reads
    // every pattern element before those writes are restored.
    await mockPlaywrightConfig(
      tempFs,
      `process.env.PW_FROM_CONFIG_MATCH = '**/*.spec.ts';
process.env.PW_FROM_CONFIG_IGNORE = '**/skip-me.spec.ts';
const testMatch = [];
Object.defineProperty(testMatch, '0', {
  enumerable: true,
  get: () => process.env.PW_FROM_CONFIG_MATCH,
});
const testIgnore = [];
Object.defineProperty(testIgnore, '0', {
  enumerable: true,
  get: () => process.env.PW_FROM_CONFIG_IGNORE,
});
module.exports = { testDir: 'tests', testMatch, testIgnore };`
    );
    await tempFs.createFiles({
      'tests/run-me.spec.ts': '',
      'tests/skip-me.spec.ts': '',
    });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      { targetName: 'e2e', ciTargetName: 'e2e-ci' },
      context
    );

    const targets = results[0][1].projects['.'].targets;
    expect(targets['e2e-ci--tests/run-me.spec.ts']).toBeDefined();
    expect(targets['e2e-ci--tests/skip-me.spec.ts']).toBeUndefined();
    expect(process.env.PW_FROM_CONFIG_MATCH).toBeUndefined();
  });

  it('does not infer a wait-for-webserver task when waitForWebServer is false', async () => {
    await mockPlaywrightConfig(tempFs, {
      testDir: 'tests',
      webServer: {
        command: 'npx nx run app1:serve',
        port: 4200,
        reuseExistingServer: true,
      },
    });
    await tempFs.createFiles({
      'tests/run-me.spec.ts': '',
    });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
        installBrowsers: false,
        waitForWebServer: false,
      },
      context
    );
    const project = results[0][1].projects['.'];
    const { targets } = project;

    // No gate is inferred; the serve dependency stays so the tests still start
    // the server, but readiness falls back to Playwright's own probe.
    expect(targets['e2e--wait-for-webserver']).toBeUndefined();
    expect(targets['e2e'].dependsOn).toEqual([
      { projects: ['app1'], target: 'serve', waitFor: 'ready' },
    ]);
    expect(targets['e2e-ci--tests/run-me.spec.ts'].dependsOn).toEqual([
      { projects: ['app1'], target: 'serve', waitFor: 'ready' },
    ]);
    expect(project.metadata.targetGroups['E2E (CI)']).not.toContain(
      'e2e--wait-for-webserver'
    );
  });

  it('does not infer a wait-for-webserver task by default', async () => {
    await mockPlaywrightConfig(tempFs, {
      testDir: 'tests',
      webServer: {
        command: 'npx nx run app1:serve',
        port: 4200,
        reuseExistingServer: true,
      },
    });
    await tempFs.createFiles({
      'tests/run-me.spec.ts': '',
    });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
        installBrowsers: false,
      },
      context
    );
    const project = results[0][1].projects['.'];
    const { targets } = project;

    // No gate is inferred; the serve dependency stays so the tests still start
    // the server, but readiness falls back to Playwright's own probe.
    expect(targets['e2e--wait-for-webserver']).toBeUndefined();
    expect(targets['e2e'].dependsOn).toEqual([
      { projects: ['app1'], target: 'serve', waitFor: 'ready' },
    ]);
    expect(targets['e2e-ci--tests/run-me.spec.ts'].dependsOn).toEqual([
      { projects: ['app1'], target: 'serve', waitFor: 'ready' },
    ]);
    expect(project.metadata.targetGroups['E2E (CI)']).not.toContain(
      'e2e--wait-for-webserver'
    );
  });

  describe('a test file with an @nx-depends-on directive', () => {
    const scopedInputs = [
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
      { externalDependencies: ['@playwright/test'] },
      { env: 'CI' },
    ];

    async function atomizedTargets() {
      const results = await createNodesFunction(
        ['playwright.config.js'],
        {
          targetName: 'e2e',
          ciTargetName: 'e2e-ci',
          installBrowsers: false,
          waitForWebServer: true,
        },
        context
      );
      return results[0][1].projects['.'].targets;
    }

    it("scopes its atomized target's dependency inputs and server edge", async () => {
      await mockPlaywrightConfig(tempFs, {
        testDir: 'tests',
        webServer: {
          command: 'npx nx run app1:serve',
          port: 4200,
          reuseExistingServer: true,
        },
      });
      await tempFs.createFiles({
        'tests/feature.spec.ts':
          '// @nx-depends-on: feature, feature-utils\nimport { test } from "@playwright/test";\n',
        'tests/other.spec.ts': 'import { test } from "@playwright/test";\n',
      });

      const targets = await atomizedTargets();

      expect(targets['e2e-ci--tests/feature.spec.ts'].inputs).toEqual(
        scopedInputs
      );
      expect(targets['e2e-ci--tests/feature.spec.ts'].dependsOn).toEqual([
        {
          projects: ['app1'],
          target: 'serve',
          inputs: false,
          waitFor: 'ready',
        },
        { target: 'e2e--wait-for-webserver' },
      ]);
      // Files without the directive keep today's targets exactly.
      expect(targets['e2e-ci--tests/other.spec.ts'].inputs).toEqual(
        targets['e2e-ci'].inputs
      );
      expect(targets['e2e-ci--tests/other.spec.ts'].dependsOn).toEqual([
        { projects: ['app1'], target: 'serve', waitFor: 'ready' },
        { target: 'e2e--wait-for-webserver' },
      ]);
    });

    it('only scopes the inputs when Playwright starts the server itself', async () => {
      await mockPlaywrightConfig(tempFs, { testDir: 'tests' });
      await tempFs.createFiles({
        'tests/feature.spec.ts': '// @nx-depends-on: feature, feature-utils\n',
      });

      const targets = await atomizedTargets();

      expect(targets['e2e-ci--tests/feature.spec.ts'].inputs).toEqual(
        scopedInputs
      );
      expect(
        targets['e2e-ci--tests/feature.spec.ts'].dependsOn
      ).toBeUndefined();
    });

    it('ignores a directive that lists no projects, with a warning naming the spec', async () => {
      await mockPlaywrightConfig(tempFs, {
        testDir: 'tests',
        webServer: {
          command: 'npx nx run app1:serve',
          port: 4200,
          reuseExistingServer: true,
        },
      });
      await tempFs.createFiles({
        'tests/feature.spec.ts': '// @nx-depends-on:\n',
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const targets = await atomizedTargets();

        expect(targets['e2e-ci--tests/feature.spec.ts'].inputs).toEqual(
          targets['e2e-ci'].inputs
        );
        expect(targets['e2e-ci--tests/feature.spec.ts'].dependsOn).toEqual([
          { projects: ['app1'], target: 'serve', waitFor: 'ready' },
          { target: 'e2e--wait-for-webserver' },
        ]);
        expect(warn).toHaveBeenCalledWith(
          'tests/feature.spec.ts: "@nx-depends-on:" lists no projects, so Nx ignores it. List the projects the test depends on, separated by commas.'
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('keeps the server inputs out and the inputs unchanged with "@nx-ignore-server-inputs"', async () => {
      await mockPlaywrightConfig(tempFs, {
        testDir: 'tests',
        webServer: {
          command: 'npx nx run app1:serve',
          port: 4200,
          reuseExistingServer: true,
        },
      });
      await tempFs.createFiles({
        'tests/feature.spec.ts':
          '// @nx-ignore-server-inputs\nimport "../../app1/src/feature";\n',
      });

      const targets = await atomizedTargets();

      expect(targets['e2e-ci--tests/feature.spec.ts'].inputs).toEqual(
        targets['e2e-ci'].inputs
      );
      expect(targets['e2e-ci--tests/feature.spec.ts'].dependsOn).toEqual([
        {
          projects: ['app1'],
          target: 'serve',
          inputs: false,
          waitFor: 'ready',
        },
        { target: 'e2e--wait-for-webserver' },
      ]);
    });

    it('accepts "@nx-ignore-server-inputs" without a warning when Playwright starts the server itself', async () => {
      await mockPlaywrightConfig(tempFs, { testDir: 'tests' });
      await tempFs.createFiles({
        'tests/feature.spec.ts': '// @nx-ignore-server-inputs\n',
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const targets = await atomizedTargets();

        expect(targets['e2e-ci--tests/feature.spec.ts'].inputs).toEqual(
          targets['e2e-ci'].inputs
        );
        expect(
          targets['e2e-ci--tests/feature.spec.ts'].dependsOn
        ).toBeUndefined();
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('ignores "@nx-ignore-server-inputs" with a value, with a warning naming the spec', async () => {
      await mockPlaywrightConfig(tempFs, {
        testDir: 'tests',
        webServer: {
          command: 'npx nx run app1:serve',
          port: 4200,
          reuseExistingServer: true,
        },
      });
      await tempFs.createFiles({
        'tests/feature.spec.ts': '// @nx-ignore-server-inputs: false\n',
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const targets = await atomizedTargets();

        expect(targets['e2e-ci--tests/feature.spec.ts'].inputs).toEqual(
          targets['e2e-ci'].inputs
        );
        expect(targets['e2e-ci--tests/feature.spec.ts'].dependsOn).toEqual([
          { projects: ['app1'], target: 'serve', waitFor: 'ready' },
          { target: 'e2e--wait-for-webserver' },
        ]);
        expect(warn).toHaveBeenCalledWith(
          'tests/feature.spec.ts: "@nx-ignore-server-inputs" takes no value, so Nx ignores it. Write "// @nx-ignore-server-inputs" alone.'
        );
      } finally {
        warn.mockRestore();
      }
    });
  });

  it('resolves the serve dependency under the task env even when waitForWebServer is false', async () => {
    const originalServeTarget = process.env.SERVE_TARGET;
    const originalWorkspaceRoot = workspaceRoot;
    delete process.env.SERVE_TARGET;
    setWorkspaceRoot(tempFs.tempDir);
    installFreshConfigEval();

    try {
      await mockPlaywrightConfig(
        tempFs,
        `module.exports = {
  testDir: 'tests',
  webServer: {
    command: process.env.SERVE_TARGET === 'mock'
      ? 'npx nx run app1:serve-mock'
      : 'npx nx run app1:serve',
    port: 4200,
    reuseExistingServer: true,
  },
};`
      );
      await tempFs.createFiles({
        'tests/run-me.spec.ts': '',
        '.env': 'SERVE_TARGET=mock\n',
      });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        {
          targetName: 'e2e',
          ciTargetName: 'e2e-ci',
          installBrowsers: false,
          waitForWebServer: false,
        },
        context
      );
      const { targets } = results[0][1].projects['.'];

      // The flag opts out of the gate only; the dependency still comes from
      // the config as the task's env would evaluate it.
      expect(targets['e2e--wait-for-webserver']).toBeUndefined();
      expect(targets['e2e'].dependsOn).toEqual([
        { projects: ['app1'], target: 'serve-mock', waitFor: 'ready' },
      ]);
      expect(targets['e2e-ci--tests/run-me.spec.ts'].dependsOn).toEqual([
        { projects: ['app1'], target: 'serve-mock', waitFor: 'ready' },
      ]);
    } finally {
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      if (originalServeTarget === undefined) {
        delete process.env.SERVE_TARGET;
      } else {
        process.env.SERVE_TARGET = originalServeTarget;
      }
    }
  });

  it('rebuilds cached dependencies on a dotenv change when waitForWebServer is false', async () => {
    const originalServeTarget = process.env.SERVE_TARGET;
    const originalWorkspaceRoot = workspaceRoot;
    delete process.env.SERVE_TARGET;
    setWorkspaceRoot(tempFs.tempDir);
    // With the gate opted out the dotenv still selects the dependencies, so
    // the disk cache key must fold it in; only a cache miss re-resolves.
    process.env.NX_CACHE_PROJECT_GRAPH = 'true';
    installFreshConfigEval();

    try {
      await tempFs.createFiles({
        'apps/e2e/project.json': '{}',
        'apps/e2e/playwright.config.js': `module.exports = {
  testDir: 'tests',
  webServer: {
    command: process.env.SERVE_TARGET === 'mock'
      ? 'npx nx run app1:serve-mock'
      : 'npx nx run app1:serve',
    port: 4200,
    reuseExistingServer: true,
  },
};`,
        'apps/e2e/tests/run-me.spec.ts': '',
        '.env': 'SERVE_TARGET=mock\n',
      });

      const run = async () =>
        (
          await createNodesFunction(
            ['apps/e2e/playwright.config.js'],
            {
              targetName: 'e2e',
              ciTargetName: 'e2e-ci',
              installBrowsers: false,
              waitForWebServer: false,
            },
            context
          )
        )[0][1].projects['apps/e2e'].targets;

      const first = await run();
      expect(first['e2e'].dependsOn).toEqual([
        { projects: ['app1'], target: 'serve-mock', waitFor: 'ready' },
      ]);

      await tempFs.createFile('.env', 'SERVE_TARGET=other\n');
      const second = await run();
      expect(second['e2e'].dependsOn).toEqual([
        { projects: ['app1'], target: 'serve', waitFor: 'ready' },
      ]);
    } finally {
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      process.env.NX_CACHE_PROJECT_GRAPH = 'false';
      if (originalServeTarget === undefined) {
        delete process.env.SERVE_TARGET;
      } else {
        process.env.SERVE_TARGET = originalServeTarget;
      }
    }
  });

  it('should infer a wait-for-webserver task using the url when the webServer defines a url', async () => {
    await mockPlaywrightConfig(tempFs, {
      testDir: 'tests',
      webServer: {
        command: 'npx nx run app1:serve',
        url: 'http://localhost:4200',
        reuseExistingServer: true,
      },
    });
    await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        waitForWebServer: true,
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
        installBrowsers: false,
      },
      context
    );
    const { targets } = results[0][1].projects['.'];

    expect(targets['e2e--wait-for-webserver'].options).toEqual({
      servers: [{ url: 'http://localhost:4200' }],
    });
    expect(targets['e2e-ci--tests/run-me.spec.ts'].dependsOn).toEqual([
      { projects: ['app1'], target: 'serve', waitFor: 'ready' },
      { target: 'e2e--wait-for-webserver' },
    ]);
  });

  it('resolves the task dotenv env before baking the wait-for-webserver gate', async () => {
    const originalBaseUrl = process.env.BASE_URL;
    const originalWorkspaceRoot = workspaceRoot;
    // Isolate the .env as the only source of BASE_URL; a value left in the
    // ambient env would satisfy the config on its own and mask the dotenv load.
    delete process.env.BASE_URL;
    // getGraphTimeDotEnvForTask resolves dotenv relative to the workspace root.
    setWorkspaceRoot(tempFs.tempDir);
    installFreshConfigEval();

    try {
      await mockPlaywrightConfig(
        tempFs,
        `module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: process.env.BASE_URL || 'http://localhost:4200',
    reuseExistingServer: true,
  },
};`
      );
      await tempFs.createFiles({
        'tests/run-me.spec.ts': '',
        '.env': 'BASE_URL=http://localhost:4301\n',
      });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        {
          waitForWebServer: true,
          targetName: 'e2e',
          ciTargetName: 'e2e-ci',
        },
        context
      );
      const { targets } = results[0][1].projects['.'];

      expect(targets['e2e--wait-for-webserver'].options).toEqual({
        servers: [{ url: 'http://localhost:4301' }],
      });
    } finally {
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      if (originalBaseUrl === undefined) {
        delete process.env.BASE_URL;
      } else {
        process.env.BASE_URL = originalBaseUrl;
      }
    }
  });

  it('keeps the gate when a concurrent config load writes a probe variable mid-resolution', async () => {
    const originalBaseUrl = process.env.BASE_URL;
    const originalWorkspaceRoot = workspaceRoot;
    delete process.env.BASE_URL;
    // Start from no probe variables: an inherited value could mask the
    // injected proxy divergence (a bare `*` NO_PROXY collapses every route),
    // letting the test pass against a live-env gate read.
    const probeVariables = [
      ...['http_proxy', 'https_proxy', 'all_proxy', 'no_proxy'].flatMap(
        (name) => [name, name.toUpperCase()]
      ),
      'NODE_EXTRA_CA_CERTS',
      'NODE_TLS_REJECT_UNAUTHORIZED',
    ];
    // Snapshot before any delete: Windows env keys are case-insensitive, so
    // deleting one spelling also clears its alias.
    const originalProbeValues: Record<string, string | undefined> = {};
    for (const variable of probeVariables) {
      originalProbeValues[variable] = process.env[variable];
    }
    for (const variable of probeVariables) {
      delete process.env[variable];
    }
    setWorkspaceRoot(tempFs.tempDir);
    // Config loads run in this process, so another project's load can write
    // env between this chain's child evaluation and its gate env read. The
    // gate env must come from the locked ambient snapshot: read from the live
    // env, the transient write registers as a probe divergence and drops a
    // gate the task env never diverged on.
    installFreshConfigEval(() => {
      process.env.HTTP_PROXY = 'http://transient.example:8080';
    });

    try {
      await mockPlaywrightConfig(
        tempFs,
        `module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: process.env.BASE_URL || 'http://localhost:4200',
    reuseExistingServer: true,
  },
};`
      );
      await tempFs.createFiles({
        'tests/run-me.spec.ts': '',
        '.env.e2e': 'BASE_URL=http://localhost:4301\n',
      });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        { waitForWebServer: true, targetName: 'e2e' },
        context
      );
      const { targets } = results[0][1].projects['.'];

      expect(targets['e2e--wait-for-webserver'].options).toEqual({
        servers: [{ url: 'http://localhost:4301' }],
      });
    } finally {
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      // Delete every spelling first, then restore the recorded values, so a
      // restore is never undone through a case-insensitive alias.
      for (const variable of probeVariables) {
        delete process.env[variable];
      }
      for (const variable of probeVariables) {
        if (originalProbeValues[variable] !== undefined) {
          process.env[variable] = originalProbeValues[variable];
        }
      }
      if (originalBaseUrl === undefined) {
        delete process.env.BASE_URL;
      } else {
        process.env.BASE_URL = originalBaseUrl;
      }
    }
  });

  it('creates a separate gate per chain when e2e and e2e-ci resolve different addresses', async () => {
    const originalBaseUrl = process.env.BASE_URL;
    const originalWorkspaceRoot = workspaceRoot;
    delete process.env.BASE_URL;
    setWorkspaceRoot(tempFs.tempDir);
    installFreshConfigEval();

    try {
      await mockPlaywrightConfig(
        tempFs,
        `module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: process.env.BASE_URL || 'http://localhost:4200',
    reuseExistingServer: true,
  },
};`
      );
      // The e2e-ci chain also loads .env.e2e-ci, which wins over .env.e2e, so
      // the two chains resolve different addresses and each gets its own gate.
      await tempFs.createFiles({
        'tests/run-me.spec.ts': '',
        '.env.e2e': 'BASE_URL=http://localhost:4301\n',
        '.env.e2e-ci': 'BASE_URL=http://localhost:4302\n',
      });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        {
          waitForWebServer: true,
          targetName: 'e2e',
          ciTargetName: 'e2e-ci',
        },
        context
      );
      const { targets } = results[0][1].projects['.'];

      expect(targets['e2e--wait-for-webserver'].options.servers).toEqual([
        { url: 'http://localhost:4301' },
      ]);
      expect(targets['e2e-ci--wait-for-webserver'].options.servers).toEqual([
        { url: 'http://localhost:4302' },
      ]);
      expect(targets['e2e'].dependsOn).toContainEqual({
        target: 'e2e--wait-for-webserver',
      });
      expect(targets['e2e-ci--tests/run-me.spec.ts'].dependsOn).toContainEqual({
        target: 'e2e-ci--wait-for-webserver',
      });
    } finally {
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      if (originalBaseUrl === undefined) {
        delete process.env.BASE_URL;
      } else {
        process.env.BASE_URL = originalBaseUrl;
      }
    }
  });

  it('skips the gate but keeps the dependency when a task env file changes how the server would be probed', async () => {
    const savedEnv = saveEnv([
      'HTTP_PROXY',
      'http_proxy',
      'NO_PROXY',
      'no_proxy',
    ]);
    const originalWorkspaceRoot = workspaceRoot;
    // The gate task runs under its own dotenv, so a task-scoped proxy
    // exclusion never reaches it: probing through the ambient proxy could time
    // out where Playwright's own probe (under the task env) goes direct.
    process.env.HTTP_PROXY = 'http://proxy.example:8080';
    setWorkspaceRoot(tempFs.tempDir);
    installFreshConfigEval();
    const warn = vi
      .spyOn(devkitInternal, 'emitPluginWorkerLog')
      .mockImplementation(() => {});

    try {
      await mockPlaywrightConfig(
        tempFs,
        `module.exports = {
  testDir: 'tests',
  webServer: [
    { command: 'npx nx run app1:serve', port: 4200, reuseExistingServer: true },
    { command: 'npx nx run api1:serve', url: 'http://localhost:4300', reuseExistingServer: true },
  ],
};`
      );
      await tempFs.createFiles({
        'tests/run-me.spec.ts': '',
        '.env.e2e': 'NO_PROXY=localhost\n',
      });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        {
          waitForWebServer: true,
          targetName: 'e2e',
          ciTargetName: 'e2e-ci',
        },
        context
      );
      const { targets } = results[0][1].projects['.'];

      // The whole chain's gate is skipped, the port-only server included: the
      // gate is a single task and a partial wait would claim readiness it
      // never checked.
      expect(targets['e2e--wait-for-webserver']).toBeUndefined();
      expect(targets['e2e-ci--wait-for-webserver']).toBeUndefined();
      expect(targets['e2e'].dependsOn).toContainEqual({
        projects: ['app1', 'api1'],
        target: 'serve',
        waitFor: 'ready',
      });
      expect(targets['e2e'].parallelism).toBeUndefined();
      // The warning names the diverging variables, never their values.
      expect(warn).toHaveBeenCalledWith(
        'warn',
        expect.stringContaining('NO_PROXY')
      );
      expect(warn).not.toHaveBeenCalledWith(
        'warn',
        expect.stringContaining('localhost')
      );
    } finally {
      warn.mockRestore();
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      restoreEnv(savedEnv);
    }
  });

  it('keeps the gate of a chain whose task env does not change the probe', async () => {
    const savedEnv = saveEnv([
      'HTTP_PROXY',
      'http_proxy',
      'NO_PROXY',
      'no_proxy',
    ]);
    const originalWorkspaceRoot = workspaceRoot;
    process.env.HTTP_PROXY = 'http://proxy.example:8080';
    setWorkspaceRoot(tempFs.tempDir);
    installFreshConfigEval();
    const warn = vi
      .spyOn(devkitInternal, 'emitPluginWorkerLog')
      .mockImplementation(() => {});

    try {
      await mockPlaywrightConfig(
        tempFs,
        `module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: 'http://localhost:4200',
    reuseExistingServer: true,
  },
};`
      );
      // Only the atomized chain loads the exclusion, so only its gate is
      // skipped; the e2e chain keeps its own.
      await tempFs.createFiles({
        'tests/run-me.spec.ts': '',
        '.env.e2e-ci': 'NO_PROXY=localhost\n',
      });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        {
          waitForWebServer: true,
          targetName: 'e2e',
          ciTargetName: 'e2e-ci',
        },
        context
      );
      const { targets } = results[0][1].projects['.'];

      expect(targets['e2e--wait-for-webserver'].options.servers).toEqual([
        { url: 'http://localhost:4200' },
      ]);
      expect(targets['e2e'].dependsOn).toContainEqual({
        target: 'e2e--wait-for-webserver',
      });
      expect(targets['e2e-ci--wait-for-webserver']).toBeUndefined();
      expect(targets['e2e-ci--tests/run-me.spec.ts'].dependsOn).toContainEqual({
        projects: ['app1'],
        target: 'serve',
        waitFor: 'ready',
      });
      expect(
        targets['e2e-ci--tests/run-me.spec.ts'].dependsOn
      ).not.toContainEqual(
        expect.objectContaining({ target: expect.stringContaining('wait-for') })
      );
      expect(warn).toHaveBeenCalledWith(
        'warn',
        expect.stringContaining('e2e-ci')
      );
    } finally {
      warn.mockRestore();
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      restoreEnv(savedEnv);
    }
  });

  it('keeps a port-only gate under a task env that only changes url probing', async () => {
    const savedEnv = saveEnv([
      'HTTP_PROXY',
      'http_proxy',
      'NO_PROXY',
      'no_proxy',
    ]);
    const originalWorkspaceRoot = workspaceRoot;
    process.env.HTTP_PROXY = 'http://proxy.example:8080';
    setWorkspaceRoot(tempFs.tempDir);
    installFreshConfigEval();

    try {
      await mockPlaywrightConfig(
        tempFs,
        `module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    port: 4200,
    reuseExistingServer: true,
  },
};`
      );
      // A port is probed with a raw TCP connect, which no proxy or TLS env
      // affects.
      await tempFs.createFiles({
        'tests/run-me.spec.ts': '',
        '.env.e2e': 'NO_PROXY=localhost\n',
      });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        {
          waitForWebServer: true,
          targetName: 'e2e',
          ciTargetName: 'e2e-ci',
        },
        context
      );
      const { targets } = results[0][1].projects['.'];

      expect(targets['e2e--wait-for-webserver'].options.servers).toEqual([
        { port: 4200 },
      ]);
    } finally {
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      restoreEnv(savedEnv);
    }
  });

  it('skips the gate when a task env file changes the TLS material of a verifying https probe', async () => {
    const savedEnv = saveEnv(['NODE_EXTRA_CA_CERTS']);
    const originalWorkspaceRoot = workspaceRoot;
    setWorkspaceRoot(tempFs.tempDir);
    installFreshConfigEval();
    const warn = vi
      .spyOn(devkitInternal, 'emitPluginWorkerLog')
      .mockImplementation(() => {});

    try {
      await mockPlaywrightConfig(
        tempFs,
        `module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: 'https://localhost:4200',
    reuseExistingServer: true,
  },
};`
      );
      await tempFs.createFiles({
        'tests/run-me.spec.ts': '',
        '.env.e2e': 'NODE_EXTRA_CA_CERTS=./certs/ca.pem\n',
      });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        {
          waitForWebServer: true,
          targetName: 'e2e',
          ciTargetName: 'e2e-ci',
        },
        context
      );
      const { targets } = results[0][1].projects['.'];

      expect(targets['e2e--wait-for-webserver']).toBeUndefined();
      expect(targets['e2e'].dependsOn).toContainEqual({
        projects: ['app1'],
        target: 'serve',
        waitFor: 'ready',
      });
      expect(warn).toHaveBeenCalledWith(
        'warn',
        expect.stringContaining('NODE_EXTRA_CA_CERTS')
      );
    } finally {
      warn.mockRestore();
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      restoreEnv(savedEnv);
    }
  });

  it('keeps the gate for a legacy Playwright whose tunnelled probe never verifies the TLS material', async () => {
    // Playwright before 1.59.0 skips certificate verification behind an http
    // proxy tunnel, as does the gate on that version, so a task-scoped CA
    // bundle changes neither probe and must not cost the gate.
    const savedEnv = saveEnv(['NODE_EXTRA_CA_CERTS', ...PROXY_ENV_NAMES]);
    const originalWorkspaceRoot = workspaceRoot;
    process.env.HTTPS_PROXY = 'http://proxy.example:8080';
    setWorkspaceRoot(tempFs.tempDir);
    installFreshConfigEval();

    try {
      // The project's own copy decides, as it does for the Playwright binary
      // the task runs, so it sits next to a current workspace-root copy.
      await tempFs.createFiles({
        'apps/e2e/project.json': '{}',
        'apps/e2e/playwright.config.js': LEGACY_TLS_CONFIG,
        'apps/e2e/tests/run-me.spec.ts': '',
        '.env.e2e': 'NODE_EXTRA_CA_CERTS=./certs/ca.pem\n',
        'apps/e2e/node_modules/@playwright/test/package.json':
          playwrightPackageJson('1.36.0'),
        'node_modules/@playwright/test/package.json':
          playwrightPackageJson('1.59.0'),
      });

      const results = await createNodesFunction(
        ['apps/e2e/playwright.config.js'],
        { waitForWebServer: true, targetName: 'e2e' },
        context
      );
      const { targets } = results[0][1].projects['apps/e2e'];

      expect(targets['e2e--wait-for-webserver'].options.servers).toEqual([
        { url: 'https://localhost:4200' },
      ]);
    } finally {
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      restoreEnv(savedEnv);
    }
  });

  it('skips the gate for a legacy Playwright whose probe reads an npm proxy variable from a task env file', async () => {
    // Playwright before 1.59.0 routes its probe by npm's `npm_config_*` proxy
    // variables, which a task env file can set where the gate's own env
    // never has them.
    const savedEnv = saveEnv(PROXY_ENV_NAMES);
    const originalWorkspaceRoot = workspaceRoot;
    setWorkspaceRoot(tempFs.tempDir);
    installFreshConfigEval();
    const warn = vi
      .spyOn(devkitInternal, 'emitPluginWorkerLog')
      .mockImplementation(() => {});

    try {
      await tempFs.createFiles({
        'apps/e2e/project.json': '{}',
        'apps/e2e/playwright.config.js': `module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: 'http://localhost:4200',
    reuseExistingServer: true,
  },
};`,
        'apps/e2e/tests/run-me.spec.ts': '',
        '.env.e2e': 'npm_config_http_proxy=http://proxy.example:8080\n',
        'apps/e2e/node_modules/@playwright/test/package.json':
          playwrightPackageJson('1.36.0'),
      });

      const run = async () =>
        (
          await createNodesFunction(
            ['apps/e2e/playwright.config.js'],
            { waitForWebServer: true, targetName: 'e2e' },
            context
          )
        )[0][1].projects['apps/e2e'].targets;

      expect((await run())['e2e--wait-for-webserver']).toBeUndefined();
      expect(warn).toHaveBeenCalledWith(
        'warn',
        expect.stringContaining('npm_config_http_proxy')
      );

      // Current versions ignore the variable, so it changes neither probe.
      await tempFs.createFile(
        'apps/e2e/node_modules/@playwright/test/package.json',
        playwrightPackageJson('1.59.0')
      );
      expect((await run())['e2e--wait-for-webserver'].options.servers).toEqual([
        { url: 'http://localhost:4200' },
      ]);
    } finally {
      warn.mockRestore();
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      restoreEnv(savedEnv);
    }
  });

  it('rebuilds a cached gate when the installed Playwright starts verifying the tunnelled probe', async () => {
    const savedEnv = saveEnv(['NODE_EXTRA_CA_CERTS', ...PROXY_ENV_NAMES]);
    const originalWorkspaceRoot = workspaceRoot;
    process.env.HTTPS_PROXY = 'http://proxy.example:8080';
    setWorkspaceRoot(tempFs.tempDir);
    process.env.NX_CACHE_PROJECT_GRAPH = 'true';
    installFreshConfigEval();

    try {
      // A linked install can change version without touching the lockfile,
      // which is the only install input the createNodes hash covers.
      await tempFs.createFiles({
        'apps/e2e/project.json': '{}',
        'apps/e2e/playwright.config.js': LEGACY_TLS_CONFIG,
        'apps/e2e/tests/run-me.spec.ts': '',
        '.env.e2e': 'NODE_EXTRA_CA_CERTS=./certs/ca.pem\n',
        'node_modules/@playwright/test/package.json':
          playwrightPackageJson('1.36.0'),
      });

      const run = async () =>
        (
          await createNodesFunction(
            ['apps/e2e/playwright.config.js'],
            { waitForWebServer: true, targetName: 'e2e' },
            context
          )
        )[0][1].projects['apps/e2e'].targets;

      expect((await run())['e2e--wait-for-webserver'].options.servers).toEqual([
        { url: 'https://localhost:4200' },
      ]);

      await tempFs.createFile(
        'node_modules/@playwright/test/package.json',
        playwrightPackageJson('1.59.0')
      );
      expect((await run())['e2e--wait-for-webserver']).toBeUndefined();
    } finally {
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      process.env.NX_CACHE_PROJECT_GRAPH = 'false';
      restoreEnv(savedEnv);
    }
  });

  it('skips the gate when the config itself changes how the server would be probed while loading', async () => {
    const savedEnv = saveEnv([
      'HTTP_PROXY',
      'http_proxy',
      'NO_PROXY',
      'no_proxy',
    ]);
    const originalWorkspaceRoot = workspaceRoot;
    // No task env file: the write happens while the config loads (as a
    // `dotenv.config()` call in the config would), so it reaches Playwright's
    // probe and not the gate, which never loads the config.
    process.env.HTTP_PROXY = 'http://proxy.example:8080';
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;
    setWorkspaceRoot(tempFs.tempDir);
    const warn = vi
      .spyOn(devkitInternal, 'emitPluginWorkerLog')
      .mockImplementation(() => {});

    try {
      await mockPlaywrightConfig(
        tempFs,
        `process.env.NO_PROXY = 'localhost';
module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: 'http://localhost:4200',
    reuseExistingServer: true,
  },
};`
      );
      await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        { waitForWebServer: true, targetName: 'e2e', ciTargetName: 'e2e-ci' },
        context
      );
      const { targets } = results[0][1].projects['.'];

      expect(targets['e2e--wait-for-webserver']).toBeUndefined();
      expect(targets['e2e-ci--wait-for-webserver']).toBeUndefined();
      expect(targets['e2e'].dependsOn).toContainEqual({
        projects: ['app1'],
        target: 'serve',
        waitFor: 'ready',
      });
      expect(warn).toHaveBeenCalledWith(
        'warn',
        expect.stringContaining('NO_PROXY')
      );
      // The write does not outlive the load.
      expect(process.env.NO_PROXY).toBeUndefined();
    } finally {
      warn.mockRestore();
      setWorkspaceRoot(originalWorkspaceRoot);
      restoreEnv(savedEnv);
    }
  });

  it('keeps the gate when the config only writes NODE_EXTRA_CA_CERTS, which Node read at startup', async () => {
    const savedEnv = saveEnv(['NODE_EXTRA_CA_CERTS']);
    const originalWorkspaceRoot = workspaceRoot;
    delete process.env.NODE_EXTRA_CA_CERTS;
    setWorkspaceRoot(tempFs.tempDir);

    try {
      await mockPlaywrightConfig(
        tempFs,
        `process.env.NODE_EXTRA_CA_CERTS = './certs/ca.pem';
module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: 'https://localhost:4200',
    reuseExistingServer: true,
  },
};`
      );
      await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        { waitForWebServer: true, targetName: 'e2e', ciTargetName: 'e2e-ci' },
        context
      );
      const { targets } = results[0][1].projects['.'];

      expect(targets['e2e--wait-for-webserver'].options.servers).toEqual([
        { url: 'https://localhost:4200' },
      ]);
      expect(process.env.NODE_EXTRA_CA_CERTS).toBeUndefined();
    } finally {
      setWorkspaceRoot(originalWorkspaceRoot);
      restoreEnv(savedEnv);
    }
  });

  it('compares the probe against the env of the gate target, own dotenv included', async () => {
    const savedEnv = saveEnv([
      'HTTP_PROXY',
      'http_proxy',
      'NO_PROXY',
      'no_proxy',
    ]);
    const originalWorkspaceRoot = workspaceRoot;
    process.env.HTTP_PROXY = 'http://proxy.example:8080';
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;
    setWorkspaceRoot(tempFs.tempDir);
    installFreshConfigEval();

    try {
      await mockPlaywrightConfig(
        tempFs,
        `module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: 'http://localhost:4200',
    reuseExistingServer: true,
  },
};`
      );
      // The e2e gate loads the same exclusion its task does, so it probes the
      // same way; the ci gate loads nothing, so the ci chain's probe diverges
      // and the two chains cannot share the e2e gate either.
      await tempFs.createFiles({
        'tests/run-me.spec.ts': '',
        '.env.e2e': 'NO_PROXY=localhost\n',
        '.env.e2e--wait-for-webserver': 'NO_PROXY=localhost\n',
        '.env.e2e-ci': 'NO_PROXY=localhost\n',
      });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        { waitForWebServer: true, targetName: 'e2e', ciTargetName: 'e2e-ci' },
        context
      );
      const { targets } = results[0][1].projects['.'];

      expect(targets['e2e--wait-for-webserver'].options.servers).toEqual([
        { url: 'http://localhost:4200' },
      ]);
      expect(targets['e2e-ci--wait-for-webserver']).toBeUndefined();
      expect(
        targets['e2e-ci--tests/run-me.spec.ts'].dependsOn
      ).not.toContainEqual(
        expect.objectContaining({ target: expect.stringContaining('wait-for') })
      );
    } finally {
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      restoreEnv(savedEnv);
    }
  });

  it('expands the gate env without the variables the config wrote while loading', async () => {
    const savedEnv = saveEnv([
      'HTTP_PROXY',
      'http_proxy',
      'NO_PROXY',
      'no_proxy',
      'PROXY_HOST',
    ]);
    const originalWorkspaceRoot = workspaceRoot;
    delete process.env.HTTP_PROXY;
    delete process.env.http_proxy;
    delete process.env.NO_PROXY;
    delete process.env.no_proxy;
    delete process.env.PROXY_HOST;
    setWorkspaceRoot(tempFs.tempDir);
    installFreshConfigEval();
    const warn = vi
      .spyOn(devkitInternal, 'emitPluginWorkerLog')
      .mockImplementation(() => {});

    try {
      // The gate's env file references a variable only the config sets. Left
      // in process.env after the load, it would expand at graph time to the
      // task's proxy and the gate would be inferred; the gate's own process
      // never runs the config, so it expands to nothing there.
      await mockPlaywrightConfig(
        tempFs,
        `process.env.PROXY_HOST = 'http://proxy.example:8080';
module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: 'http://localhost:4200',
    reuseExistingServer: true,
  },
};`
      );
      await tempFs.createFiles({
        'tests/run-me.spec.ts': '',
        '.env.e2e': 'HTTP_PROXY=http://proxy.example:8080\n',
        '.env.e2e--wait-for-webserver': 'HTTP_PROXY=${PROXY_HOST}\n',
      });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        { waitForWebServer: true, targetName: 'e2e', ciTargetName: 'e2e-ci' },
        context
      );
      const { targets } = results[0][1].projects['.'];

      expect(targets['e2e--wait-for-webserver']).toBeUndefined();
      expect(targets['e2e'].dependsOn).toContainEqual({
        projects: ['app1'],
        target: 'serve',
        waitFor: 'ready',
      });
      expect(targets['e2e'].dependsOn).not.toContainEqual(
        expect.objectContaining({ target: expect.stringContaining('wait-for') })
      );
      expect(warn).toHaveBeenCalledWith(
        'warn',
        expect.stringContaining('HTTP_PROXY')
      );
      expect(process.env.PROXY_HOST).toBeUndefined();
    } finally {
      warn.mockRestore();
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      restoreEnv(savedEnv);
    }
  });

  it('serializes the atomized tasks when only the CI chain adds an uncovered server', async () => {
    const originalCiExtra = process.env.CI_EXTRA;
    const originalWorkspaceRoot = workspaceRoot;
    delete process.env.CI_EXTRA;
    setWorkspaceRoot(tempFs.tempDir);
    installFreshConfigEval();

    try {
      await mockPlaywrightConfig(
        tempFs,
        `module.exports = {
  testDir: 'tests',
  webServer: [
    {
      command: 'npx nx run app1:serve',
      url: 'http://localhost:4200',
      reuseExistingServer: true,
    },
    ...(process.env.CI_EXTRA
      ? [{ command: 'node worker.js', reuseExistingServer: true }]
      : []),
  ],
};`
      );
      // Both chains resolve the same inferred server and address, so they
      // share the gate; only the CI chain sees the extra uncovered server.
      await tempFs.createFiles({
        'tests/run-me.spec.ts': '',
        '.env.e2e-ci': 'CI_EXTRA=1\n',
      });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        { waitForWebServer: true, targetName: 'e2e', ciTargetName: 'e2e-ci' },
        context
      );
      const { targets } = results[0][1].projects['.'];

      expect(targets['e2e--wait-for-webserver']).toBeDefined();
      expect(targets['e2e-ci--wait-for-webserver']).toBeUndefined();
      expect(targets['e2e'].parallelism).toBeUndefined();
      // The uncovered worker server races parallel atomized runs, so they
      // must serialize even though the gate is shared.
      expect(targets['e2e-ci--tests/run-me.spec.ts'].parallelism).toBe(false);
      expect(targets['e2e-ci--tests/run-me.spec.ts'].dependsOn).toContainEqual({
        target: 'e2e--wait-for-webserver',
      });
    } finally {
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      if (originalCiExtra === undefined) {
        delete process.env.CI_EXTRA;
      } else {
        process.env.CI_EXTRA = originalCiExtra;
      }
    }
  });

  it('clears the inherited parallelism when only the CI chain resolves serve tasks', async () => {
    const originalServeCommand = process.env.SERVE_COMMAND;
    const originalWorkspaceRoot = workspaceRoot;
    delete process.env.SERVE_COMMAND;
    setWorkspaceRoot(tempFs.tempDir);
    installFreshConfigEval();

    try {
      await mockPlaywrightConfig(
        tempFs,
        `module.exports = {
  testDir: 'tests',
  webServer: {
    command: process.env.SERVE_COMMAND || 'node server.js',
    url: 'http://localhost:4200',
    reuseExistingServer: true,
  },
};`
      );
      // Only the e2e-ci chain resolves an inferrable serve command, so the
      // atomized tasks must swap the inherited parallelism: false for the CI
      // chain's dependsOn rather than carry both.
      await tempFs.createFiles({
        'tests/run-me.spec.ts': '',
        '.env.e2e-ci': 'SERVE_COMMAND=npx nx run app1:serve\n',
      });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        {
          waitForWebServer: true,
          targetName: 'e2e',
          ciTargetName: 'e2e-ci',
          installBrowsers: false,
        },
        context
      );
      const { targets } = results[0][1].projects['.'];

      expect(targets['e2e'].parallelism).toBe(false);
      expect(targets['e2e'].dependsOn).toBeUndefined();
      expect(targets['e2e--wait-for-webserver']).toBeUndefined();

      const atomized = targets['e2e-ci--tests/run-me.spec.ts'];
      expect(atomized.dependsOn).toEqual([
        { projects: ['app1'], target: 'serve', waitFor: 'ready' },
        { target: 'e2e-ci--wait-for-webserver' },
      ]);
      expect(atomized.parallelism).toBeUndefined();
    } finally {
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      if (originalServeCommand === undefined) {
        delete process.env.SERVE_COMMAND;
      } else {
        process.env.SERVE_COMMAND = originalServeCommand;
      }
    }
  });

  it('rebuilds a cached gate when a dotenv outside the project changes', async () => {
    const originalBaseUrl = process.env.BASE_URL;
    const originalWorkspaceRoot = workspaceRoot;
    delete process.env.BASE_URL;
    setWorkspaceRoot(tempFs.tempDir);
    // The disk cache is what carries a stale gate across runs, so this test
    // needs it on, unlike the rest of the suite.
    process.env.NX_CACHE_PROJECT_GRAPH = 'true';
    let evals = 0;
    installFreshConfigEval(() => evals++);

    try {
      // A nested project whose config reads a workspace-root .env: the .env is
      // outside the project's createNodes hash, so only the dotenv fingerprint
      // in the plugin cache key can pick up a change to it.
      await tempFs.createFiles({
        'apps/e2e/project.json': '{}',
        'apps/e2e/playwright.config.js': `module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: process.env.BASE_URL || 'http://localhost:4200',
    reuseExistingServer: true,
  },
};`,
        'apps/e2e/tests/run-me.spec.ts': '',
        '.env': 'BASE_URL=http://localhost:4301\n',
      });

      const run = async () =>
        (
          await createNodesFunction(
            ['apps/e2e/playwright.config.js'],
            {
              waitForWebServer: true,
              targetName: 'e2e',
              ciTargetName: 'e2e-ci',
            },
            context
          )
        )[0][1].projects['apps/e2e'].targets;

      const first = await run();
      expect(first['e2e--wait-for-webserver'].options.servers).toEqual([
        { url: 'http://localhost:4301' },
      ]);
      const evalsAfterFirst = evals;

      const second = await run();
      expect(second['e2e--wait-for-webserver'].options.servers).toEqual([
        { url: 'http://localhost:4301' },
      ]);
      expect(evals).toBe(evalsAfterFirst);

      await tempFs.createFile('.env', 'BASE_URL=http://localhost:4302\n');
      const third = await run();
      expect(third['e2e--wait-for-webserver'].options.servers).toEqual([
        { url: 'http://localhost:4302' },
      ]);
      expect(evals).toBeGreaterThan(evalsAfterFirst);
    } finally {
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      process.env.NX_CACHE_PROJECT_GRAPH = 'false';
      if (originalBaseUrl === undefined) {
        delete process.env.BASE_URL;
      } else {
        process.env.BASE_URL = originalBaseUrl;
      }
    }
  });

  it('rebuilds a cached gate when a dotenv change round-trips through the ambient env', async () => {
    const originalBaseUrl = process.env.BASE_URL;
    const originalWorkspaceRoot = workspaceRoot;
    setWorkspaceRoot(tempFs.tempDir);
    process.env.NX_CACHE_PROJECT_GRAPH = 'true';
    installFreshConfigEval();
    // The task env matches ambient in this scenario, so no child evaluation
    // runs and the gate's address comes from the in-process config load, which
    // jest's module registry pins to its first evaluation. Observe the rebuild
    // through the test-file listing instead, which only a cache miss reaches.
    const listTestFiles = vi.spyOn(
      devkitInternal,
      'getFilesInDirectoryUsingContext'
    );

    try {
      // The daemon loads the root .env into its own env at startup, so the
      // ambient env and the file agree and the task env matches ambient. After
      // an edit plus a daemon restart they agree again on the new value: only
      // the file content in the plugin cache key can tell the two runs apart,
      // an env-delta digest sees an empty delta in both.
      process.env.BASE_URL = 'http://localhost:4301';
      await tempFs.createFiles({
        'apps/e2e/project.json': '{}',
        'apps/e2e/playwright.config.js': `module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: process.env.BASE_URL || 'http://localhost:4200',
    reuseExistingServer: true,
  },
};`,
        'apps/e2e/tests/run-me.spec.ts': '',
        '.env': 'BASE_URL=http://localhost:4301\n',
      });

      const run = async () =>
        (
          await createNodesFunction(
            ['apps/e2e/playwright.config.js'],
            {
              waitForWebServer: true,
              targetName: 'e2e',
              ciTargetName: 'e2e-ci',
            },
            context
          )
        )[0][1].projects['apps/e2e'].targets;

      const first = await run();
      expect(first['e2e--wait-for-webserver'].options.servers).toEqual([
        { url: 'http://localhost:4301' },
      ]);
      const rebuildsAfterFirst = listTestFiles.mock.calls.length;

      // A rerun with nothing changed stays cached.
      await run();
      expect(listTestFiles.mock.calls.length).toBe(rebuildsAfterFirst);

      process.env.BASE_URL = 'http://localhost:4302';
      await tempFs.createFile('.env', 'BASE_URL=http://localhost:4302\n');
      await run();
      expect(listTestFiles.mock.calls.length).toBeGreaterThan(
        rebuildsAfterFirst
      );
    } finally {
      listTestFiles.mockRestore();
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      process.env.NX_CACHE_PROJECT_GRAPH = 'false';
      if (originalBaseUrl === undefined) {
        delete process.env.BASE_URL;
      } else {
        process.env.BASE_URL = originalBaseUrl;
      }
    }
  });

  it('rebuilds cached targets when an allowed ambient env var changes', async () => {
    const originalToolHome = process.env.TOOL_HOME;
    const originalWorkspaceRoot = workspaceRoot;
    delete process.env.TOOL_HOME;
    setWorkspaceRoot(tempFs.tempDir);
    process.env.NX_CACHE_PROJECT_GRAPH = 'true';
    // The cache hit/miss is not observable through the returned targets (the
    // in-process config load is pinned to its first evaluation), so observe it
    // through the test-file listing, which only a cache miss reaches.
    const listTestFiles = vi.spyOn(
      devkitInternal,
      'getFilesInDirectoryUsingContext'
    );

    try {
      await tempFs.createFiles({
        'apps/e2e/project.json': '{}',
        'apps/e2e/playwright.config.js': 'module.exports = {}',
      });

      const run = () =>
        createNodesFunction(
          ['apps/e2e/playwright.config.js'],
          { targetName: 'e2e', ciTargetName: 'e2e-ci' },
          context
        );

      await run();
      const rebuildsAfterFirst = listTestFiles.mock.calls.length;

      // A rerun with nothing changed stays cached.
      await run();
      expect(listTestFiles.mock.calls.length).toBe(rebuildsAfterFirst);

      process.env.TOOL_HOME = '/usr/lib/tool';
      await run();
      expect(listTestFiles.mock.calls.length).toBeGreaterThan(
        rebuildsAfterFirst
      );
    } finally {
      listTestFiles.mockRestore();
      setWorkspaceRoot(originalWorkspaceRoot);
      process.env.NX_CACHE_PROJECT_GRAPH = 'false';
      if (originalToolHome === undefined) {
        delete process.env.TOOL_HOME;
      } else {
        process.env.TOOL_HOME = originalToolHome;
      }
    }
  });

  it('keeps cached targets when an excluded ambient env var changes', async () => {
    const originalItermProfile = process.env.ITERM_PROFILE;
    const originalWorkspaceRoot = workspaceRoot;
    delete process.env.ITERM_PROFILE;
    setWorkspaceRoot(tempFs.tempDir);
    process.env.NX_CACHE_PROJECT_GRAPH = 'true';
    const listTestFiles = vi.spyOn(
      devkitInternal,
      'getFilesInDirectoryUsingContext'
    );

    try {
      await tempFs.createFiles({
        'apps/e2e/project.json': '{}',
        'apps/e2e/playwright.config.js': 'module.exports = {}',
      });

      const run = () =>
        createNodesFunction(
          ['apps/e2e/playwright.config.js'],
          { targetName: 'e2e', ciTargetName: 'e2e-ci' },
          context
        );

      await run();
      const rebuildsAfterFirst = listTestFiles.mock.calls.length;

      process.env.ITERM_PROFILE = 'Default';
      await run();
      expect(listTestFiles.mock.calls.length).toBe(rebuildsAfterFirst);
    } finally {
      listTestFiles.mockRestore();
      setWorkspaceRoot(originalWorkspaceRoot);
      process.env.NX_CACHE_PROJECT_GRAPH = 'false';
      if (originalItermProfile === undefined) {
        delete process.env.ITERM_PROFILE;
      } else {
        process.env.ITERM_PROFILE = originalItermProfile;
      }
    }
  });

  it('persists a pass whose config wrote to the env while loading', async () => {
    const originalBootFlag = process.env.BOOT_FLAG;
    const originalWorkspaceRoot = workspaceRoot;
    delete process.env.BOOT_FLAG;
    setWorkspaceRoot(tempFs.tempDir);
    process.env.NX_CACHE_PROJECT_GRAPH = 'true';
    const listTestFiles = vi.spyOn(
      devkitInternal,
      'getFilesInDirectoryUsingContext'
    );

    try {
      // The write is undone once the config has loaded, so the pass ends on
      // the digest it started with and its entries are keyed correctly: the
      // next pass under the same env is a cache hit.
      await tempFs.createFiles({
        'apps/e2e/project.json': '{}',
        'apps/e2e/playwright.config.js': `process.env.BOOT_FLAG = 'set';
module.exports = {};`,
      });

      const run = () =>
        createNodesFunction(
          ['apps/e2e/playwright.config.js'],
          { targetName: 'e2e', ciTargetName: 'e2e-ci' },
          context
        );

      await run();
      expect(process.env.BOOT_FLAG).toBeUndefined();
      const rebuildsAfterFirst = listTestFiles.mock.calls.length;

      await run();
      expect(listTestFiles.mock.calls.length).toBe(rebuildsAfterFirst);
    } finally {
      listTestFiles.mockRestore();
      setWorkspaceRoot(originalWorkspaceRoot);
      process.env.NX_CACHE_PROJECT_GRAPH = 'false';
      if (originalBootFlag === undefined) {
        delete process.env.BOOT_FLAG;
      } else {
        process.env.BOOT_FLAG = originalBootFlag;
      }
    }
  });

  it('does not persist a pass during which the daemon swapped the env away and back', async () => {
    const originalWorkspaceRoot = workspaceRoot;
    setWorkspaceRoot(tempFs.tempDir);
    process.env.NX_CACHE_PROJECT_GRAPH = 'true';
    const listTestFiles = vi.spyOn(
      devkitInternal,
      'getFilesInDirectoryUsingContext'
    );
    // Another client's env landing on the worker mid-pass and being restored
    // before the pass ends reproduces the pass-start digest, so only the
    // application count can reveal that entries were built under the interim
    // env. Simulated through the count alone: it moves between the pass-start
    // read and the write-guard read.
    const envGeneration = vi.spyOn(
      devkitInternal,
      'getDaemonClientEnvGeneration'
    );
    envGeneration.mockReturnValueOnce(0);
    envGeneration.mockReturnValue(1);

    try {
      await tempFs.createFiles({
        'apps/e2e/project.json': '{}',
        'apps/e2e/playwright.config.js': 'module.exports = {}',
      });

      const run = () =>
        createNodesFunction(
          ['apps/e2e/playwright.config.js'],
          { targetName: 'e2e', ciTargetName: 'e2e-ci' },
          context
        );

      await run();
      const rebuildsAfterFirst = listTestFiles.mock.calls.length;

      // The env (and so the cache key) matches the first pass, so only the
      // skipped persist can force this re-evaluation.
      await run();
      expect(listTestFiles.mock.calls.length).toBeGreaterThan(
        rebuildsAfterFirst
      );
    } finally {
      listTestFiles.mockRestore();
      envGeneration.mockRestore();
      setWorkspaceRoot(originalWorkspaceRoot);
      process.env.NX_CACHE_PROJECT_GRAPH = 'false';
    }
  });

  it('shares one config re-evaluation when both chains load the same dotenv inputs', async () => {
    const originalBaseUrl = process.env.BASE_URL;
    const originalWorkspaceRoot = workspaceRoot;
    delete process.env.BASE_URL;
    setWorkspaceRoot(tempFs.tempDir);
    let evals = 0;
    installFreshConfigEval(() => evals++);

    try {
      await mockPlaywrightConfig(
        tempFs,
        `module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: process.env.BASE_URL || 'http://localhost:4200',
    reuseExistingServer: true,
  },
};`
      );
      await tempFs.createFiles({
        'tests/run-me.spec.ts': '',
        '.env': 'BASE_URL=http://localhost:4301\n',
      });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        { waitForWebServer: true, targetName: 'e2e', ciTargetName: 'e2e-ci' },
        context
      );
      const { targets } = results[0][1].projects['.'];

      expect(evals).toBe(1);
      expect(targets['e2e--wait-for-webserver'].options.servers).toEqual([
        { url: 'http://localhost:4301' },
      ]);
      expect(targets['e2e-ci--wait-for-webserver']).toBeUndefined();
      expect(targets['e2e-ci--tests/run-me.spec.ts'].dependsOn).toContainEqual({
        target: 'e2e--wait-for-webserver',
      });
    } finally {
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      if (originalBaseUrl === undefined) {
        delete process.env.BASE_URL;
      } else {
        process.env.BASE_URL = originalBaseUrl;
      }
    }
  });

  it('skips the task-env config re-evaluation when the config has no webServer and the install is off', async () => {
    const originalBaseUrl = process.env.BASE_URL;
    const originalWorkspaceRoot = workspaceRoot;
    delete process.env.BASE_URL;
    setWorkspaceRoot(tempFs.tempDir);
    let evals = 0;
    installFreshConfigEval(() => evals++);

    try {
      await mockPlaywrightConfig(tempFs, { testDir: 'tests' });
      // The dotenv makes the task env diverge from ambient, but with no
      // ambient webServer and the install off, no re-evaluation runs.
      await tempFs.createFiles({
        'tests/run-me.spec.ts': '',
        '.env': 'BASE_URL=http://localhost:4301\n',
      });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        {
          targetName: 'e2e',
          ciTargetName: 'e2e-ci',
          installBrowsers: false,
        },
        context
      );
      const { targets } = results[0][1].projects['.'];

      expect(evals).toBe(0);
      expect(targets['e2e--wait-for-webserver']).toBeUndefined();
      expect(targets['e2e'].parallelism).toBe(false);
    } finally {
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      if (originalBaseUrl === undefined) {
        delete process.env.BASE_URL;
      } else {
        process.env.BASE_URL = originalBaseUrl;
      }
    }
  });

  it('falls back to the ambient config and skips the gate when the config cannot be evaluated under the task env', async () => {
    const originalBaseUrl = process.env.BASE_URL;
    const originalWorkspaceRoot = workspaceRoot;
    delete process.env.BASE_URL;
    setWorkspaceRoot(tempFs.tempDir);
    // An unverified address must not become a gate the daemon then caches, but
    // graph construction must survive the failed evaluation.
    _setChildEval(async () => {
      throw new Error('boom');
    });
    // The plugin warns through emitPluginWorkerLog so the message survives the
    // daemon, where `logger.warn` routes to the daemon log file.
    const warn = vi
      .spyOn(devkitInternal, 'emitPluginWorkerLog')
      .mockImplementation(() => {});

    try {
      await mockPlaywrightConfig(
        tempFs,
        `module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: process.env.BASE_URL || 'http://localhost:4200',
    reuseExistingServer: true,
  },
};`
      );
      await tempFs.createFiles({
        'tests/run-me.spec.ts': '',
        '.env': 'BASE_URL=http://localhost:4301\n',
      });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        { targetName: 'e2e', ciTargetName: 'e2e-ci', installBrowsers: false },
        context
      );
      const { targets } = results[0][1].projects['.'];

      // The serve dependency comes from the ambient evaluation; no gate is
      // inferred for the failed chain.
      expect(targets['e2e--wait-for-webserver']).toBeUndefined();
      expect(targets['e2e-ci--wait-for-webserver']).toBeUndefined();
      expect(targets['e2e'].dependsOn).toEqual([
        { projects: ['app1'], target: 'serve', waitFor: 'ready' },
      ]);
      expect(targets['e2e-ci--tests/run-me.spec.ts'].dependsOn).toEqual([
        { projects: ['app1'], target: 'serve', waitFor: 'ready' },
      ]);
      expect(warn).toHaveBeenCalledWith(
        'warn',
        expect.stringMatching(/could not evaluate playwright\.config\.js/)
      );
      expect(warn).toHaveBeenCalledWith('warn', expect.stringMatching(/boom/));
    } finally {
      warn.mockRestore();
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      if (originalBaseUrl === undefined) {
        delete process.env.BASE_URL;
      } else {
        process.env.BASE_URL = originalBaseUrl;
      }
    }
  });

  it('retries the task-env evaluation on the next pass instead of caching the failed fallback', async () => {
    const originalBaseUrl = process.env.BASE_URL;
    const originalWorkspaceRoot = workspaceRoot;
    delete process.env.BASE_URL;
    setWorkspaceRoot(tempFs.tempDir);
    process.env.NX_CACHE_PROJECT_GRAPH = 'true';
    let failEval = true;
    let evals = 0;
    installFreshConfigEval(() => {
      evals++;
      if (failEval) {
        throw new Error('boom');
      }
    });
    const warn = vi
      .spyOn(devkitInternal, 'emitPluginWorkerLog')
      .mockImplementation(() => {});

    try {
      await mockPlaywrightConfig(
        tempFs,
        `module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: process.env.BASE_URL || 'http://localhost:4200',
    reuseExistingServer: true,
  },
};`
      );
      await tempFs.createFiles({
        'tests/run-me.spec.ts': '',
        '.env': 'BASE_URL=http://localhost:4301\n',
      });

      const run = async () =>
        (
          await createNodesFunction(
            ['playwright.config.js'],
            {
              waitForWebServer: true,
              targetName: 'e2e',
              ciTargetName: 'e2e-ci',
            },
            context
          )
        )[0][1].projects['.'].targets;

      // The failure degrades this pass to the ambient config with no gate.
      const first = await run();
      expect(first['e2e--wait-for-webserver']).toBeUndefined();
      expect(evals).toBe(1);

      // Nothing about the failed pass may be cached: a transient fault (a
      // timeout, a fork error) must not permanently disable the gate, so the
      // next pass re-attempts the evaluation and infers the gate.
      failEval = false;
      const second = await run();
      expect(evals).toBe(2);
      expect(second['e2e--wait-for-webserver'].options.servers).toEqual([
        { url: 'http://localhost:4301' },
      ]);
    } finally {
      warn.mockRestore();
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      process.env.NX_CACHE_PROJECT_GRAPH = 'false';
      if (originalBaseUrl === undefined) {
        delete process.env.BASE_URL;
      } else {
        process.env.BASE_URL = originalBaseUrl;
      }
    }
  });

  it('keeps a successful chain gated when only the other chain fails to evaluate', async () => {
    const originalBaseUrl = process.env.BASE_URL;
    const originalWorkspaceRoot = workspaceRoot;
    delete process.env.BASE_URL;
    setWorkspaceRoot(tempFs.tempDir);
    installFreshConfigEval((env) => {
      if (env.FAIL_CI === '1') {
        throw new Error('ci-chain boom');
      }
    });
    const warn = vi
      .spyOn(devkitInternal, 'emitPluginWorkerLog')
      .mockImplementation(() => {});

    try {
      await mockPlaywrightConfig(
        tempFs,
        `module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: process.env.BASE_URL || 'http://localhost:4200',
    reuseExistingServer: true,
  },
};`
      );
      // The ci-only dotenv makes the chains diverge, so each evaluates on its
      // own; the marker makes only the ci evaluation fail.
      await tempFs.createFiles({
        'tests/run-me.spec.ts': '',
        '.env': 'BASE_URL=http://localhost:4301\n',
        '.env.e2e-ci': 'FAIL_CI=1\n',
      });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        {
          waitForWebServer: true,
          targetName: 'e2e',
          ciTargetName: 'e2e-ci',
          installBrowsers: false,
        },
        context
      );
      const { targets } = results[0][1].projects['.'];

      // The e2e chain resolved under its task env and keeps its gate.
      expect(targets['e2e--wait-for-webserver'].options.servers).toEqual([
        { url: 'http://localhost:4301' },
      ]);
      expect(targets['e2e'].dependsOn).toContainEqual({
        target: 'e2e--wait-for-webserver',
      });
      // The failed ci chain degrades to the ambient serve dependency, no gate.
      expect(targets['e2e-ci--wait-for-webserver']).toBeUndefined();
      expect(targets['e2e-ci--tests/run-me.spec.ts'].dependsOn).toEqual([
        { projects: ['app1'], target: 'serve', waitFor: 'ready' },
      ]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(
        'warn',
        expect.stringMatching(/for e2e-ci\b[\s\S]*ci-chain boom/)
      );
    } finally {
      warn.mockRestore();
      _setChildEval(null);
      setWorkspaceRoot(originalWorkspaceRoot);
      if (originalBaseUrl === undefined) {
        delete process.env.BASE_URL;
      } else {
        process.env.BASE_URL = originalBaseUrl;
      }
    }
  });

  it('should not infer a wait-for-webserver task when the webServer has no port or url', async () => {
    await mockPlaywrightConfig(tempFs, {
      testDir: 'tests',
      webServer: {
        command: 'npx nx run app1:serve',
        reuseExistingServer: true,
      },
    });
    await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
        installBrowsers: false,
      },
      context
    );
    const project = results[0][1].projects['.'];
    const { targets } = project;

    expect(targets['e2e--wait-for-webserver']).toBeUndefined();
    // both tasks fall back to depending on the serve task only, as before.
    expect(targets['e2e-ci--tests/run-me.spec.ts'].dependsOn).toEqual([
      { projects: ['app1'], target: 'serve', waitFor: 'ready' },
    ]);
    expect(targets['e2e'].dependsOn).toEqual([
      { projects: ['app1'], target: 'serve', waitFor: 'ready' },
    ]);
    expect(project.metadata.targetGroups['E2E (CI)']).not.toContain(
      'e2e--wait-for-webserver'
    );
  });

  it.each([
    { port: 0 },
    { url: '' },
    // Playwright probes the url's port over TCP whenever `port` is defined,
    // which is not the check the readiness task would run.
    { port: 0, url: 'http://127.0.0.1:4200' },
    { port: null, url: 'http://127.0.0.1:4200' },
    // A `playwright.config.js` is not type-checked, so either can arrive as a
    // type Playwright coerces but the readiness task can't probe.
    { port: '4200' as unknown as number },
    { url: 4200 as unknown as string },
  ])(
    'should not infer a wait-for-webserver task when the webServer sets %p',
    async (server) => {
      await mockPlaywrightConfig(tempFs, {
        testDir: 'tests',
        webServer: {
          command: 'npx nx run app1:serve',
          reuseExistingServer: true,
          ...server,
        },
      });
      await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        {
          targetName: 'e2e',
          ciTargetName: 'e2e-ci',
          installBrowsers: false,
        },
        context
      );
      const project = results[0][1].projects['.'];
      const { targets } = project;

      expect(targets['e2e--wait-for-webserver']).toBeUndefined();
      expect(targets['e2e-ci--tests/run-me.spec.ts'].dependsOn).toEqual([
        { projects: ['app1'], target: 'serve', waitFor: 'ready' },
      ]);
      expect(targets['e2e'].dependsOn).toEqual([
        { projects: ['app1'], target: 'serve', waitFor: 'ready' },
      ]);
      expect(project.metadata.targetGroups['E2E (CI)']).not.toContain(
        'e2e--wait-for-webserver'
      );
    }
  );

  it('should default the wait-for-webserver timeout to the configured webServer.timeout', async () => {
    await mockPlaywrightConfig(tempFs, {
      testDir: 'tests',
      webServer: {
        command: 'npx nx run app1:serve',
        port: 4200,
        reuseExistingServer: true,
        timeout: 120000,
      },
    });
    await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        waitForWebServer: true,
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
      },
      context
    );
    const { targets } = results[0][1].projects['.'];

    expect(targets['e2e--wait-for-webserver'].options).toEqual({
      servers: [{ port: 4200, timeout: 120000 }],
    });
  });

  it('should keep each configured webServer.timeout on its own server', async () => {
    await mockPlaywrightConfig(tempFs, {
      testDir: 'tests',
      webServer: [
        {
          command: 'npx nx run app1:serve',
          port: 4200,
          reuseExistingServer: true,
          timeout: 30000,
        },
        {
          command: 'npx nx run api1:serve',
          port: 3333,
          reuseExistingServer: true,
          timeout: 120000,
        },
      ],
    });
    await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        waitForWebServer: true,
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
      },
      context
    );
    const { targets } = results[0][1].projects['.'];

    // a fast server must not inherit a slower server's budget.
    expect(targets['e2e--wait-for-webserver'].options).toEqual({
      servers: [
        { port: 4200, timeout: 30000 },
        { port: 3333, timeout: 120000 },
      ],
    });
  });

  it('should let the webServerTimeout plugin option override the configured webServer.timeout', async () => {
    await mockPlaywrightConfig(tempFs, {
      testDir: 'tests',
      webServer: {
        command: 'npx nx run app1:serve',
        port: 4200,
        reuseExistingServer: true,
        timeout: 120000,
      },
    });
    await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        waitForWebServer: true,
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
        webServerTimeout: 300000,
      },
      context
    );
    const { targets } = results[0][1].projects['.'];

    expect(targets['e2e--wait-for-webserver'].options).toEqual({
      servers: [{ port: 4200, timeout: 120000 }],
      timeout: 300000,
    });
  });

  it('should drop a non-number webServer.timeout an unchecked config can carry', async () => {
    // The gate task's schema rejects a string timeout at run time, so it must
    // not be baked into the target.
    await mockPlaywrightConfig(
      tempFs,
      `module.exports = {
        testDir: 'tests',
        webServer: {
          command: 'npx nx run app1:serve',
          port: 4200,
          reuseExistingServer: true,
          timeout: '120000',
        },
      };`
    );
    await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        waitForWebServer: true,
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
      },
      context
    );
    const { targets } = results[0][1].projects['.'];

    expect(targets['e2e--wait-for-webserver'].options.servers).toEqual([
      { port: 4200 },
    ]);
  });

  it('should pass ignoreHTTPSErrors through to the wait-for-webserver task when set', async () => {
    await mockPlaywrightConfig(tempFs, {
      testDir: 'tests',
      webServer: {
        command: 'npx nx run app1:serve',
        url: 'https://localhost:4200',
        ignoreHTTPSErrors: true,
        reuseExistingServer: true,
      },
    });
    await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        waitForWebServer: true,
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
      },
      context
    );
    const { targets } = results[0][1].projects['.'];

    expect(targets['e2e--wait-for-webserver'].options.servers).toEqual([
      { url: 'https://localhost:4200', ignoreHTTPSErrors: true },
    ]);
  });

  it('should keep the dependency but not gate a webServer command with a trailing configuration', async () => {
    await mockPlaywrightConfig(tempFs, {
      testDir: 'tests',
      webServer: {
        command: 'npx nx run app1:serve:production',
        port: 4200,
        reuseExistingServer: true,
      },
    });
    await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      { targetName: 'e2e', ciTargetName: 'e2e-ci', installBrowsers: false },
      context
    );
    const { targets } = results[0][1].projects['.'];

    // The dependency runs the target without the configuration, so the
    // started server may not listen at the configured address; readiness is
    // left to Playwright's own probe.
    expect(targets['e2e--wait-for-webserver']).toBeUndefined();
    expect(targets['e2e'].dependsOn).toEqual([
      { projects: ['app1'], target: 'serve', waitFor: 'ready' },
    ]);
    expect(targets['e2e-ci--tests/run-me.spec.ts'].dependsOn).toEqual([
      { projects: ['app1'], target: 'serve', waitFor: 'ready' },
    ]);
  });

  it.each([
    'bunx nx run app1:serve',
    'bunx nx serve app1',
    'bun x nx run app1:serve',
    'bun x nx serve app1',
  ])(
    'should infer the serve dependency from a bun-prefixed webServer command (%s)',
    async (command) => {
      const warn = vi
        .spyOn(devkitInternal, 'emitPluginWorkerLog')
        .mockImplementation(() => {});
      try {
        await mockPlaywrightConfig(tempFs, {
          testDir: 'tests',
          webServer: {
            command,
            reuseExistingServer: true,
          },
        });
        await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

        const results = await createNodesFunction(
          ['playwright.config.js'],
          { targetName: 'e2e', ciTargetName: 'e2e-ci', installBrowsers: false },
          context
        );
        const { targets } = results[0][1].projects['.'];

        expect(warn).not.toHaveBeenCalled();
        expect(targets['e2e'].dependsOn).toEqual([
          { projects: ['app1'], target: 'serve', waitFor: 'ready' },
        ]);
        expect(targets['e2e'].parallelism).toBeUndefined();
      } finally {
        warn.mockRestore();
      }
    }
  );

  it('warns when a reuseExistingServer webServer command cannot be inferred', async () => {
    const warn = vi
      .spyOn(devkitInternal, 'emitPluginWorkerLog')
      .mockImplementation(() => {});
    try {
      await mockPlaywrightConfig(tempFs, {
        testDir: 'tests',
        webServer: {
          command: 'npx nx run app1:serve --port=4200',
          port: 4200,
          reuseExistingServer: true,
        },
      });
      await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        { targetName: 'e2e', ciTargetName: 'e2e-ci', installBrowsers: false },
        context
      );
      const { targets } = results[0][1].projects['.'];

      // The command was meant to be reused as a task, so its silent drop would
      // read as the feature not working; the skip itself matches master.
      expect(targets['e2e--wait-for-webserver']).toBeUndefined();
      expect(targets['e2e'].dependsOn).toBeUndefined();
      expect(targets['e2e'].parallelism).toBe(false);
      expect(warn).toHaveBeenCalledWith(
        'warn',
        expect.stringContaining('npx nx run app1:serve --port=4200')
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('warns for a versioned nx invocation that cannot be inferred', async () => {
    const warn = vi
      .spyOn(devkitInternal, 'emitPluginWorkerLog')
      .mockImplementation(() => {});
    try {
      await mockPlaywrightConfig(tempFs, {
        testDir: 'tests',
        webServer: {
          // `nx@latest` is still an Nx invocation, so its skip warrants the
          // same warning as a bare `nx` one.
          command: 'npx nx@latest run app1:serve --port=4200',
          port: 4200,
          reuseExistingServer: true,
        },
      });
      await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

      await createNodesFunction(
        ['playwright.config.js'],
        { targetName: 'e2e', ciTargetName: 'e2e-ci' },
        context
      );

      expect(warn).toHaveBeenCalledWith(
        'warn',
        expect.stringContaining('npx nx@latest run app1:serve --port=4200')
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('does not warn for a webServer command that is not an Nx invocation', async () => {
    const warn = vi
      .spyOn(devkitInternal, 'emitPluginWorkerLog')
      .mockImplementation(() => {});
    try {
      await mockPlaywrightConfig(tempFs, {
        testDir: 'tests',
        webServer: {
          command: 'npm run start',
          port: 4200,
          reuseExistingServer: true,
        },
      });
      await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

      const results = await createNodesFunction(
        ['playwright.config.js'],
        { targetName: 'e2e', ciTargetName: 'e2e-ci', installBrowsers: false },
        context
      );
      const { targets } = results[0][1].projects['.'];

      // A non-Nx command was never meant to map to a task, so the skip is not
      // worth announcing; the serialization guard still applies.
      expect(warn).not.toHaveBeenCalled();
      expect(targets['e2e--wait-for-webserver']).toBeUndefined();
      expect(targets['e2e'].dependsOn).toBeUndefined();
      expect(targets['e2e'].parallelism).toBe(false);
    } finally {
      warn.mockRestore();
    }
  });

  it('should not crash on a webServer without a command', async () => {
    await mockPlaywrightConfig(tempFs, {
      testDir: 'tests',
      webServer: { port: 4200, reuseExistingServer: true } as any,
    });
    await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      { targetName: 'e2e', ciTargetName: 'e2e-ci', installBrowsers: false },
      context
    );
    const { targets } = results[0][1].projects['.'];

    expect(targets['e2e--wait-for-webserver']).toBeUndefined();
    expect(targets['e2e'].dependsOn).toBeUndefined();
    expect(targets['e2e'].parallelism).toBe(false);
  });

  it('should not gate or depend on a webServer that waits for command output', async () => {
    // Playwright treats a `wait.stdout`/`wait.stderr` server as ready when the
    // regex matches (raced against the address probe) and stores named capture
    // groups in the env, both tied to the process Playwright starts itself. A
    // task-started server would be reused without either, so the server is
    // left entirely to Playwright.
    await mockPlaywrightConfig(
      tempFs,
      `module.exports = {
        testDir: 'tests',
        webServer: [
          { command: 'npx nx run app1:serve', port: 4200, reuseExistingServer: true },
          { command: 'npx nx run worker1:serve', port: 5000, reuseExistingServer: true, wait: { stdout: /ready/ } },
        ],
      };`
    );
    await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        waitForWebServer: true,
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
      },
      context
    );
    const { targets } = results[0][1].projects['.'];

    expect(targets['e2e--wait-for-webserver'].options.servers).toEqual([
      { port: 4200 },
    ]);
    expect(targets['e2e'].dependsOn).toContainEqual({
      projects: ['app1'],
      target: 'serve',
      waitFor: 'ready',
    });
    expect(targets['e2e'].dependsOn).not.toContainEqual(
      expect.objectContaining({ projects: expect.arrayContaining(['worker1']) })
    );
    // The wait-based server gets no inferred task, so nothing in the graph
    // starts it; the consuming tasks stay serialized even though the app1
    // dependency was inferred.
    expect(targets['e2e'].parallelism).toBe(false);
    expect(targets['e2e-ci--tests/run-me.spec.ts'].parallelism).toBe(false);
    expect(targets['e2e-ci'].parallelism).toBe(false);
  });

  it('should leave a config whose only webServer waits for command output entirely to Playwright', async () => {
    await mockPlaywrightConfig(
      tempFs,
      `module.exports = {
        testDir: 'tests',
        webServer: {
          command: 'npx nx run app1:serve',
          port: 4200,
          reuseExistingServer: true,
          wait: { stdout: /ready/ },
        },
      };`
    );
    await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
        installBrowsers: false,
      },
      context
    );
    const { targets } = results[0][1].projects['.'];

    expect(targets['e2e--wait-for-webserver']).toBeUndefined();
    expect(targets['e2e'].dependsOn).toBeUndefined();
    // Serialized so parallel atomized runs cannot race to start the server.
    expect(targets['e2e'].parallelism).toBe(false);
  });

  it('should not gate or depend on a webServer that sets env, leaving its launch to Playwright', async () => {
    // Only Playwright passes `webServer.env` to the command it starts. A
    // task-started server would run without it, listening at a different
    // address (a PORT) or silently reused missing the env the tests rely on.
    await mockPlaywrightConfig(tempFs, {
      testDir: 'tests',
      webServer: [
        {
          command: 'npx nx run app1:serve',
          port: 4200,
          reuseExistingServer: true,
        },
        {
          command: 'npx nx run api1:serve',
          url: 'http://localhost:4300',
          reuseExistingServer: true,
          env: { PORT: '4300' },
        },
      ],
    });
    await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        waitForWebServer: true,
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
      },
      context
    );
    const { targets } = results[0][1].projects['.'];

    expect(targets['e2e--wait-for-webserver'].options.servers).toEqual([
      { port: 4200 },
    ]);
    expect(targets['e2e'].dependsOn).toContainEqual({
      projects: ['app1'],
      target: 'serve',
      waitFor: 'ready',
    });
    expect(targets['e2e'].dependsOn).not.toContainEqual(
      expect.objectContaining({ projects: expect.arrayContaining(['api1']) })
    );
    // Playwright starts the env-carrying server itself, so nothing in the
    // graph covers it; serialize so parallel atomized runs cannot race it.
    expect(targets['e2e'].parallelism).toBe(false);
    expect(targets['e2e-ci'].parallelism).toBe(false);
  });

  it('should still gate a webServer whose env is empty', async () => {
    await mockPlaywrightConfig(tempFs, {
      testDir: 'tests',
      webServer: {
        command: 'npx nx run app1:serve',
        port: 4200,
        reuseExistingServer: true,
        env: {},
      },
    });
    await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        waitForWebServer: true,
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
      },
      context
    );
    const { targets } = results[0][1].projects['.'];

    expect(targets['e2e--wait-for-webserver'].options.servers).toEqual([
      { port: 4200 },
    ]);
    expect(targets['e2e'].dependsOn).toContainEqual({
      projects: ['app1'],
      target: 'serve',
      waitFor: 'ready',
    });
    expect(targets['e2e'].parallelism).toBeUndefined();
  });

  it('should not set parallelism to false and should infer dependsOn using the tasks run in the different webServer.command that have reuseExistingServer set to true', async () => {
    await mockPlaywrightConfig(tempFs, {
      testDir: 'tests',
      webServer: [
        { command: 'npx nx run app1:serve', reuseExistingServer: true },
        { command: 'npx nx run api1:serve', reuseExistingServer: true },
        { command: 'npx nx run api2:dev', reuseExistingServer: true },
        { command: 'npx nx run api3:serve', reuseExistingServer: false }, // this one should not be included in dependsOn
      ],
    });
    await tempFs.createFiles({
      'tests/run-me.spec.ts': '',
      'tests/run-me-2.spec.ts': '',
    });

    const results = await createNodesFunction(
      ['playwright.config.js'],
      {
        targetName: 'e2e',
        ciTargetName: 'e2e-ci',
      },
      context
    );
    const project = results[0][1].projects['.'];
    const { targets } = project;
    expect(targets['e2e']).toMatchInlineSnapshot(`
      {
        "cache": true,
        "command": "playwright test",
        "dependsOn": [
          {
            "projects": [
              "app1",
              "api1",
            ],
            "target": "serve",
            "waitFor": "ready",
          },
          {
            "projects": [
              "api2",
            ],
            "target": "dev",
            "waitFor": "ready",
          },
          {
            "target": "playwright-install",
          },
        ],
        "inputs": [
          "default",
          "^production",
          "^{projectRoot}/tsconfig*.json",
          {
            "externalDependencies": [
              "@playwright/test",
            ],
          },
          {
            "env": "CI",
          },
        ],
        "metadata": {
          "description": "Runs Playwright Tests",
          "help": {
            "command": "npx playwright test --help",
            "example": {
              "options": {
                "workers": 1,
              },
            },
          },
          "technologies": [
            "playwright",
          ],
        },
        "options": {
          "cwd": "{projectRoot}",
        },
        "outputs": [
          "{projectRoot}/test-results",
        ],
      }
    `);
    expect(targets['e2e-ci']).toMatchInlineSnapshot(`
      {
        "cache": true,
        "dependsOn": [
          {
            "options": "forward",
            "params": "forward",
            "target": "e2e-ci--tests/run-me-2.spec.ts",
          },
          {
            "options": "forward",
            "params": "forward",
            "target": "e2e-ci--tests/run-me.spec.ts",
          },
        ],
        "executor": "nx:noop",
        "inputs": [
          "default",
          "^production",
          "^{projectRoot}/tsconfig*.json",
          {
            "externalDependencies": [
              "@playwright/test",
            ],
          },
          {
            "env": "CI",
          },
        ],
        "metadata": {
          "description": "Runs Playwright Tests in CI",
          "help": {
            "command": "npx playwright test --help",
            "example": {
              "options": {
                "workers": 1,
              },
            },
          },
          "nonAtomizedTarget": "e2e",
          "technologies": [
            "playwright",
          ],
        },
        "outputs": [
          "{projectRoot}/test-results",
        ],
      }
    `);
    expect(project.metadata.targetGroups).toMatchInlineSnapshot(`
      {
        "E2E (CI)": [
          "e2e-ci--tests/run-me-2.spec.ts",
          "e2e-ci--tests/run-me.spec.ts",
          "e2e-ci",
          "e2e-ci--merge-reports",
        ],
      }
    `);
    expect(targets['e2e-ci--tests/run-me.spec.ts']).toMatchInlineSnapshot(`
      {
        "cache": true,
        "command": "playwright test tests/run-me.spec.ts --output=test-results/tests-run-me-spec-ts",
        "dependsOn": [
          {
            "projects": [
              "app1",
              "api1",
            ],
            "target": "serve",
            "waitFor": "ready",
          },
          {
            "projects": [
              "api2",
            ],
            "target": "dev",
            "waitFor": "ready",
          },
          {
            "target": "playwright-install",
          },
        ],
        "inputs": [
          "default",
          "^production",
          "^{projectRoot}/tsconfig*.json",
          {
            "externalDependencies": [
              "@playwright/test",
            ],
          },
          {
            "env": "CI",
          },
        ],
        "metadata": {
          "description": "Runs Playwright Tests in tests/run-me.spec.ts in CI",
          "help": {
            "command": "npx playwright test --help",
            "example": {
              "options": {
                "workers": 1,
              },
            },
          },
          "technologies": [
            "playwright",
          ],
          "testFileDirectives": {
            "file": "tests/run-me.spec.ts",
            "ignore-server-inputs": true,
          },
        },
        "options": {
          "cwd": "{projectRoot}",
          "env": {},
        },
        "outputs": [
          "{projectRoot}/test-results/tests-run-me-spec-ts",
        ],
      }
    `);
    expect(targets['e2e-ci--tests/run-me-2.spec.ts']).toMatchInlineSnapshot(`
      {
        "cache": true,
        "command": "playwright test tests/run-me-2.spec.ts --output=test-results/tests-run-me-2-spec-ts",
        "dependsOn": [
          {
            "projects": [
              "app1",
              "api1",
            ],
            "target": "serve",
            "waitFor": "ready",
          },
          {
            "projects": [
              "api2",
            ],
            "target": "dev",
            "waitFor": "ready",
          },
          {
            "target": "playwright-install",
          },
        ],
        "inputs": [
          "default",
          "^production",
          "^{projectRoot}/tsconfig*.json",
          {
            "externalDependencies": [
              "@playwright/test",
            ],
          },
          {
            "env": "CI",
          },
        ],
        "metadata": {
          "description": "Runs Playwright Tests in tests/run-me-2.spec.ts in CI",
          "help": {
            "command": "npx playwright test --help",
            "example": {
              "options": {
                "workers": 1,
              },
            },
          },
          "technologies": [
            "playwright",
          ],
          "testFileDirectives": {
            "file": "tests/run-me-2.spec.ts",
            "ignore-server-inputs": true,
          },
        },
        "options": {
          "cwd": "{projectRoot}",
          "env": {},
        },
        "outputs": [
          "{projectRoot}/test-results/tests-run-me-2-spec-ts",
        ],
      }
    `);
  });

  describe('tsconfig inputs', () => {
    const tsconfigFieldsInput = {
      fields: ['compilerOptions', 'extends', 'files', 'include'],
    };

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('should add tsconfig files from the project tsconfig extends chain that live outside the project root', async () => {
      vi.spyOn(jsUtils, 'getRootTsConfigFileName').mockReturnValue(
        'tsconfig.base.json'
      );
      await tempFs.createFiles({
        'tsconfig.base.json': JSON.stringify({}),
        'tsconfig.shared.json': JSON.stringify({
          extends: './tsconfig.base.json',
        }),
        'apps/my-app/package.json': '{}',
        'apps/my-app/tsconfig.json': JSON.stringify({
          extends: '../../tsconfig.shared.json',
        }),
        'apps/my-app/playwright.config.js': 'module.exports = {}',
      });

      const results = await createNodesFunction(
        ['apps/my-app/playwright.config.js'],
        { targetName: 'e2e' },
        context
      );

      const inputs = results[0][1].projects['apps/my-app'].targets.e2e.inputs;
      expect(inputs).toContainEqual({
        ...tsconfigFieldsInput,
        json: '{workspaceRoot}/tsconfig.shared.json',
      });
      // tsconfig.base.json is the root tsconfig (handled by native hasher)
      expect(inputs).not.toContainEqual(
        expect.objectContaining({
          json: '{workspaceRoot}/tsconfig.base.json',
        })
      );
    });

    it('should escape glob characters in tsconfig file inputs', async () => {
      vi.spyOn(jsUtils, 'getRootTsConfigFileName').mockReturnValue(
        'tsconfig.base.json'
      );
      await tempFs.createFiles({
        'tsconfig.base.json': JSON.stringify({}),
        'configs/(shared)/[ts]/tsconfig.json': JSON.stringify({
          extends: '../../../tsconfig.base.json',
        }),
        'apps/my-app/package.json': '{}',
        'apps/my-app/tsconfig.json': JSON.stringify({
          extends: '../../configs/(shared)/[ts]/tsconfig.json',
        }),
        'apps/my-app/playwright.config.js': 'module.exports = {}',
      });

      const results = await createNodesFunction(
        ['apps/my-app/playwright.config.js'],
        { targetName: 'e2e' },
        context
      );

      const inputs = results[0][1].projects['apps/my-app'].targets.e2e.inputs;
      expect(inputs).toContainEqual({
        ...tsconfigFieldsInput,
        json: '{workspaceRoot}/configs/\\(shared\\)/\\[ts\\]/tsconfig.json',
      });
    });

    it('should add the workspace root tsconfig.json when tsconfig.base.json exists (handled by nxE2EPreset at runtime)', async () => {
      vi.spyOn(jsUtils, 'getRootTsConfigFileName').mockReturnValue(
        'tsconfig.base.json'
      );
      await tempFs.createFiles({
        'tsconfig.base.json': JSON.stringify({}),
        'tsconfig.json': JSON.stringify({
          extends: './tsconfig.base.json',
          files: [],
          include: [],
        }),
        'apps/my-app/package.json': '{}',
        'apps/my-app/tsconfig.json': JSON.stringify({
          extends: '../../tsconfig.base.json',
        }),
        'apps/my-app/playwright.config.js': 'module.exports = {}',
      });

      const results = await createNodesFunction(
        ['apps/my-app/playwright.config.js'],
        { targetName: 'e2e' },
        context
      );

      const inputs = results[0][1].projects['apps/my-app'].targets.e2e.inputs;
      expect(inputs).toContainEqual({
        ...tsconfigFieldsInput,
        json: '{workspaceRoot}/tsconfig.json',
      });
      expect(inputs).not.toContainEqual(
        expect.objectContaining({
          json: '{workspaceRoot}/tsconfig.base.json',
        })
      );
    });

    it('should not add the workspace root tsconfig.json when it is the native hasher file (no tsconfig.base.json)', async () => {
      vi.spyOn(jsUtils, 'getRootTsConfigFileName').mockReturnValue(
        'tsconfig.json'
      );
      await tempFs.createFiles({
        'tsconfig.json': JSON.stringify({}),
        'apps/my-app/package.json': '{}',
        'apps/my-app/tsconfig.json': JSON.stringify({
          extends: '../../tsconfig.json',
        }),
        'apps/my-app/playwright.config.js': 'module.exports = {}',
      });

      const results = await createNodesFunction(
        ['apps/my-app/playwright.config.js'],
        { targetName: 'e2e' },
        context
      );

      const inputs = results[0][1].projects['apps/my-app'].targets.e2e.inputs;
      expect(inputs).not.toContainEqual(
        expect.objectContaining({
          json: '{workspaceRoot}/tsconfig.json',
        })
      );
    });

    it('should not add tsconfig files inside the project root', async () => {
      vi.spyOn(jsUtils, 'getRootTsConfigFileName').mockReturnValue(
        'tsconfig.base.json'
      );
      await tempFs.createFiles({
        'tsconfig.base.json': JSON.stringify({}),
        'apps/my-app/package.json': '{}',
        'apps/my-app/tsconfig.e2e.json': JSON.stringify({
          extends: './tsconfig.json',
        }),
        'apps/my-app/tsconfig.json': JSON.stringify({
          extends: '../../tsconfig.base.json',
        }),
        'apps/my-app/playwright.config.js': 'module.exports = {}',
      });

      const results = await createNodesFunction(
        ['apps/my-app/playwright.config.js'],
        { targetName: 'e2e' },
        context
      );

      const inputs = results[0][1].projects['apps/my-app'].targets.e2e.inputs;
      expect(inputs).not.toContainEqual(
        expect.objectContaining({
          json: expect.stringMatching(/apps\/my-app\//),
        })
      );
    });

    it('should add the same tsconfig inputs to the ciTargetName target', async () => {
      vi.spyOn(jsUtils, 'getRootTsConfigFileName').mockReturnValue(
        'tsconfig.base.json'
      );
      await tempFs.createFiles({
        'tsconfig.base.json': JSON.stringify({}),
        'tsconfig.json': JSON.stringify({
          extends: './tsconfig.base.json',
          files: [],
          include: [],
        }),
        'apps/my-app/package.json': '{}',
        'apps/my-app/tsconfig.json': JSON.stringify({
          extends: '../../tsconfig.base.json',
        }),
        'apps/my-app/playwright.config.js': `module.exports = { testDir: 'e2e' }`,
        'apps/my-app/e2e/a.spec.ts': '',
      });

      const results = await createNodesFunction(
        ['apps/my-app/playwright.config.js'],
        { targetName: 'e2e', ciTargetName: 'e2e-ci' },
        context
      );

      const targets = results[0][1].projects['apps/my-app'].targets;
      const rootTsconfigInput = {
        ...tsconfigFieldsInput,
        json: '{workspaceRoot}/tsconfig.json',
      };
      expect(targets['e2e'].inputs).toContainEqual(rootTsconfigInput);
      expect(targets['e2e-ci'].inputs).toContainEqual(rootTsconfigInput);
    });
  });

  describe('browser install target', () => {
    const atomizedTargetName = 'e2e-ci--tests/run-me.spec.ts';

    async function inferTargets(
      config: PlaywrightTestConfig | string,
      options: Partial<PlaywrightPluginOptions> = {}
    ) {
      await mockPlaywrightConfig(
        tempFs,
        typeof config === 'string' ? config : { testDir: 'tests', ...config }
      );
      await tempFs.createFiles({ 'tests/run-me.spec.ts': '' });
      const results = await createNodesFunction(
        ['playwright.config.js'],
        { targetName: 'e2e', ciTargetName: 'e2e-ci', ...options },
        context
      );
      return results[0][1].projects['.'].targets;
    }

    it.each<[string, PlaywrightTestConfig | string, string[]]>([
      [
        'sorted and deduped across projects',
        {
          projects: [
            { use: { browserName: 'webkit' } },
            { use: { browserName: 'firefox' } },
            { use: { browserName: 'webkit' } },
          ],
        },
        ['firefox', 'webkit'],
      ],
      [
        "merged with the config's use",
        {
          use: { browserName: 'firefox' },
          projects: [{ use: {} }, { use: { browserName: 'webkit' } }],
        },
        ['firefox', 'webkit'],
      ],
      [
        "keeping the config's value over an undefined one",
        `module.exports = { testDir: 'tests', use: { browserName: 'firefox' }, projects: [{ use: { browserName: undefined } }] }`,
        ['firefox'],
      ],
      [
        'from a device descriptor',
        { projects: [{ use: { defaultBrowserType: 'webkit' } }] },
        ['webkit'],
      ],
      [
        'with a Chromium channel',
        {
          projects: [
            { use: { channel: 'chromium' } },
            { use: { launchOptions: { channel: 'chromium-headless-shell' } } },
          ],
        },
        ['chromium'],
      ],
      [
        "with Playwright's chrome-for-testing alias for Chromium",
        { use: { channel: 'chrome-for-testing' } },
        ['chromium'],
      ],
      [
        'leaving out projects that need no download',
        {
          projects: [
            { use: { channel: 'chrome' } },
            { use: { browserName: 'webkit' } },
          ],
        },
        ['webkit'],
      ],
    ])(
      "installs the browsers the config's projects launch: %s",
      async (_, config, browsers) => {
        const targets = await inferTargets(config);

        expect(targets['playwright-install'].options).toEqual({ browsers });
      }
    );

    it.each<[string, PlaywrightTestConfig]>([
      ['a branded channel', { use: { channel: 'chrome' } }],
      [
        'a branded launch channel',
        { use: { launchOptions: { channel: 'msedge' } } },
      ],
      [
        'a remote browser',
        { use: { connectOptions: { wsEndpoint: 'ws://localhost:3000' } } },
      ],
      [
        'a custom executable',
        { use: { launchOptions: { executablePath: '/usr/bin/chromium' } } },
      ],
      ['no projects', { projects: [] }],
      // Playwright rejects it, so it only reaches the plugin from an env the
      // tests don't run under.
      [
        'a non-array projects value',
        { projects: {} as PlaywrightTestConfig['projects'] },
      ],
    ])('infers no install target for a config with %s', async (_, config) => {
      const targets = await inferTargets(config);

      expect(targets['playwright-install']).toBeUndefined();
      expect(targets['e2e'].dependsOn).toBeUndefined();
      expect(targets[atomizedTargetName].dependsOn).toBeUndefined();
    });

    it('infers no install target when installBrowsers is false', async () => {
      const targets = await inferTargets({}, { installBrowsers: false });

      expect(targets['playwright-install']).toBeUndefined();
      expect(targets['e2e'].dependsOn).toBeUndefined();
      expect(targets[atomizedTargetName].dependsOn).toBeUndefined();
    });

    it('uses the configured target name, browsers and withDeps', async () => {
      const targets = await inferTargets(
        {},
        {
          installBrowsers: {
            targetName: 'install-browsers',
            browsers: ['chromium', 'msedge'],
            withDeps: false,
          },
        }
      );

      expect(targets['playwright-install']).toBeUndefined();
      expect(targets['install-browsers'].options).toEqual({
        browsers: ['chromium', 'msedge'],
        withDeps: false,
      });
      expect(targets['e2e'].dependsOn).toEqual([
        { target: 'install-browsers' },
      ]);
      expect(targets[atomizedTargetName].dependsOn).toEqual([
        { target: 'install-browsers' },
      ]);
    });

    it("installs Playwright's default browsers with browsers set to 'all'", async () => {
      const targets = await inferTargets(
        { use: { channel: 'chrome' } },
        { installBrowsers: { browsers: 'all' } }
      );

      expect(targets['playwright-install'].options).toEqual({});
      expect(targets['e2e'].dependsOn).toEqual([
        { target: 'playwright-install' },
      ]);
    });

    describe("under the test chains' dotenv files", () => {
      let originalWorkspaceRoot: string;

      beforeEach(() => {
        originalWorkspaceRoot = workspaceRoot;
        setWorkspaceRoot(tempFs.tempDir);
        installFreshConfigEval();
      });

      afterEach(() => {
        _setChildEval(null);
        setWorkspaceRoot(originalWorkspaceRoot);
      });

      it('installs the browser a dotenv file selects', async () => {
        await tempFs.createFiles({
          '.env.e2e': 'NX_PW_TEST_BROWSER=webkit\n',
        });

        const targets = await inferTargets(
          `module.exports = { testDir: 'tests', use: { browserName: process.env.NX_PW_TEST_BROWSER || 'chromium' } }`
        );

        expect(targets['playwright-install'].options).toEqual({
          browsers: ['webkit'],
        });
        expect(targets['e2e'].dependsOn).toEqual([
          { target: 'playwright-install' },
        ]);
        expect(targets[atomizedTargetName].dependsOn).toEqual([
          { target: 'playwright-install' },
        ]);
      });

      it('installs the browser of a project only a dotenv file defines', async () => {
        await tempFs.createFiles({
          '.env.e2e': 'NX_PW_TEST_PROJECT=1\n',
        });

        const targets = await inferTargets(
          `module.exports = { testDir: 'tests', projects: [process.env.NX_PW_TEST_PROJECT && { use: { browserName: 'webkit' } }] }`
        );

        expect(targets['playwright-install'].options).toEqual({
          browsers: ['webkit'],
        });
        expect(targets['e2e'].dependsOn).toEqual([
          { target: 'playwright-install' },
        ]);
      });

      it('leaves the install out of a chain whose dotenv connects to a remote browser', async () => {
        await tempFs.createFiles({
          '.env.e2e-ci': 'PW_TEST_CONNECT_WS_ENDPOINT=ws://localhost:3000\n',
        });

        const targets = await inferTargets({});

        expect(targets['playwright-install'].options).toEqual({
          browsers: ['chromium'],
        });
        expect(targets['e2e'].dependsOn).toEqual([
          { target: 'playwright-install' },
        ]);
        expect(targets[atomizedTargetName].dependsOn).toBeUndefined();
      });

      it('infers no install target when every chain connects to a remote browser', async () => {
        await tempFs.createFiles({
          '.env.e2e': 'PW_TEST_CONNECT_WS_ENDPOINT=ws://localhost:3000\n',
        });

        const targets = await inferTargets({});

        expect(targets['playwright-install']).toBeUndefined();
        expect(targets['e2e'].dependsOn).toBeUndefined();
        expect(targets[atomizedTargetName].dependsOn).toBeUndefined();
      });

      it('infers no install target when the config connects to a remote browser', async () => {
        const targets = await inferTargets(
          `process.env.PW_TEST_CONNECT_WS_ENDPOINT = 'ws://localhost:3000';
module.exports = { testDir: 'tests' };`
        );

        expect(targets['playwright-install']).toBeUndefined();
        expect(targets['e2e'].dependsOn).toBeUndefined();
        expect(targets[atomizedTargetName].dependsOn).toBeUndefined();
      });

      it('installs for a chain whose config clears the remote endpoint its dotenv sets', async () => {
        await tempFs.createFiles({
          '.env.e2e-ci': 'PW_TEST_CONNECT_WS_ENDPOINT=ws://localhost:3000\n',
        });

        const targets = await inferTargets(
          `delete process.env.PW_TEST_CONNECT_WS_ENDPOINT;
module.exports = { testDir: 'tests' };`
        );

        expect(targets['playwright-install'].options).toEqual({
          browsers: ['chromium'],
        });
        expect(targets[atomizedTargetName].dependsOn).toEqual([
          { target: 'playwright-install' },
        ]);
      });

      it.each<[string[] | 'all', Record<string, unknown>]>([
        [['firefox'], { browsers: ['firefox'] }],
        ['all', {}],
      ])(
        "makes every test target depend on the install with browsers %j, without evaluating the config under the chains' dotenv files",
        async (browsers, installOptions) => {
          let evaluations = 0;
          installFreshConfigEval(() => evaluations++);
          // Both chains would connect to a remote browser: one through the
          // config, one through its dotenv file.
          await tempFs.createFiles({
            '.env.e2e': 'USE_REMOTE_BROWSER=1\n',
            '.env.e2e-ci': 'PW_TEST_CONNECT_WS_ENDPOINT=ws://localhost:3000\n',
          });

          const targets = await inferTargets(
            `if (process.env.USE_REMOTE_BROWSER) {
  process.env.PW_TEST_CONNECT_WS_ENDPOINT = 'ws://localhost:3000';
}
module.exports = { testDir: 'tests' };`,
            { installBrowsers: { browsers } }
          );

          expect(evaluations).toBe(0);
          expect(targets['playwright-install'].options).toEqual(installOptions);
          expect(targets['e2e'].dependsOn).toEqual([
            { target: 'playwright-install' },
          ]);
          expect(targets[atomizedTargetName].dependsOn).toEqual([
            { target: 'playwright-install' },
          ]);
        }
      );

      it("evaluates the config under the chains' dotenv files for the web server readiness with a configured browser list", async () => {
        await tempFs.createFiles({
          '.env': 'NX_PW_TEST_BASE_URL=http://localhost:4301\n',
        });

        const targets = await inferTargets(
          `module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: process.env.NX_PW_TEST_BASE_URL || 'http://localhost:4200',
    reuseExistingServer: true,
  },
};`,
          {
            waitForWebServer: true,
            installBrowsers: { browsers: ['firefox'] },
          }
        );

        expect(targets['e2e--wait-for-webserver'].options).toEqual({
          servers: [{ url: 'http://localhost:4301' }],
        });
      });
    });

    it('keeps the install dependency next to the web server chain and test file directives', async () => {
      await tempFs.createFiles({
        'tests/run-me.spec.ts':
          '// @nx-depends-on: feature\nimport { test } from "@playwright/test";\n',
      });
      await mockPlaywrightConfig(tempFs, {
        testDir: 'tests',
        webServer: {
          command: 'npx nx run app1:serve',
          port: 4200,
          reuseExistingServer: true,
        },
      });
      const results = await createNodesFunction(
        ['playwright.config.js'],
        { targetName: 'e2e', ciTargetName: 'e2e-ci', waitForWebServer: true },
        context
      );
      const { targets } = results[0][1].projects['.'];

      expect(targets['e2e'].dependsOn).toEqual([
        { projects: ['app1'], target: 'serve', waitFor: 'ready' },
        { target: 'e2e--wait-for-webserver' },
        { target: 'playwright-install' },
      ]);
      expect(targets[atomizedTargetName].dependsOn).toEqual([
        {
          projects: ['app1'],
          target: 'serve',
          waitFor: 'ready',
          inputs: false,
        },
        { target: 'e2e--wait-for-webserver' },
        { target: 'playwright-install' },
      ]);
    });
  });
});

async function mockPlaywrightConfig(
  tempFs: TempFs,
  config: PlaywrightTestConfig | string
) {
  await tempFs.writeFile(
    'playwright.config.js',
    typeof config === 'string'
      ? config
      : `module.exports = ${JSON.stringify(config)}`
  );
}

const PROXY_ENV_NAMES = [
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'npm_config_http_proxy',
  'npm_config_https_proxy',
  'npm_config_proxy',
  'npm_config_no_proxy',
].flatMap((name) => [name, name.toUpperCase()]);

// An https server behind the http proxy the legacy TLS tests route through.
const LEGACY_TLS_CONFIG = `module.exports = {
  testDir: 'tests',
  webServer: {
    command: 'npx nx run app1:serve',
    url: 'https://localhost:4200',
    reuseExistingServer: true,
  },
};`;

function playwrightPackageJson(version: string): string {
  return JSON.stringify({ name: '@playwright/test', version });
}

// Clears the named variables so a developer's ambient proxy or TLS env cannot
// leak into the probe-divergence assertions.
function saveEnv(names: string[]): Record<string, string | undefined> {
  const saved: Record<string, string | undefined> = {};
  for (const name of names) {
    saved[name] = process.env[name];
    delete process.env[name];
  }
  return saved;
}

function restoreEnv(saved: Record<string, string | undefined>): void {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
}
