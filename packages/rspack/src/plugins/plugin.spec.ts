import type { Mock } from 'vitest';
import type { CreateNodesContext } from '@nx/devkit/create-nodes';
import { hashObject } from '@nx/devkit/internals/hash';
import { workspaceDataDirectory } from '@nx/devkit/internals/plugin-cache';
import {
  BUN_INSTALL_SETTINGS_INPUTS,
  PNPM_INSTALL_SETTINGS_INPUTS,
  PNPM_MAJOR_RUNTIME_INPUT,
} from '@nx/js/internals/install-settings';
import { isUsingTsSolutionSetup } from '@nx/js/internals/ts-solution';
import { mkdirSync, rmSync, symlinkSync } from 'fs';
import { join } from 'path';
import { createNodes } from './plugin';
import { TempFs } from '@nx/devkit/internal-testing-utils';

vi.mock('@nx/js/internals/ts-solution', async () => ({
  ...(await vi.importActual<any>('@nx/js/internals/ts-solution')),
  isUsingTsSolutionSetup: vi.fn(),
}));

describe('@nx/rspack', () => {
  let createNodesFunction = createNodes[1];
  let context: CreateNodesContext;
  let tempFs: TempFs;
  let originalCacheProjectGraph = process.env.NX_CACHE_PROJECT_GRAPH;

  beforeEach(() => {
    (isUsingTsSolutionSetup as Mock).mockReturnValue(false);
    tempFs = new TempFs('rspack-test');
    context = {
      nxJsonConfiguration: {
        namedInputs: {
          default: ['{projectRoot}/**/*'],
          production: ['!{projectRoot}/**/*.spec.ts'],
        },
      },
      workspaceRoot: tempFs.tempDir,
    };
    process.env.NX_CACHE_PROJECT_GRAPH = 'false';

    tempFs.createFileSync(
      'my-app/project.json',
      JSON.stringify({ name: 'my-app' })
    );
    tempFs.createFileSync(
      'my-app/rspack.config.ts',
      `export default { devServer: { port: 9000 } };`
    );
    tempFs.createFileSync('package-lock.json', `{}`);
  });

  afterEach(() => {
    vi.resetModules();
    tempFs.cleanup();
    if (originalCacheProjectGraph !== undefined) {
      process.env.NX_CACHE_PROJECT_GRAPH = originalCacheProjectGraph;
    } else {
      delete process.env.NX_CACHE_PROJECT_GRAPH;
    }
  });

  it('should handle missing lock file', async () => {
    tempFs.removeFileSync('package-lock.json');

    await expect(
      createNodesFunction(['my-app/rspack.config.ts'], {}, context)
    ).resolves.not.toThrow();
  });

  it('should infer tasks', async () => {
    await expect(createNodesFunction(['my-app/rspack.config.ts'], {}, context))
      .resolves.toMatchInlineSnapshot(`
      [
        [
          "my-app/rspack.config.ts",
          {
            "projects": {
              "my-app": {
                "metadata": {},
                "root": "my-app",
                "targets": {
                  "build": {
                    "cache": true,
                    "command": "rspack build",
                    "configurations": {
                      "development": {
                        "args": [
                          "--node-env=development",
                        ],
                      },
                    },
                    "dependsOn": [
                      "^build",
                    ],
                    "inputs": [
                      "production",
                      "^production",
                      {
                        "externalDependencies": [
                          "@rspack/cli",
                        ],
                      },
                      {
                        "dependentTasksOutputFiles": "**/*",
                        "transitive": true,
                      },
                    ],
                    "metadata": {
                      "description": "Runs Rspack build",
                      "help": {
                        "command": "npx rspack build --help",
                        "example": {
                          "options": {
                            "json": "stats.json",
                          },
                        },
                      },
                      "technologies": [
                        "rspack",
                      ],
                    },
                    "options": {
                      "args": [
                        "--node-env=production",
                      ],
                      "cwd": "my-app",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"module":"CommonJS","moduleResolution":"Node10","customConditions":null}",
                      },
                    },
                    "outputs": [],
                  },
                  "build-deps": {
                    "dependsOn": [
                      "^build",
                    ],
                  },
                  "preview": {
                    "command": "rspack serve",
                    "continuous": true,
                    "inputs": [
                      "production",
                      "^production",
                      {
                        "externalDependencies": [
                          "@rspack/cli",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Starts Rspack dev server in production mode",
                      "help": {
                        "command": "npx rspack serve --help",
                        "example": {
                          "options": {
                            "port": 4201,
                          },
                        },
                      },
                      "technologies": [
                        "rspack",
                      ],
                    },
                    "options": {
                      "args": [
                        "--node-env=production",
                      ],
                      "cwd": "my-app",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"module":"CommonJS","moduleResolution":"Node10","customConditions":null}",
                      },
                    },
                    "readyWhen": {
                      "command": "node -e "require('@nx/rspack/ready-check').waitForDevServer(process.argv[1])" rspack.config.ts",
                      "interval": 1000,
                    },
                  },
                  "serve": {
                    "command": "rspack serve",
                    "continuous": true,
                    "inputs": [
                      "production",
                      "^production",
                      {
                        "externalDependencies": [
                          "@rspack/cli",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Starts Rspack dev server",
                      "help": {
                        "command": "npx rspack serve --help",
                        "example": {
                          "options": {
                            "port": 4201,
                          },
                        },
                      },
                      "technologies": [
                        "rspack",
                      ],
                    },
                    "options": {
                      "args": [
                        "--node-env=development",
                      ],
                      "cwd": "my-app",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"module":"CommonJS","moduleResolution":"Node10","customConditions":null}",
                      },
                    },
                    "readyWhen": {
                      "command": "node -e "require('@nx/rspack/ready-check').waitForDevServer(process.argv[1])" rspack.config.ts",
                      "interval": 1000,
                    },
                  },
                  "serve-static": {
                    "continuous": true,
                    "dependsOn": [
                      "build",
                    ],
                    "executor": "@nx/web:file-server",
                    "inputs": [
                      "production",
                      "^production",
                      {
                        "externalDependencies": [
                          "@rspack/cli",
                        ],
                      },
                    ],
                    "options": {
                      "buildTarget": "build",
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
    const readyWhen = async () => {
      const [[, { projects }]] = await createNodesFunction(
        ['my-app/rspack.config.ts'],
        {},
        context
      );
      const { targets } = projects['my-app'];
      return [targets.serve.readyWhen, targets.preview.readyWhen];
    };

    it('waits for the signal when the config loads a plugin that sends it', async () => {
      // NxAppRspackPlugin, NxReadySignalPlugin and NgRspackPlugin carry this marker
      tempFs.createFileSync(
        'my-app/rspack.config.ts',
        `export default { devServer: { port: 9000 }, plugins: [{ [Symbol.for('@nx/ready-signal-plugin')]: true, apply() {} }] };`
      );

      expect(await readyWhen()).toEqual([{ signal: true }, { signal: true }]);
    });

    it('waits for the signal from an Angular config made with createConfig', async () => {
      // The config convert-to-rspack writes, resolving the repo's package
      tempFs.createFileSync(
        'my-app/rspack.config.ts',
        `import { createConfig } from '@nx/angular-rspack';

export default createConfig({
  options: {
    root: __dirname,

    outputPath: {
      base: '../dist/my-app',
    },
    index: './src/index.html',
    browser: './src/main.ts',
    polyfills: ['tslib'],
    tsConfig: './tsconfig.app.json',
    styles: ['./src/styles.css'],
    scripts: [],
  },
});
`
      );
      mkdirSync(join(tempFs.tempDir, 'node_modules/@nx'), { recursive: true });
      symlinkSync(
        join(__dirname, '../../../angular-rspack'),
        join(tempFs.tempDir, 'node_modules/@nx/angular-rspack'),
        'junction'
      );

      expect(await readyWhen()).toEqual([{ signal: true }, { signal: true }]);
    });

    it('checks the port at task time when nothing in the config signals', async () => {
      const check = {
        command: `node -e "require('@nx/rspack/ready-check').waitForDevServer(process.argv[1])" rspack.config.ts`,
        interval: 1000,
      };

      expect(await readyWhen()).toEqual([check, check]);
    });
  });

  it('adds the pnpm install settings inputs in a pnpm workspace', async () => {
    tempFs.removeFileSync('package-lock.json');
    tempFs.createFileSync('pnpm-lock.yaml', 'lockfileVersion: 9.0');

    const nodes = await createNodesFunction(
      ['my-app/rspack.config.ts'],
      {},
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

      const nodes = await createNodesFunction(
        ['my-app/rspack.config.ts'],
        {},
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

    const nodes = await createNodesFunction(
      ['my-app/rspack.config.ts'],
      {},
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

      const nodes = await createNodesFunction(
        ['my-app/rspack.config.ts'],
        {},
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
      `rspack-${hashObject(options)}.hash`
    );
    rmSync(cachePath, { force: true });
    process.env.NX_CACHE_PROJECT_GRAPH = 'true';
    tempFs.removeFileSync('package-lock.json');
    tempFs.createFileSync('pnpm-lock.yaml', 'lockfileVersion: 9.0');
    tempFs.createFileSync(
      'package.json',
      JSON.stringify({ packageManager: 'pnpm@10.12.1' })
    );

    try {
      const pinned = await createNodesFunction(
        ['my-app/rspack.config.ts'],
        options,
        context
      );
      expect(
        pinned[0][1].projects['my-app'].targets['build-pin-cache'].inputs
      ).not.toContainEqual(PNPM_MAJOR_RUNTIME_INPUT);

      tempFs.writeFile('package.json', JSON.stringify({}));
      const unpinned = await createNodesFunction(
        ['my-app/rspack.config.ts'],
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
});
