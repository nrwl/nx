// Needed so the current environment is not used
vi.mock('@nx/devkit/package-manager', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/package-manager')),
  getPackageManagerCommand: vi.fn(() => ({
    exec: 'npx',
  })),
}));

// Needed so the current environment is not used
vi.mock('@nx/js/internals/ts-solution', async () => ({
  ...(await vi.importActual<any>('@nx/js/internals/ts-solution')),
  isUsingTsSolutionSetup: vi.fn(() => false),
}));

import type { CreateNodesContext } from '@nx/devkit/create-nodes';
import { hashObject } from '@nx/devkit/internals/hash';
import { workspaceDataDirectory } from '@nx/devkit/internals/plugin-cache';
import {
  BUN_INSTALL_SETTINGS_INPUTS,
  PNPM_INSTALL_SETTINGS_INPUTS,
  PNPM_MAJOR_RUNTIME_INPUT,
} from '@nx/js/internals/install-settings';
import { rmSync } from 'fs';
import { createNodesV2 } from './plugin';
import { join } from 'path';
import {
  mockCjsModule,
  resetCjsMocks,
  TempFs,
} from '@nx/devkit/internal-testing-utils';

describe('@nx/webpack/plugin', () => {
  let createNodesFunction = createNodesV2[1];
  let context: CreateNodesContext;
  let tempFs: TempFs;
  let originalCacheProjectGraph = process.env.NX_CACHE_PROJECT_GRAPH;

  beforeEach(() => {
    process.env.NX_CACHE_PROJECT_GRAPH = 'false';
    tempFs = new TempFs('webpack-plugin');

    context = {
      nxJsonConfiguration: {
        namedInputs: {
          default: ['{projectRoot}/**/*'],
          production: ['!{projectRoot}/**/*.spec.ts'],
        },
      },
      workspaceRoot: tempFs.tempDir,
    };

    tempFs.createFileSync(
      'my-app/project.json',
      JSON.stringify({ name: 'my-app' })
    );
    tempFs.createFileSync('my-app/webpack.config.js', '');
    tempFs.createFileSync('package-lock.json', '{}');
  });

  afterEach(() => {
    resetCjsMocks();
    vi.resetModules();
    tempFs.cleanup();
    if (originalCacheProjectGraph !== undefined) {
      process.env.NX_CACHE_PROJECT_GRAPH = originalCacheProjectGraph;
    } else {
      delete process.env.NX_CACHE_PROJECT_GRAPH;
    }
  });

  it('should create nodes', async () => {
    mockWebpackConfig({
      output: {
        path: 'dist/foo',
      },
      devServer: {
        port: 9000,
      },
    });
    const nodes = await createNodesFunction(
      ['my-app/webpack.config.js'],
      {
        buildTargetName: 'build-something',
        serveTargetName: 'my-serve',
        previewTargetName: 'preview-site',
        serveStaticTargetName: 'serve-static',
      },
      context
    );

    expect(nodes).toMatchInlineSnapshot(`
      [
        [
          "my-app/webpack.config.js",
          {
            "projects": {
              "my-app": {
                "metadata": {},
                "projectType": "application",
                "targets": {
                  "build-deps": {
                    "dependsOn": [
                      "^build",
                    ],
                  },
                  "build-something": {
                    "cache": true,
                    "command": "webpack-cli build",
                    "configurations": {
                      "development": {
                        "env": {
                          "NODE_ENV": "development",
                        },
                      },
                    },
                    "dependsOn": [
                      "^build-something",
                    ],
                    "inputs": [
                      "production",
                      "^production",
                      {
                        "externalDependencies": [
                          "webpack-cli",
                        ],
                      },
                      {
                        "fields": [
                          "extends",
                          "files",
                          "include",
                        ],
                        "json": "{workspaceRoot}/tsconfig.json",
                      },
                      {
                        "dependentTasksOutputFiles": "**/*",
                        "transitive": true,
                      },
                    ],
                    "metadata": {
                      "description": "Runs Webpack build",
                      "help": {
                        "command": "npx webpack-cli build --help",
                        "example": {
                          "args": [
                            "--profile",
                          ],
                          "options": {
                            "json": "stats.json",
                          },
                        },
                      },
                      "technologies": [
                        "webpack",
                      ],
                    },
                    "options": {
                      "cwd": "my-app",
                      "env": {
                        "NODE_ENV": "production",
                      },
                    },
                    "outputs": [
                      "{projectRoot}/dist/foo",
                    ],
                  },
                  "my-serve": {
                    "command": "webpack-cli serve",
                    "continuous": true,
                    "inputs": [
                      "production",
                      "^production",
                      {
                        "externalDependencies": [
                          "webpack-cli",
                        ],
                      },
                      {
                        "fields": [
                          "extends",
                          "files",
                          "include",
                        ],
                        "json": "{workspaceRoot}/tsconfig.json",
                      },
                    ],
                    "metadata": {
                      "description": "Starts Webpack dev server",
                      "help": {
                        "command": "npx webpack-cli serve --help",
                        "example": {
                          "options": {
                            "args": [
                              "--client-progress",
                              "--history-api-fallback ",
                            ],
                          },
                        },
                      },
                      "technologies": [
                        "webpack",
                      ],
                    },
                    "options": {
                      "cwd": "my-app",
                      "env": {
                        "NODE_ENV": "development",
                      },
                    },
                    "readyWhen": {
                      "command": "node -e "require('@nx/webpack/ready-check').waitForDevServer(process.argv[1])" webpack.config.js",
                      "interval": 1000,
                    },
                  },
                  "preview-site": {
                    "command": "webpack-cli serve",
                    "continuous": true,
                    "inputs": [
                      "production",
                      "^production",
                      {
                        "externalDependencies": [
                          "webpack-cli",
                        ],
                      },
                      {
                        "fields": [
                          "extends",
                          "files",
                          "include",
                        ],
                        "json": "{workspaceRoot}/tsconfig.json",
                      },
                    ],
                    "metadata": {
                      "description": "Starts Webpack dev server in production mode",
                      "help": {
                        "command": "npx webpack-cli serve --help",
                        "example": {
                          "options": {
                            "args": [
                              "--client-progress",
                              "--history-api-fallback ",
                            ],
                          },
                        },
                      },
                      "technologies": [
                        "webpack",
                      ],
                    },
                    "options": {
                      "cwd": "my-app",
                      "env": {
                        "NODE_ENV": "production",
                      },
                    },
                    "readyWhen": {
                      "command": "node -e "require('@nx/webpack/ready-check').waitForDevServer(process.argv[1])" webpack.config.js",
                      "interval": 1000,
                    },
                  },
                  "serve-static": {
                    "continuous": true,
                    "dependsOn": [
                      "build-something",
                    ],
                    "executor": "@nx/web:file-server",
                    "inputs": [
                      "production",
                      "^production",
                      {
                        "externalDependencies": [
                          "webpack-cli",
                        ],
                      },
                      {
                        "fields": [
                          "extends",
                          "files",
                          "include",
                        ],
                        "json": "{workspaceRoot}/tsconfig.json",
                      },
                    ],
                    "options": {
                      "buildTarget": "build-something",
                      "port": 9000,
                      "spa": true,
                    },
                    "readyWhen": {
                      "signal": true,
                    },
                  },
                  "watch-deps": {
                    "command": "npx nx watch --projects my-app --includeDependencies -- npx nx build-deps my-app",
                    "continuous": true,
                    "dependsOn": [
                      "build-deps",
                    ],
                  },
                },
              },
            },
          },
        ],
      ]
    `);
  });

  describe('readyWhen', () => {
    // NxAppWebpackPlugin and NxReadySignalPlugin carry this marker
    const signallingPlugin = {
      [Symbol.for('@nx/ready-signal-plugin')]: true,
      apply() {},
    };
    const readyWhen = async () => {
      const [[, { projects }]] = await createNodesFunction(
        ['my-app/webpack.config.js'],
        {},
        context
      );
      const { targets } = projects['my-app'];
      return [targets.serve.readyWhen, targets.preview.readyWhen];
    };

    it('waits for the signal when the config loads a plugin that sends it', async () => {
      mockWebpackConfig({
        devServer: { port: 9000 },
        plugins: [signallingPlugin],
      });

      expect(await readyWhen()).toEqual([{ signal: true }, { signal: true }]);
    });

    it('checks the port at task time when nothing in the config signals', async () => {
      mockWebpackConfig({ devServer: { port: 9000 }, plugins: [{}] });
      const check = {
        command: `node -e "require('@nx/webpack/ready-check').waitForDevServer(process.argv[1])" webpack.config.js`,
        interval: 1000,
      };

      expect(await readyWhen()).toEqual([check, check]);
    });

    it('checks every port when several configs start a dev server', async () => {
      // Only the first dev server to listen would signal
      mockWebpackConfig([
        { devServer: { port: 9000 }, plugins: [signallingPlugin] },
        { devServer: { port: 9001 }, plugins: [signallingPlugin] },
      ]);

      expect((await readyWhen())[0]).toHaveProperty('command');
    });

    it.each([
      ['5.2.1', '7.3.1', { signal: true }],
      ['6.1.0', '7.2.0', { signal: true }],
      ['6.1.0', null, { signal: true }],
      [
        '6.1.0',
        '7.3.1',
        expect.objectContaining({ command: expect.any(String) }),
      ],
    ])(
      'signals for one dev server among several configs unless webpack-cli runs webpack-dev-server as a plugin (%s, %s)',
      async (serverVersion, cliVersion, expected) => {
        // webpack-cli 7.3+ applies webpack-dev-server 6 to the combined compiler
        tempFs.createFileSync(
          'node_modules/webpack-dev-server/package.json',
          JSON.stringify({ name: 'webpack-dev-server', version: serverVersion })
        );
        if (cliVersion) {
          tempFs.createFileSync(
            'node_modules/webpack-cli/package.json',
            JSON.stringify({ name: 'webpack-cli', version: cliVersion })
          );
        }
        mockWebpackConfig([
          { devServer: { port: 9000 }, plugins: [signallingPlugin] },
          { output: { path: 'dist/server' } },
        ]);

        expect((await readyWhen())[0]).toEqual(expected);
      }
    );

    it('checks the port when a dev server config lacks the plugin', async () => {
      // The plugin only wraps an existing devServer object
      mockWebpackConfig([
        { plugins: [signallingPlugin] },
        { devServer: { port: 9000 } },
      ]);

      expect((await readyWhen())[0]).toHaveProperty('command');
    });
  });

  it('adds the pnpm install settings inputs in a pnpm workspace', async () => {
    tempFs.removeFileSync('package-lock.json');
    tempFs.createFileSync('pnpm-lock.yaml', 'lockfileVersion: 9.0');
    mockWebpackConfig({
      output: {
        path: 'dist/foo',
      },
    });

    const nodes = await createNodesFunction(
      ['my-app/webpack.config.js'],
      {
        buildTargetName: 'build',
        serveTargetName: 'serve',
        previewTargetName: 'preview',
        serveStaticTargetName: 'serve-static',
      },
      context
    );

    expect(nodes[0][1].projects['my-app'].targets.build.inputs).toEqual(
      expect.arrayContaining(PNPM_INSTALL_SETTINGS_INPUTS)
    );
  });

  it.each([
    ['bun.lock', true],
    ['bun.lockb', false],
  ])(
    'adds the Bun install settings inputs only on the text lockfile (%s)',
    async (lockFile, included) => {
      tempFs.removeFileSync('package-lock.json');
      tempFs.createFileSync(lockFile, '');
      mockWebpackConfig({ output: { path: 'dist/foo' } });

      const nodes = await createNodesFunction(
        ['my-app/webpack.config.js'],
        { buildTargetName: 'build' },
        context
      );

      expect(nodes[0][1].projects['my-app'].targets.build.inputs).toEqual(
        included
          ? expect.arrayContaining(BUN_INSTALL_SETTINGS_INPUTS)
          : expect.not.arrayContaining(BUN_INSTALL_SETTINGS_INPUTS)
      );
    }
  );

  it('omits the pnpm major runtime probe when the root package.json pins a pnpm version', async () => {
    tempFs.removeFileSync('package-lock.json');
    tempFs.createFileSync('pnpm-lock.yaml', 'lockfileVersion: 9.0');
    tempFs.createFileSync(
      'package.json',
      JSON.stringify({ packageManager: 'pnpm@10.12.1' })
    );
    mockWebpackConfig({ output: { path: 'dist/foo' } });

    const nodes = await createNodesFunction(
      ['my-app/webpack.config.js'],
      { buildTargetName: 'build' },
      context
    );

    const inputs = nodes[0][1].projects['my-app'].targets.build.inputs;
    expect(inputs).toEqual(
      expect.arrayContaining(
        PNPM_INSTALL_SETTINGS_INPUTS.filter(
          (input) => input !== PNPM_MAJOR_RUNTIME_INPUT
        )
      )
    );
    expect(inputs).not.toContainEqual(PNPM_MAJOR_RUNTIME_INPUT);
  });

  it.each([
    ['another package manager', 'yarn@4.9.1'],
    ['a URL', 'pnpm@https://example.com/pnpm.tgz'],
    ['an unparseable version', 'pnpm@latest'],
  ])(
    'keeps the pnpm major runtime probe when the root packageManager field names %s',
    async (_, packageManager) => {
      tempFs.removeFileSync('package-lock.json');
      tempFs.createFileSync('pnpm-lock.yaml', 'lockfileVersion: 9.0');
      tempFs.createFileSync('package.json', JSON.stringify({ packageManager }));
      mockWebpackConfig({ output: { path: 'dist/foo' } });

      const nodes = await createNodesFunction(
        ['my-app/webpack.config.js'],
        { buildTargetName: 'build' },
        context
      );

      expect(nodes[0][1].projects['my-app'].targets.build.inputs).toEqual(
        expect.arrayContaining(PNPM_INSTALL_SETTINGS_INPUTS)
      );
    }
  );

  it('recomputes cached targets when the root pnpm pin is removed', async () => {
    const options = { buildTargetName: 'build-pin-cache' };
    const cachePath = join(
      workspaceDataDirectory,
      `webpack-${hashObject(options)}.hash`
    );
    rmSync(cachePath, { force: true });
    process.env.NX_CACHE_PROJECT_GRAPH = 'true';
    tempFs.removeFileSync('package-lock.json');
    tempFs.createFileSync('pnpm-lock.yaml', 'lockfileVersion: 9.0');
    tempFs.createFileSync(
      'package.json',
      JSON.stringify({ packageManager: 'pnpm@10.12.1' })
    );
    mockWebpackConfig({ output: { path: 'dist/foo' } });

    try {
      const pinned = await createNodesFunction(
        ['my-app/webpack.config.js'],
        options,
        context
      );
      expect(
        pinned[0][1].projects['my-app'].targets['build-pin-cache'].inputs
      ).not.toContainEqual(PNPM_MAJOR_RUNTIME_INPUT);

      tempFs.writeFile('package.json', JSON.stringify({}));
      const unpinned = await createNodesFunction(
        ['my-app/webpack.config.js'],
        options,
        context
      );
      expect(
        unpinned[0][1].projects['my-app'].targets['build-pin-cache'].inputs
      ).toContainEqual(PNPM_MAJOR_RUNTIME_INPUT);
    } finally {
      rmSync(cachePath, { force: true });
    }
  });

  function mockWebpackConfig(config: any) {
    // loadConfigFile `require`s the config, which `vi.mock` cannot reach.
    mockCjsModule(
      import.meta.url,
      join(tempFs.tempDir, 'my-app/webpack.config.js'),
      config
    );
  }
});
