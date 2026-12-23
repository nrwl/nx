import type { Mock } from 'vitest';
import { CreateNodesContext } from '@nx/devkit';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { readFile } from 'node:fs/promises';
import { globWithWorkspaceContext } from '@nx/devkit/internal';
import { minimatch } from 'minimatch';
import { createNodesV2 } from './plugin';
import { loadViteDynamicImport } from '../utils/executor-utils';

// Mock fs to provide stable test environment
vi.mock('node:fs', async () => {
  const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
  return {
    ...actual,
    // The mocked file index lists test files that are not on disk, and each
    // atomized target reads its test file for directives.
    readFileSync: vi.fn((path, ...args) =>
      actual.existsSync(path) ? actual.readFileSync(path, ...args) : ''
    ),
    readdirSync: vi.fn(() => [
      'package.json',
      'vitest.config.ts',
      'tsconfig.lib.json',
    ]),
    existsSync: vi.fn((path) => {
      if (path.endsWith('package.json') || path.endsWith('project.json')) {
        return true;
      }
      return false;
    }),
  };
});

vi.mock('vitest/node', () => ({
  createVitest: vi.fn().mockImplementation(() => {
    return {
      getRelevantTestSpecifications: vi.fn().mockResolvedValue([
        {
          moduleId: 'src/test-1.ts',
        },
        {
          moduleId: 'src/test-2.ts',
        },
      ]),
    };
  }),
}));

// Default enumeration path globs test files instead of booting Vitest.
// Return the files unsorted to also exercise the plugin's sort.
// Mocked with an explicit factory (requireActual hits a circular init through
// the devkit barrels); the hashing stubs cover calculateHashesForCreateNodes.
vi.mock('nx/src/utils/workspace-context', () => ({
  globWithWorkspaceContext: vi
    .fn()
    .mockResolvedValue(['src/test-2.ts', 'src/test-1.ts']),
  getFilesInDirectoryUsingContext: vi
    .fn()
    .mockResolvedValue(['src/test-1.ts', 'src/test-2.ts']),
  hashWithWorkspaceContext: vi.fn().mockResolvedValue('hash'),
  hashMultiGlobWithWorkspaceContext: vi.fn(
    (_workspaceRoot: string, globGroups: string[][]) =>
      Promise.resolve(globGroups.map((_, idx) => `hash-${idx}`))
  ),
}));

vi.mock('node:fs/promises', async () => ({
  ...(await vi.importActual<any>('node:fs/promises')),
  readFile: vi.fn(),
}));

// Mock readJsonFile from @nx/devkit to return stable project name
vi.mock('@nx/devkit', async () => ({
  ...(await vi.importActual<any>('@nx/devkit')),
  detectPackageManager: vi.fn().mockReturnValue('npm'),
  readJsonFile: vi.fn((path) => {
    if (path.endsWith('package.json')) {
      return { name: 'vite' };
    }
    if (path.endsWith('project.json')) {
      return { name: 'vite' };
    }
    return {};
  }),
}));

vi.mock('vite', () => ({
  resolveConfig: vi.fn().mockImplementation(() => {
    return Promise.resolve({
      path: 'vitest.config.ts',
      config: {},
      dependencies: [],
    });
  }),
}));

vi.mock('../utils/executor-utils', () => ({
  loadViteDynamicImport: vi.fn().mockResolvedValue({
    resolveConfig: vi.fn().mockResolvedValue({
      path: 'vitest.config.ts',
      config: {},
      dependencies: [],
    }),
  }),
  loadVitestConfigDynamicImport: vi.fn().mockResolvedValue({
    configDefaults: {
      include: ['**/*.{test,spec}.?(c|m)[jt]s?(x)'],
      exclude: ['**/node_modules/**', '**/.git/**'],
      typecheck: {
        include: ['**/*.{test,spec}-d.?(c|m)[jt]s?(x)'],
        exclude: ['**/node_modules/**', '**/.git/**'],
      },
    },
  }),
}));

describe('@nx/vitest', () => {
  let createNodesFunction = createNodesV2[1];
  let context: CreateNodesContext;

  // The mocked hashes are the same in every test.
  beforeEach(() => {
    vi.stubEnv('NX_CACHE_PROJECT_GRAPH', 'false');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('root project', () => {
    beforeEach(async () => {
      context = {
        nxJsonConfiguration: {
          targetDefaults: {},
          namedInputs: {
            default: ['{projectRoot}/**/*'],
            production: ['!{projectRoot}/**/*.spec.ts'],
          },
        },
        workspaceRoot: '',
      };
    });

    afterEach(() => {
      vi.resetModules();
    });

    it('should create nodes', async () => {
      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        {
          testTargetName: 'test',
        },
        context
      );

      expect(nodes).toMatchSnapshot();
    });

    it('should not set projectType so it does not override the type from other plugins', async () => {
      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        {
          testTargetName: 'test',
        },
        context
      );

      expect(nodes[0][1].projects!['.'].projectType).toBeUndefined();
    });

    it('should create nodes with ci target name', async () => {
      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        {
          testTargetName: 'test',
          ciTargetName: 'e2e-ci',
        },
        context
      );

      expect(nodes).toMatchSnapshot();
    });

    it('should create nodes with ci target name and ci group name', async () => {
      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        {
          testTargetName: 'test',
          ciTargetName: 'e2e-ci',
          ciGroupName: 'Custom E2E (CI)',
        },
        context
      );

      expect(nodes).toMatchSnapshot();
    });

    it('should sort atomized target names when test discovery returns shuffled paths', async () => {
      // The workspace context glob does not guarantee sorted output. Simulate
      // that by returning paths in non-alphabetic order; the plugin must sort
      // them so atomized target insertion order is stable across runs.
      (globWithWorkspaceContext as Mock).mockResolvedValueOnce([
        'src/c.test.ts',
        'src/a.test.ts',
        'src/b.test.ts',
      ]);

      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        { testTargetName: 'test', ciTargetName: 'test-ci' },
        context
      );

      const targets = nodes[0][1].projects!['.'].targets!;
      const atomizedTargetNames = Object.keys(targets).filter((name) =>
        name.startsWith('test-ci--')
      );
      expect(atomizedTargetNames).toEqual([
        'test-ci--src/a.test.ts',
        'test-ci--src/b.test.ts',
        'test-ci--src/c.test.ts',
      ]);

      // dependsOn and target group ordering must agree with insertion order.
      const dependsOn = (targets['test-ci'].dependsOn as string[]).filter(
        (d: string) => d.startsWith('test-ci--')
      );
      expect(dependsOn).toEqual([
        'test-ci--src/a.test.ts',
        'test-ci--src/b.test.ts',
        'test-ci--src/c.test.ts',
      ]);
    });
  });

  describe('typecheck enabled', () => {
    beforeEach(async () => {
      context = {
        nxJsonConfiguration: {
          targetDefaults: {},
          namedInputs: {
            default: ['{projectRoot}/**/*'],
            production: ['!{projectRoot}/**/*.spec.ts'],
          },
        },
        workspaceRoot: '',
      };
    });

    afterEach(() => {
      vi.resetModules();
    });

    it('should include d.ts in dependentTasksOutputFiles when typecheck is enabled', async () => {
      (loadViteDynamicImport as Mock).mockResolvedValueOnce({
        resolveConfig: vi.fn().mockResolvedValue({
          path: 'vitest.config.ts',
          config: {},
          dependencies: [],
          test: {
            typecheck: {
              enabled: true,
            },
          },
        }),
      });

      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        {
          testTargetName: 'test',
        },
        context
      );

      const testTarget = nodes[0][1].projects['.'].targets['test'];
      expect(testTarget.inputs).toContainEqual({
        dependentTasksOutputFiles: '**/*.{js,d.ts}',
        transitive: true,
      });
    });

    it('should only include js in dependentTasksOutputFiles when typecheck is not enabled', async () => {
      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        {
          testTargetName: 'test',
        },
        context
      );

      const testTarget = nodes[0][1].projects['.'].targets['test'];
      expect(testTarget.inputs).toContainEqual({
        dependentTasksOutputFiles: '**/*.js',
        transitive: true,
      });
    });
  });

  describe('workspace config with projects', () => {
    beforeEach(async () => {
      context = {
        nxJsonConfiguration: {
          targetDefaults: {},
          namedInputs: {
            default: ['{projectRoot}/**/*'],
            production: ['!{projectRoot}/**/*.spec.ts'],
          },
        },
        workspaceRoot: '',
      };
    });

    afterEach(() => {
      vi.resetModules();
    });

    it('should NOT create a project for root config with projects array', async () => {
      (loadViteDynamicImport as Mock).mockResolvedValueOnce({
        resolveConfig: vi.fn().mockResolvedValue({
          path: 'vitest.config.ts',
          config: {},
          dependencies: [],
          test: {
            projects: ['packages/*'],
          },
        }),
      });

      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        {
          testTargetName: 'test',
        },
        context
      );

      // The root orchestrator config is not a project; it must not register a
      // node rooted at the workspace root (which would make `nx format` and
      // affected detection treat the whole workspace as one project).
      expect(nodes[0][1].projects).toEqual({});
    });

    it('should NOT create a project for root config with empty projects array', async () => {
      (loadViteDynamicImport as Mock).mockResolvedValueOnce({
        resolveConfig: vi.fn().mockResolvedValue({
          path: 'vitest.config.ts',
          config: {},
          dependencies: [],
          test: {
            projects: [],
          },
        }),
      });

      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        {
          testTargetName: 'test',
        },
        context
      );

      expect(nodes[0][1].projects).toEqual({});
    });
  });

  describe('configFiles', () => {
    beforeEach(() => {
      context = {
        nxJsonConfiguration: {
          targetDefaults: {},
          namedInputs: {
            default: ['{projectRoot}/**/*'],
            production: ['!{projectRoot}/**/*.spec.ts'],
          },
        },
        workspaceRoot: '',
      };
    });

    afterEach(() => {
      vi.resetModules();
    });

    it('globs config files with a suffix after the config name', () => {
      expect(minimatch('app/vitest.config.e2e.mts', createNodesV2[0])).toBe(
        true
      );
      expect(minimatch('app/vite.config.e2e.ts', createNodesV2[0])).toBe(true);
    });

    it('infers nothing from a non-default config without the option', async () => {
      const nodes = await createNodesFunction(
        ['vitest.config.ts', 'vitest.config.e2e.mts'],
        { testTargetName: 'test' },
        context
      );

      expect(nodes.map(([file]) => file)).toEqual(['vitest.config.ts']);
    });

    it('infers a target that runs the mapped config', async () => {
      const nodes = await createNodesFunction(
        ['vitest.config.ts', 'vitest.config.e2e.mts'],
        {
          testTargetName: 'test',
          testMode: 'run',
          configFiles: { 'vitest.config.e2e.mts': 'e2e' },
        },
        context
      );

      const { test } = nodes[0][1].projects!['.'].targets!;
      const { e2e, ...rest } = nodes[1][1].projects!['.'].targets!;
      expect(test.command).toBe('vitest run');
      expect(rest).toEqual({});
      expect(e2e).toEqual({
        ...test,
        command: 'vitest run --config vitest.config.e2e.mts',
      });
    });

    it('infers a target from a mapped vite config without a test block', async () => {
      const nodes = await createNodesFunction(
        ['vite.config.e2e.ts'],
        {
          testTargetName: 'test',
          configFiles: { 'vite.config.e2e.ts': 'e2e' },
        },
        context
      );

      expect(nodes[0][1].projects!['.'].targets!.e2e.command).toBe(
        'vitest --config vite.config.e2e.ts'
      );
    });

    it('names the atomized targets of a mapped config after its target', async () => {
      const nodes = await createNodesFunction(
        ['vitest.config.e2e.mts'],
        {
          testTargetName: 'test',
          ciTargetName: 'test-ci',
          ciGroupName: 'Unit (CI)',
          configFiles: {
            'vitest.config.e2e.mts': { target: 'e2e', ci: 'e2e-ci' },
          },
        },
        context
      );

      const { targets, metadata } = nodes[0][1].projects!['.'];
      expect(Object.keys(targets).sort()).toEqual([
        'e2e',
        'e2e-ci',
        'e2e-ci--src/test-1.ts',
        'e2e-ci--src/test-2.ts',
      ]);
      expect(targets['e2e-ci--src/test-1.ts'].command).toMatch(
        /^vitest run --config vitest\.config\.e2e\.mts src\/test-1\.ts /
      );
      expect(targets['e2e-ci'].metadata.nonAtomizedTarget).toBe('e2e');
      expect(metadata.targetGroups).toEqual({
        'E2E (CI)': [
          'e2e-ci',
          'e2e-ci--src/test-1.ts',
          'e2e-ci--src/test-2.ts',
        ],
      });
    });

    it('infers no CI target for a string entry', async () => {
      const nodes = await createNodesFunction(
        ['vitest.config.e2e.mts'],
        {
          testTargetName: 'test',
          ciTargetName: 'test-ci',
          configFiles: { 'vitest.config.e2e.mts': 'e2e' },
        },
        context
      );

      const { targets, metadata } = nodes[0][1].projects!['.'];
      expect(Object.keys(targets)).toEqual(['e2e']);
      expect(metadata).toEqual({});
    });

    it('overrides the top-level target names for the default config', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const options = {
        testTargetName: 'test',
        ciTargetName: 'test-ci',
        configFiles: {
          'vitest.config.ts': { target: 'unit', ci: 'unit-ci' },
        },
      };

      try {
        await createNodesFunction(['vitest.config.ts'], options, context);
        const nodes = await createNodesFunction(
          ['vitest.config.ts'],
          options,
          context
        );

        const { targets, metadata } = nodes[0][1].projects!['.'];
        expect(Object.keys(targets).sort()).toEqual([
          'unit',
          'unit-ci',
          'unit-ci--src/test-1.ts',
          'unit-ci--src/test-2.ts',
        ]);
        expect(Object.keys(metadata.targetGroups)).toEqual(['UNIT (CI)']);
        expect(warn.mock.calls).toEqual([
          [
            expect.stringContaining(
              '@nx/vitest: configFiles sets the "vitest.config.ts" target to "unit", overriding testTargetName "test".'
            ),
          ],
          [
            expect.stringContaining(
              '@nx/vitest: configFiles sets the "vitest.config.ts" ci target to "unit-ci", overriding ciTargetName "test-ci".'
            ),
          ],
        ]);
      } finally {
        warn.mockRestore();
      }
    });

    it('does not warn when the default config entry agrees with or replaces an unset option', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const matching = await createNodesFunction(
          ['vitest.config.ts'],
          {
            testTargetName: 'spec',
            configFiles: { 'vitest.config.ts': 'spec' },
          },
          context
        );
        const unset = await createNodesFunction(
          ['vitest.config.ts'],
          { configFiles: { 'vitest.config.ts': 'check' } },
          context
        );

        expect(Object.keys(matching[0][1].projects!['.'].targets)).toEqual([
          'spec',
        ]);
        expect(Object.keys(unset[0][1].projects!['.'].targets)).toEqual([
          'check',
        ]);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('warns once about an entry the plugin can never read', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const options = {
        testTargetName: 'test',
        configFiles: { 'vitest.e2e.config.mts': 'e2e' },
      };

      try {
        await createNodesFunction(['vitest.config.ts'], options, context);
        await createNodesFunction(['vitest.config.ts'], options, context);

        expect(warn.mock.calls).toEqual([
          [
            expect.stringContaining(
              '@nx/vitest: ignoring the "vitest.e2e.config.mts" entry of configFiles because the plugin only reads config files named {vite,vitest}.config*.{js,ts,mjs,mts,cjs,cts}.'
            ),
          ],
        ]);
      } finally {
        warn.mockRestore();
      }
    });

    it('boots Vitest with the mapped config to find its test files', async () => {
      const { createVitest } = await import('vitest/node');
      (createVitest as Mock).mockClear();

      await createNodesFunction(
        ['vitest.config.e2e.mts'],
        {
          testTargetName: 'test',
          ciTargetName: 'test-ci',
          discoverTestFiles: 'vitest',
          configFiles: {
            'vitest.config.e2e.mts': { target: 'e2e', ci: 'e2e-ci' },
          },
        },
        context
      );

      expect(createVitest).toHaveBeenCalledWith(
        'test',
        expect.objectContaining({ config: 'vitest.config.e2e.mts' })
      );
    });

    it('reports a mapped config that infers the same target as another config', async () => {
      await expect(
        createNodesFunction(
          ['vitest.config.ts', 'vitest.config.e2e.mts'],
          {
            testTargetName: 'test',
            configFiles: { 'vitest.config.e2e.mts': 'test' },
          },
          context
        )
      ).rejects.toMatchObject({
        errors: [
          [
            'vitest.config.e2e.mts',
            expect.objectContaining({
              message:
                '@nx/vitest: "vitest.config.e2e.mts" and "vitest.config.ts" in "." both infer the "test" target. Give each config file its own target name.',
            }),
          ],
        ],
      });
    });

    function mockViteConfigWithTest(hasTest: boolean) {
      const viteImport = {
        resolveConfig: vi.fn(async ({ configFile }) => ({
          path: configFile,
          config: {},
          dependencies: [],
          ...(hasTest && configFile.endsWith('vite.config.ts')
            ? { test: {} }
            : {}),
        })),
      };
      (loadViteDynamicImport as Mock)
        .mockResolvedValueOnce(viteImport)
        .mockResolvedValueOnce(viteImport);
    }

    it('maps a config to the test target when vite.config has no test block', async () => {
      mockViteConfigWithTest(false);

      const nodes = await createNodesFunction(
        ['vite.config.ts', 'vitest.config.unit.mts'],
        {
          testTargetName: 'test',
          testMode: 'run',
          configFiles: { 'vitest.config.unit.mts': 'test' },
        },
        context
      );

      expect(nodes[0][1].projects!['.'].targets).toEqual({});
      expect(nodes[1][1].projects!['.'].targets!.test.command).toBe(
        'vitest run --config vitest.config.unit.mts'
      );
    });

    it('reports a mapped config that infers the test target of a vite.config with a test block', async () => {
      mockViteConfigWithTest(true);

      await expect(
        createNodesFunction(
          ['vite.config.ts', 'vitest.config.unit.mts'],
          {
            testTargetName: 'test',
            configFiles: { 'vitest.config.unit.mts': 'test' },
          },
          context
        )
      ).rejects.toMatchObject({
        errors: [
          [
            'vitest.config.unit.mts',
            expect.objectContaining({
              message:
                '@nx/vitest: "vitest.config.unit.mts" and "vite.config.ts" in "." both infer the "test" target. Give each config file its own target name.',
            }),
          ],
        ],
      });
    });

    it('reports both mapped configs that infer the same target', async () => {
      await expect(
        createNodesFunction(
          ['vitest.config.ts', 'vitest.config.a.mts', 'vitest.config.b.mts'],
          {
            testTargetName: 'test',
            configFiles: {
              'vitest.config.a.mts': 'e2e',
              'vitest.config.b.mts': 'e2e',
            },
          },
          context
        )
      ).rejects.toMatchObject({
        errors: [
          ['vitest.config.a.mts', expect.any(Error)],
          ['vitest.config.b.mts', expect.any(Error)],
        ],
        partialResults: [['vitest.config.ts', expect.anything()]],
      });
    });
  });

  describe('atomized test discovery', () => {
    beforeEach(() => {
      context = {
        nxJsonConfiguration: {
          targetDefaults: {},
          namedInputs: {
            default: ['{projectRoot}/**/*'],
            production: ['!{projectRoot}/**/*.spec.ts'],
          },
        },
        workspaceRoot: '',
      };
      (globWithWorkspaceContext as Mock).mockClear();
      (readFile as Mock).mockReset();
      // Reset to the default so a per-test workspace-file override can't leak
      // into later tests and force them onto the runtime path.
      (existsSync as Mock).mockImplementation(
        (path: string) =>
          path.endsWith('package.json') || path.endsWith('project.json')
      );
    });

    afterEach(() => {
      vi.resetModules();
    });

    it('should glob test files instead of booting Vitest for a glob-safe config', async () => {
      (globWithWorkspaceContext as Mock).mockResolvedValueOnce([
        'src/from-glob.spec.ts',
      ]);

      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        { testTargetName: 'test', ciTargetName: 'test-ci' },
        context
      );

      const targets = nodes[0][1].projects!['.'].targets!;
      expect(targets['test-ci--src/from-glob.spec.ts']).toBeDefined();
      expect(globWithWorkspaceContext).toHaveBeenCalled();
    });

    it('should fall back to Vitest when a plugin exposes configureVitest', async () => {
      (loadViteDynamicImport as Mock).mockResolvedValueOnce({
        resolveConfig: vi.fn().mockResolvedValue({
          path: 'vitest.config.ts',
          config: {},
          dependencies: [],
          plugins: [{ name: 'inject', configureVitest() {} }],
        }),
      });

      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        { testTargetName: 'test', ciTargetName: 'test-ci' },
        context
      );

      const targets = nodes[0][1].projects!['.'].targets!;
      expect(targets['test-ci--src/test-1.ts']).toBeDefined();
      expect(targets['test-ci--src/test-2.ts']).toBeDefined();
      expect(globWithWorkspaceContext).not.toHaveBeenCalled();
    });

    it("should always use Vitest when discoverTestFiles is 'vitest'", async () => {
      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        {
          testTargetName: 'test',
          ciTargetName: 'test-ci',
          discoverTestFiles: 'vitest',
        },
        context
      );

      const targets = nodes[0][1].projects!['.'].targets!;
      expect(targets['test-ci--src/test-1.ts']).toBeDefined();
      expect(targets['test-ci--src/test-2.ts']).toBeDefined();
      expect(globWithWorkspaceContext).not.toHaveBeenCalled();
    });

    it('should also glob type tests when typecheck is enabled', async () => {
      (loadViteDynamicImport as Mock).mockResolvedValueOnce({
        resolveConfig: vi.fn().mockResolvedValue({
          path: 'vitest.config.ts',
          config: {},
          dependencies: [],
          test: { typecheck: { enabled: true } },
        }),
      });
      (globWithWorkspaceContext as Mock)
        .mockResolvedValueOnce(['src/a.spec.ts'])
        .mockResolvedValueOnce(['src/a.test-d.ts']);

      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        { testTargetName: 'test', ciTargetName: 'test-ci' },
        context
      );

      const targets = nodes[0][1].projects!['.'].targets!;
      expect(targets['test-ci--src/a.spec.ts']).toBeDefined();
      expect(targets['test-ci--src/a.test-d.ts']).toBeDefined();
      // The type-test glob runs with Vitest's typecheck include default.
      expect(globWithWorkspaceContext).toHaveBeenCalledWith(
        '',
        ['**/*.{test,spec}-d.?(c|m)[jt]s?(x)'],
        ['**/node_modules/**', '**/.git/**']
      );
    });

    it.each([
      ['test.workspace', { workspace: ['pkg-a'] }],
      ['test.changed', { changed: true }],
      ['test.related', { related: ['src/a.ts'] }],
    ])(
      'should fall back to Vitest when %s is set',
      async (_label, testConfig) => {
        (loadViteDynamicImport as Mock).mockResolvedValueOnce({
          resolveConfig: vi.fn().mockResolvedValue({
            path: 'vitest.config.ts',
            config: {},
            dependencies: [],
            test: testConfig,
          }),
        });

        const nodes = await createNodesFunction(
          ['vitest.config.ts'],
          { testTargetName: 'test', ciTargetName: 'test-ci' },
          context
        );

        const targets = nodes[0][1].projects!['.'].targets!;
        expect(targets['test-ci--src/test-1.ts']).toBeDefined();
        expect(globWithWorkspaceContext).not.toHaveBeenCalled();
      }
    );

    it.each([
      ['include', { include: ['**/*.browser.test.ts'] }],
      ['exclude', { exclude: ['**/*.node.test.ts'] }],
      ['includeSource', { includeSource: ['src/**/*.ts'] }],
      ['dir', { dir: 'browser' }],
    ])(
      'should fall back to Vitest when a browser instance overrides %s',
      async (_label, instanceConfig) => {
        (loadViteDynamicImport as Mock).mockResolvedValueOnce({
          resolveConfig: vi.fn().mockResolvedValue({
            path: 'vitest.config.ts',
            config: {},
            dependencies: [],
            test: {
              browser: {
                enabled: true,
                instances: [{ browser: 'chromium', ...instanceConfig }],
              },
            },
          }),
        });

        const nodes = await createNodesFunction(
          ['vitest.config.ts'],
          { testTargetName: 'test', ciTargetName: 'test-ci' },
          context
        );

        const targets = nodes[0][1].projects!['.'].targets!;
        // Vitest resolves an instance override, not the top-level glob, so
        // discovery must go through the runtime to enumerate the same specs.
        expect(targets['test-ci--src/test-1.ts']).toBeDefined();
        expect(globWithWorkspaceContext).not.toHaveBeenCalled();
      }
    );

    it('should still glob when browser instances do not override discovery', async () => {
      (loadViteDynamicImport as Mock).mockResolvedValueOnce({
        resolveConfig: vi.fn().mockResolvedValue({
          path: 'vitest.config.ts',
          config: {},
          dependencies: [],
          test: {
            browser: { enabled: true, instances: [{ browser: 'chromium' }] },
          },
        }),
      });
      (globWithWorkspaceContext as Mock).mockResolvedValueOnce([
        'src/from-glob.spec.ts',
      ]);

      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        { testTargetName: 'test', ciTargetName: 'test-ci' },
        context
      );

      const targets = nodes[0][1].projects!['.'].targets!;
      // Instances that inherit the top-level include stay on the glob path.
      expect(targets['test-ci--src/from-glob.spec.ts']).toBeDefined();
      expect(globWithWorkspaceContext).toHaveBeenCalled();
    });

    it('should still glob when browser mode is disabled', async () => {
      (loadViteDynamicImport as Mock).mockResolvedValueOnce({
        resolveConfig: vi.fn().mockResolvedValue({
          path: 'vitest.config.ts',
          config: {},
          dependencies: [],
          test: {
            browser: {
              enabled: false,
              instances: [
                { browser: 'chromium', include: ['**/*.browser.test.ts'] },
              ],
            },
          },
        }),
      });
      (globWithWorkspaceContext as Mock).mockResolvedValueOnce([
        'src/from-glob.spec.ts',
      ]);

      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        { testTargetName: 'test', ciTargetName: 'test-ci' },
        context
      );

      const targets = nodes[0][1].projects!['.'].targets!;
      // Vitest ignores instances while browser mode is off, so the runtime
      // would enumerate the same specs the glob already does.
      expect(targets['test-ci--src/from-glob.spec.ts']).toBeDefined();
      expect(globWithWorkspaceContext).toHaveBeenCalled();
    });

    it.each([
      'vitest.workspace.ts',
      'vitest.projects.ts',
      'vitest.workspace.mjs',
    ])(
      'should fall back to Vitest when a %s sibling file exists',
      async (workspaceFile) => {
        // Vitest 3 auto-loads these files to define sub-projects even though
        // the resolved config object declares none.
        (existsSync as Mock).mockImplementation(
          (path: string) =>
            path.endsWith('package.json') ||
            path.endsWith('project.json') ||
            path.endsWith(workspaceFile)
        );

        const nodes = await createNodesFunction(
          ['vitest.config.ts'],
          { testTargetName: 'test', ciTargetName: 'test-ci' },
          context
        );

        const targets = nodes[0][1].projects!['.'].targets!;
        expect(targets['test-ci--src/test-1.ts']).toBeDefined();
        expect(globWithWorkspaceContext).not.toHaveBeenCalled();
      }
    );

    it('should fall back to Vitest when a non-root config sets test.projects', async () => {
      // A root config with `test.projects` skips the project entirely, so the
      // fallback for it is only reachable from a nested config.
      (existsSync as Mock).mockReturnValue(false);
      (loadViteDynamicImport as Mock).mockResolvedValueOnce({
        resolveConfig: vi.fn().mockResolvedValue({
          path: 'libs/lib1/vitest.config.ts',
          config: {},
          dependencies: [],
          test: { projects: ['packages/*'] },
        }),
      });
      // `vi.resetModules()` between tests hands the plugin's dynamic
      // `import('vitest/node')` a fresh mock, so reach for the current one.
      const { createVitest } = await import('vitest/node');
      (createVitest as Mock).mockImplementationOnce(() => ({
        getRelevantTestSpecifications: vi
          .fn()
          .mockResolvedValue([{ moduleId: 'libs/lib1/src/test-1.ts' }]),
      }));

      const nodes = await createNodesFunction(
        ['libs/lib1/vitest.config.ts'],
        { testTargetName: 'test', ciTargetName: 'test-ci' },
        context
      );

      const targets = nodes[0][1].projects!['libs/lib1'].targets!;
      expect(targets['test-ci--src/test-1.ts']).toBeDefined();
      expect(globWithWorkspaceContext).not.toHaveBeenCalled();
    });

    it.each([
      ['an absolute path', '/abs/src/**/*.spec.ts'],
      ['a negated absolute path', '!/abs/src/**/*.slow.spec.ts'],
      ['a trailing slash', 'tests/'],
      ['an `!(...)` extglob', 'src/!(helper).spec.ts'],
    ])(
      'should fall back to Vitest when an include pattern uses %s',
      async (_shape, pattern) => {
        (existsSync as Mock).mockReturnValue(false);
        (loadViteDynamicImport as Mock).mockResolvedValueOnce({
          resolveConfig: vi.fn().mockResolvedValue({
            path: 'vitest.config.ts',
            config: {},
            dependencies: [],
            test: { include: [pattern] },
          }),
        });

        const nodes = await createNodesFunction(
          ['vitest.config.ts'],
          { testTargetName: 'test', ciTargetName: 'test-ci' },
          context
        );

        const targets = nodes[0][1].projects!['.'].targets!;
        expect(targets['test-ci--src/test-1.ts']).toBeDefined();
        expect(globWithWorkspaceContext).not.toHaveBeenCalled();
      }
    );

    it.each([
      ['exclude', { exclude: ['/abs/**'] }],
      ['includeSource', { includeSource: ['tests/'] }],
      [
        'typecheck.include',
        { typecheck: { enabled: true, include: ['src/!(helper).spec.ts'] } },
      ],
      [
        'typecheck.exclude',
        { typecheck: { enabled: true, exclude: ['/abs/**'] } },
      ],
    ])(
      'should fall back to Vitest when %s carries a glob-divergent shape',
      async (_field, testConfig) => {
        (existsSync as Mock).mockReturnValue(false);
        (loadViteDynamicImport as Mock).mockResolvedValueOnce({
          resolveConfig: vi.fn().mockResolvedValue({
            path: 'vitest.config.ts',
            config: {},
            dependencies: [],
            test: testConfig,
          }),
        });

        const nodes = await createNodesFunction(
          ['vitest.config.ts'],
          { testTargetName: 'test', ciTargetName: 'test-ci' },
          context
        );

        const targets = nodes[0][1].projects!['.'].targets!;
        expect(targets['test-ci--src/test-1.ts']).toBeDefined();
        expect(globWithWorkspaceContext).not.toHaveBeenCalled();
      }
    );

    it("should enumerate from test.dir on the 'vitest' opt-out path", async () => {
      (loadViteDynamicImport as Mock).mockResolvedValueOnce({
        resolveConfig: vi.fn().mockResolvedValue({
          path: 'vitest.config.ts',
          config: {},
          dependencies: [],
          test: { dir: 'tests' },
        }),
      });
      const { createVitest } = await import('vitest/node');

      await createNodesFunction(
        ['vitest.config.ts'],
        {
          testTargetName: 'test',
          ciTargetName: 'test-ci',
          discoverTestFiles: 'vitest',
        },
        context
      );

      // The opt-out path must honor `test.dir`; a hardcoded project root would
      // enumerate specs Vitest itself would never run.
      expect(createVitest).toHaveBeenCalledWith(
        'test',
        expect.objectContaining({ dir: expect.stringMatching(/[/\\]tests$/) })
      );
      expect(globWithWorkspaceContext).not.toHaveBeenCalled();
    });

    it("should resolve test.dir from the workspace root on the 'vitest' opt-out path when cwd is 'workspaceRoot'", async () => {
      (existsSync as Mock).mockReturnValue(false);
      (loadViteDynamicImport as Mock).mockResolvedValueOnce({
        resolveConfig: vi.fn().mockResolvedValue({
          path: 'vitest.config.ts',
          config: {},
          dependencies: [],
          test: { dir: 'libs/lib1/tests' },
        }),
      });
      const { createVitest } = await import('vitest/node');

      await createNodesFunction(
        ['libs/lib1/vitest.config.ts'],
        {
          testTargetName: 'test',
          ciTargetName: 'test-ci',
          discoverTestFiles: 'vitest',
          cwd: 'workspaceRoot',
        },
        context
      );

      expect(createVitest).toHaveBeenCalledWith(
        'test',
        expect.objectContaining({ dir: resolve('libs/lib1/tests') })
      );
    });

    it("should use the serve-resolved test.dir on the 'vitest' opt-out path", async () => {
      // A `command`-branched `dir` resolves differently under build and serve.
      // Vitest runs the project under serve, so the opt-out must atomize the
      // serve directory (`tests`), not the build one (`src`).
      (loadViteDynamicImport as Mock).mockResolvedValueOnce({
        resolveConfig: vi
          .fn()
          .mockImplementation((_config: unknown, command: string) =>
            Promise.resolve({
              path: 'vitest.config.ts',
              config: {},
              dependencies: [],
              test: { dir: command === 'serve' ? 'tests' : 'src' },
            })
          ),
      });
      const { createVitest } = await import('vitest/node');

      await createNodesFunction(
        ['vitest.config.ts'],
        {
          testTargetName: 'test',
          ciTargetName: 'test-ci',
          discoverTestFiles: 'vitest',
        },
        context
      );

      expect(createVitest).toHaveBeenCalledWith(
        'test',
        expect.objectContaining({ dir: expect.stringMatching(/[/\\]tests$/) })
      );
      expect(createVitest).not.toHaveBeenCalledWith(
        'test',
        expect.objectContaining({ dir: expect.stringMatching(/[/\\]src$/) })
      );
      expect(globWithWorkspaceContext).not.toHaveBeenCalled();
    });

    it('should honor a config include/exclude over Vitest defaults', async () => {
      (loadViteDynamicImport as Mock).mockResolvedValueOnce({
        resolveConfig: vi.fn().mockResolvedValue({
          path: 'vitest.config.ts',
          config: {},
          dependencies: [],
          test: {
            include: ['custom/**/*.spec.ts'],
            exclude: ['**/skip/**'],
          },
        }),
      });
      (globWithWorkspaceContext as Mock).mockResolvedValueOnce([
        'custom/a.spec.ts',
      ]);

      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        { testTargetName: 'test', ciTargetName: 'test-ci' },
        context
      );

      expect(globWithWorkspaceContext).toHaveBeenCalledWith(
        '',
        ['custom/**/*.spec.ts'],
        ['**/skip/**']
      );
      const targets = nodes[0][1].projects!['.'].targets!;
      expect(targets['test-ci--custom/a.spec.ts']).toBeDefined();
    });

    it('should keep only in-source files that contain the vitest marker', async () => {
      (loadViteDynamicImport as Mock).mockResolvedValueOnce({
        resolveConfig: vi.fn().mockResolvedValue({
          path: 'vitest.config.ts',
          config: {},
          dependencies: [],
          test: { includeSource: ['src/**/*.ts'] },
        }),
      });
      (globWithWorkspaceContext as Mock)
        .mockResolvedValueOnce([]) // regular include
        .mockResolvedValueOnce(['src/a.ts', 'src/b.ts']); // includeSource
      (readFile as Mock)
        .mockResolvedValueOnce('export const x = 1;')
        .mockResolvedValueOnce('if (import.meta.vitest) { /* test */ }');

      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        { testTargetName: 'test', ciTargetName: 'test-ci' },
        context
      );

      const targets = nodes[0][1].projects!['.'].targets!;
      expect(targets['test-ci--src/b.ts']).toBeDefined();
      expect(targets['test-ci--src/a.ts']).toBeUndefined();
    });

    it('should read in-source candidates past the concurrency batch boundary', async () => {
      const sourceFiles = Array.from({ length: 30 }, (_, i) => `src/f${i}.ts`);
      (loadViteDynamicImport as Mock).mockResolvedValueOnce({
        resolveConfig: vi.fn().mockResolvedValue({
          path: 'vitest.config.ts',
          config: {},
          dependencies: [],
          test: { includeSource: ['src/**/*.ts'] },
        }),
      });
      (globWithWorkspaceContext as Mock)
        .mockResolvedValueOnce([]) // regular include
        .mockResolvedValueOnce(sourceFiles); // includeSource
      // Markers straddle the 25-file batch: f3 (first batch), f27 (second).
      (readFile as Mock).mockImplementation(async (file: string) =>
        file.endsWith('src/f3.ts') || file.endsWith('src/f27.ts')
          ? 'if (import.meta.vitest) { /* test */ }'
          : 'export const x = 1;'
      );

      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        { testTargetName: 'test', ciTargetName: 'test-ci' },
        context
      );

      const targets = nodes[0][1].projects!['.'].targets!;
      expect(targets['test-ci--src/f3.ts']).toBeDefined();
      expect(targets['test-ci--src/f27.ts']).toBeDefined();
      expect(readFile).toHaveBeenCalledTimes(30);
    });

    it('should skip in-source candidates that cannot be read', async () => {
      (loadViteDynamicImport as Mock).mockResolvedValueOnce({
        resolveConfig: vi.fn().mockResolvedValue({
          path: 'vitest.config.ts',
          config: {},
          dependencies: [],
          test: { includeSource: ['src/**/*.ts'] },
        }),
      });
      (globWithWorkspaceContext as Mock)
        .mockResolvedValueOnce([]) // regular include
        .mockResolvedValueOnce(['src/unreadable.ts']); // includeSource
      (readFile as Mock).mockRejectedValueOnce(
        Object.assign(new Error('EACCES'), { code: 'EACCES' })
      );

      // An unreadable file must not throw out of graph creation.
      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        { testTargetName: 'test', ciTargetName: 'test-ci' },
        context
      );

      const targets = nodes[0][1].projects!['.'].targets!;
      expect(targets['test-ci--src/unreadable.ts']).toBeUndefined();
    });

    it('should drop test files that escape the project root', async () => {
      (globWithWorkspaceContext as Mock).mockResolvedValueOnce([
        '../outside.spec.ts',
        'src/inside.spec.ts',
      ]);

      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        { testTargetName: 'test', ciTargetName: 'test-ci' },
        context
      );

      const targets = nodes[0][1].projects!['.'].targets!;
      expect(targets['test-ci--src/inside.spec.ts']).toBeDefined();
      expect(Object.keys(targets).some((name) => name.includes('..'))).toBe(
        false
      );
    });

    it('should skip the regular test glob when typecheck.only is set', async () => {
      (loadViteDynamicImport as Mock).mockResolvedValueOnce({
        resolveConfig: vi.fn().mockResolvedValue({
          path: 'vitest.config.ts',
          config: {},
          dependencies: [],
          test: { typecheck: { enabled: true, only: true } },
        }),
      });
      (globWithWorkspaceContext as Mock).mockResolvedValueOnce([
        'src/a.test-d.ts',
      ]);

      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        { testTargetName: 'test', ciTargetName: 'test-ci' },
        context
      );

      const targets = nodes[0][1].projects!['.'].targets!;
      expect(targets['test-ci--src/a.test-d.ts']).toBeDefined();
      // typecheck.only runs only type tests, so the regular include glob is
      // skipped and glob runs once with the typecheck include.
      expect(globWithWorkspaceContext).toHaveBeenCalledTimes(1);
      expect(globWithWorkspaceContext).toHaveBeenCalledWith(
        '',
        ['**/*.{test,spec}-d.?(c|m)[jt]s?(x)'],
        ['**/node_modules/**', '**/.git/**']
      );
    });

    it('should skip in-source tests when typecheck.only is set', async () => {
      (loadViteDynamicImport as Mock).mockResolvedValueOnce({
        resolveConfig: vi.fn().mockResolvedValue({
          path: 'vitest.config.ts',
          config: {},
          dependencies: [],
          test: {
            typecheck: { enabled: true, only: true },
            includeSource: ['src/**/*.ts'],
          },
        }),
      });
      (globWithWorkspaceContext as Mock).mockResolvedValueOnce([
        'src/a.test-d.ts',
      ]);

      const nodes = await createNodesFunction(
        ['vitest.config.ts'],
        { testTargetName: 'test', ciTargetName: 'test-ci' },
        context
      );

      const targets = nodes[0][1].projects!['.'].targets!;
      expect(targets['test-ci--src/a.test-d.ts']).toBeDefined();
      // typecheck.only makes Vitest collect only type tests, so both the regular
      // include and the includeSource globs are skipped: glob runs once for the
      // typecheck include and no in-source candidate is ever read.
      expect(globWithWorkspaceContext).toHaveBeenCalledTimes(1);
      expect(readFile).not.toHaveBeenCalled();
    });
  });
});
