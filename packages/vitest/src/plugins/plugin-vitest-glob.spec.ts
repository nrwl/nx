import type { Mock } from 'vitest';
import { CreateNodesContext } from '@nx/devkit/graph-plugins';
import { TargetConfiguration } from '@nx/devkit/workspace';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { join } from 'node:path';
import { createNodesV2, type VitestPluginOptions } from './plugin';
import { loadViteDynamicImport } from '../utils/executor-utils';
import { createVitest } from 'vitest/node';

// Only the Vite/Vitest module loading is mocked; the filesystem and the
// workspace-context glob are real. These tests pin the native glob's semantics
// for the patterns Vitest resolves with (the extglob default include, `**`
// matching zero segments, ignore-file behavior) against real files.
vi.mock('../utils/executor-utils', () => ({
  loadViteDynamicImport: vi.fn(),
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

vi.mock('vitest/node', () => ({
  createVitest: vi.fn(() => {
    throw new Error('these tests must take the glob discovery path');
  }),
}));

process.env.NX_DAEMON = 'false';
process.env.NX_CACHE_PROJECT_GRAPH = 'false';

describe('@nx/vitest glob discovery against a real filesystem', () => {
  const createNodesFunction = createNodesV2[1];
  let temp: TempFs;
  let context: CreateNodesContext;

  function mockResolvedTestConfig(
    test: Record<string, any>,
    rawRoot?: string,
    userConfigHook?: (config: {
      root?: string;
      test?: Record<string, any>;
    }) => { root?: string } | undefined
  ): void {
    (loadViteDynamicImport as Mock).mockResolvedValue({
      resolveConfig: vi
        .fn()
        .mockImplementation(async (inlineConfig: Record<string, any>) => {
          // Emulates vite's config hook phases (pre, user, post) for the
          // root value only. An inline root replaces the authored one.
          let root = inlineConfig?.root ?? rawRoot;
          const runHook = (plugin: Record<string, any>) => {
            const hook =
              typeof plugin.config === 'function'
                ? plugin.config
                : plugin.config?.handler;
            return hook?.({ root, test });
          };
          for (const plugin of inlineConfig?.plugins ?? []) {
            if (plugin.enforce === 'pre') {
              root = runHook(plugin)?.root ?? root;
            }
          }
          root = userConfigHook?.({ root, test })?.root ?? root;
          for (const plugin of inlineConfig?.plugins ?? []) {
            if (plugin.enforce === 'post') {
              runHook(plugin);
            }
          }
          return {
            path: 'vitest.config.ts',
            config: {},
            dependencies: [],
            test,
          };
        }),
    });
  }

  async function getProjectTargets(
    configFile: string,
    options: VitestPluginOptions = {
      testTargetName: 'test',
      ciTargetName: 'test-ci',
    }
  ): Promise<Record<string, TargetConfiguration>> {
    const nodes = await createNodesFunction([configFile], options, context);
    const [, result] = nodes[0];
    return Object.values(result.projects!)[0].targets!;
  }

  async function getAtomizedTargets(configFile: string): Promise<string[]> {
    return Object.keys(await getProjectTargets(configFile))
      .filter((name) => name.startsWith('test-ci--'))
      .sort();
  }

  beforeEach(async () => {
    temp = new TempFs('vitest-plugin-glob');
    await temp.createFiles({
      'nx.json': '{}',
      'package.json': '{"name":"repo"}',
      '.gitignore': 'node_modules/\ngenerated/\n',
    });
    context = {
      nxJsonConfiguration: {
        targetDefaults: {},
        namedInputs: {
          default: ['{projectRoot}/**/*'],
          production: ['!{projectRoot}/**/*.spec.ts'],
        },
      },
      workspaceRoot: temp.tempDir,
      configFiles: [],
    };
  });

  afterEach(() => {
    temp.cleanup();
    vi.clearAllMocks();
  });

  describe('setup file inputs', () => {
    it('should declare a setup file outside the project root, and its tsconfig', async () => {
      await temp.createFiles({
        'libs/lib1/vitest.config.ts': '',
        'libs/lib1/package.json': '{"name":"lib1"}',
        'libs/lib1/src/a.spec.ts': '',
        'tools/vitest/setup.mts': '',
        'tools/vitest/tsconfig.json': '{"compilerOptions":{}}',
      });
      // What `root: import.meta.dirname` produces.
      mockResolvedTestConfig(
        { setupFiles: ['../../tools/vitest/setup.mts'] },
        join(temp.tempDir, 'libs/lib1')
      );

      const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

      expect(targets['test'].inputs).toContainEqual(
        '{workspaceRoot}/tools/vitest/setup.mts'
      );
      expect(targets['test'].inputs).toContainEqual({
        json: '{workspaceRoot}/tools/vitest/tsconfig.json',
        fields: ['compilerOptions'],
      });
    });

    it('should escape glob characters in a setup file path', async () => {
      await temp.createFiles({
        'libs/lib1/vitest.config.ts': '',
        'libs/lib1/package.json': '{"name":"lib1"}',
        'libs/lib1/src/a.spec.ts': '',
        'tools/(vitest)/[setup].mts': '',
        'tools/(vitest)/tsconfig.json': '{"compilerOptions":{}}',
      });
      mockResolvedTestConfig(
        { setupFiles: ['../../tools/(vitest)/[setup].mts'] },
        join(temp.tempDir, 'libs/lib1')
      );

      const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

      expect(targets['test'].inputs).toContainEqual(
        '{workspaceRoot}/tools/\\(vitest\\)/\\[setup\\].mts'
      );
      expect(targets['test'].inputs).toContainEqual({
        json: '{workspaceRoot}/tools/\\(vitest\\)/tsconfig.json',
        fields: ['compilerOptions'],
      });
    });

    it('should declare it for a config that authors no root', async () => {
      await temp.createFiles({
        'libs/lib1/vitest.config.ts': '',
        'libs/lib1/package.json': '{"name":"lib1"}',
        'libs/lib1/src/a.spec.ts': '',
        'tools/vitest/setup.mts': '',
      });
      // No `rawRoot`: vite would report its own cwd, but the task runs from
      // the project root.
      mockResolvedTestConfig({ setupFiles: ['../../tools/vitest/setup.mts'] });

      const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

      expect(targets['test'].inputs).toContainEqual(
        '{workspaceRoot}/tools/vitest/setup.mts'
      );
    });

    it("should resolve entries against the project root when cwd 'workspaceRoot' replaces an authored root", async () => {
      await temp.createFiles({
        'libs/lib1/vitest.config.ts': '',
        'libs/lib1/package.json': '{"name":"lib1"}',
        'libs/lib1/src/a.spec.ts': '',
        'libs/tools/setup.mts': '',
        'tools/setup.mts': '',
      });
      mockResolvedTestConfig({ setupFiles: ['../../tools/setup.mts'] }, 'sub');

      const targets = await getProjectTargets('libs/lib1/vitest.config.ts', {
        testTargetName: 'test',
        cwd: 'workspaceRoot',
      });

      expect(targets['test'].inputs).toContainEqual(
        '{workspaceRoot}/tools/setup.mts'
      );
      expect(targets['test'].inputs).not.toContainEqual(
        '{workspaceRoot}/libs/tools/setup.mts'
      );
    });

    it('should resolve entries against an authored root outside the project', async () => {
      await temp.createFiles({
        'libs/lib1/vitest.config.ts': '',
        'libs/lib1/package.json': '{"name":"lib1"}',
        'libs/lib1/src/a.spec.ts': '',
        'libs/shared/setup.mts': '',
      });
      // A root that is NOT the project directory: if the authored root were
      // dropped and the project root used instead, this entry would resolve to
      // a file that does not exist and nothing would be declared.
      mockResolvedTestConfig(
        { setupFiles: ['./shared/setup.mts'] },
        join(temp.tempDir, 'libs')
      );

      const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

      expect(targets['test'].inputs).toContainEqual(
        '{workspaceRoot}/libs/shared/setup.mts'
      );
    });

    it('should declare a setup file and tsconfig created after the targets were cached', async () => {
      delete process.env.NX_CACHE_PROJECT_GRAPH;
      try {
        // Unique options and config content: no other test or earlier run
        // can supply the cache entry.
        await temp.createFiles({
          'libs/lib1/vitest.config.ts': `// ${temp.tempDir}`,
          'libs/lib1/package.json': '{"name":"lib1"}',
          'libs/lib1/src/a.spec.ts': '',
        });
        mockResolvedTestConfig({
          setupFiles: ['../../tools/vitest/setup.mts'],
        });
        await getProjectTargets('libs/lib1/vitest.config.ts', {
          testTargetName: 'cached-test',
        });
        await temp.createFiles({
          'tools/vitest/setup.mts': '',
          'tools/vitest/tsconfig.json': '{"compilerOptions":{}}',
        });

        const targets = await getProjectTargets('libs/lib1/vitest.config.ts', {
          testTargetName: 'cached-test',
        });

        expect(
          (await loadViteDynamicImport()).resolveConfig
        ).toHaveBeenCalledTimes(1);
        expect(targets['cached-test'].inputs).toContainEqual(
          '{workspaceRoot}/tools/vitest/setup.mts'
        );
        expect(targets['cached-test'].inputs).toContainEqual({
          json: '{workspaceRoot}/tools/vitest/tsconfig.json',
          fields: ['compilerOptions'],
        });
      } finally {
        process.env.NX_CACHE_PROJECT_GRAPH = 'false';
      }
    });

    it('should carry the setup file input into the atomized targets', async () => {
      await temp.createFiles({
        'libs/lib1/vitest.config.ts': '',
        'libs/lib1/package.json': '{"name":"lib1"}',
        'libs/lib1/src/a.spec.ts': '',
        'tools/vitest/setup.mts': '',
      });
      mockResolvedTestConfig({ setupFiles: ['../../tools/vitest/setup.mts'] });

      const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

      expect(targets['test-ci--src/a.spec.ts'].inputs).toContainEqual(
        '{workspaceRoot}/tools/vitest/setup.mts'
      );
    });
  });

  it('should scope the atomized target of a test file to the projects its @nx-depends-on directive names', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/feature.spec.ts':
        '// @nx-depends-on: feature, feature-utils\nimport { x } from "feature";\n',
      'libs/lib1/src/unit.spec.ts': '',
      'tools/vitest/setup.mts': '',
    });
    mockResolvedTestConfig({ setupFiles: ['../../tools/vitest/setup.mts'] });

    const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

    const scoped = targets['test-ci--src/feature.spec.ts'];
    expect(scoped.inputs).toEqual([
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
      { externalDependencies: ['vitest'] },
      { env: 'CI' },
      { dependentTasksOutputFiles: '**/*.js', transitive: true },
      '{workspaceRoot}/tools/vitest/setup.mts',
    ]);
    expect(scoped.metadata.testFileDirectives).toEqual({
      file: 'libs/lib1/src/feature.spec.ts',
    });
    expect(targets['test-ci--src/unit.spec.ts'].inputs).toEqual(
      targets['test'].inputs
    );
  });

  it.each(['libs/lib1', '.'])(
    'should ignore @nx-depends-on in a test file outside the file index (project root %s)',
    async (projectRoot) => {
      const directive = '// @nx-depends-on: feature\n';
      await temp.createFiles({
        [join(projectRoot, 'vitest.config.ts')]: '',
        [join(projectRoot, 'project.json')]: '{"name":"lib1"}',
        [join(projectRoot, 'src/indexed.spec.ts')]: directive,
        // `generated/` is gitignored at the workspace root.
        [join(projectRoot, 'generated/ignored.spec.ts')]: directive,
      });
      mockResolvedTestConfig({});
      (createVitest as Mock).mockImplementationOnce(() => ({
        getRelevantTestSpecifications: vi.fn().mockResolvedValue(
          ['generated/ignored.spec.ts', 'src/indexed.spec.ts'].map((file) => ({
            moduleId: join(temp.tempDir, projectRoot, file),
          }))
        ),
      }));
      // Plugin workers run from the workspace root.
      const originalCwd = process.cwd();
      process.chdir(temp.tempDir);

      try {
        const targets = await getProjectTargets(
          join(projectRoot, 'vitest.config.ts'),
          {
            testTargetName: 'test',
            ciTargetName: 'test-ci',
            discoverTestFiles: 'vitest',
          }
        );

        expect(targets['test-ci--src/indexed.spec.ts'].inputs).toContainEqual({
          input: 'production',
          projects: ['feature'],
          always: true,
        });
        const ignored = targets['test-ci--generated/ignored.spec.ts'];
        expect(ignored.inputs).toEqual(targets['test'].inputs);
        expect(ignored.metadata.testFileDirectives).toBeUndefined();
      } finally {
        process.chdir(originalCwd);
      }
    }
  );

  it('should discover spec files matching the Vitest extglob default include', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.spec.ts': '',
      'libs/lib1/src/b.test.tsx': '',
      'libs/lib1/src/deep/nested/c.spec.mts': '',
      'libs/lib1/src/helper.ts': '',
    });
    mockResolvedTestConfig({});

    await expect(
      getAtomizedTargets('libs/lib1/vitest.config.ts')
    ).resolves.toEqual([
      'test-ci--src/a.spec.ts',
      'test-ci--src/b.test.tsx',
      'test-ci--src/deep/nested/c.spec.mts',
    ]);
  });

  it('should scope discovery to the project root', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.spec.ts': '',
      'libs/lib2/vitest.config.ts': '',
      'libs/lib2/package.json': '{"name":"lib2"}',
      'libs/lib2/src/other.spec.ts': '',
    });
    mockResolvedTestConfig({});

    await expect(
      getAtomizedTargets('libs/lib1/vitest.config.ts')
    ).resolves.toEqual(['test-ci--src/a.spec.ts']);
  });

  it('should drop files an include pattern reaches outside the project root', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.spec.ts': '',
      'libs/lib2/package.json': '{"name":"lib2"}',
      'libs/lib2/src/other.spec.ts': '',
    });
    // An escaping pattern resolves to a real workspace path (`libs/lib2/**`),
    // so the glob matches lib2's spec; only the project-root filter drops it.
    mockResolvedTestConfig({
      include: ['src/**/*.spec.ts', '../lib2/**/*.spec.ts'],
    });

    await expect(
      getAtomizedTargets('libs/lib1/vitest.config.ts')
    ).resolves.toEqual(['test-ci--src/a.spec.ts']);
  });

  it('should honor config include/exclude, with `**` matching zero segments', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      // `custom/**/*.spec.ts` must match a file directly in `custom` and
      // `**/skip/**` must exclude a directory directly under the project root
      // both require `**` to match zero path segments, like Vitest's glob.
      'libs/lib1/custom/a.spec.ts': '',
      'libs/lib1/custom/deep/b.spec.ts': '',
      'libs/lib1/custom/skip/c.spec.ts': '',
      'libs/lib1/skip/d.spec.ts': '',
      'libs/lib1/src/not-included.spec.ts': '',
    });
    mockResolvedTestConfig({
      include: ['custom/**/*.spec.ts', 'skip/**/*.spec.ts'],
      exclude: ['**/skip/**'],
    });

    await expect(
      getAtomizedTargets('libs/lib1/vitest.config.ts')
    ).resolves.toEqual([
      'test-ci--custom/a.spec.ts',
      'test-ci--custom/deep/b.spec.ts',
    ]);
  });

  it('should keep only in-source candidates containing the vitest marker', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/with-tests.ts':
        'export const x = 1;\nif (import.meta.vitest) { /* in-source test */ }\n',
      'libs/lib1/src/plain.ts': 'export const y = 2;\n',
    });
    mockResolvedTestConfig({ includeSource: ['src/**/*.ts'] });

    await expect(
      getAtomizedTargets('libs/lib1/vitest.config.ts')
    ).resolves.toEqual(['test-ci--src/with-tests.ts']);
  });

  it('should not discover ignored files (discovery follows the workspace file index)', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.spec.ts': '',
      // `generated/` is gitignored at the workspace root; Vitest itself would
      // run this file, but files ignored by git are not candidates here.
      'libs/lib1/generated/gen.spec.ts': '',
      'libs/lib1/node_modules/dep/d.spec.ts': '',
    });
    mockResolvedTestConfig({});

    await expect(
      getAtomizedTargets('libs/lib1/vitest.config.ts')
    ).resolves.toEqual(['test-ci--src/a.spec.ts']);
  });

  it('should discover tests for a workspace-root project', async () => {
    await temp.createFiles({
      'vitest.config.ts': '',
      'src/root.spec.ts': '',
    });
    mockResolvedTestConfig({});

    await expect(getAtomizedTargets('vitest.config.ts')).resolves.toEqual([
      'test-ci--src/root.spec.ts',
    ]);
  });

  it('should discover a workspace-root project using the generated multi-brace include', async () => {
    await temp.createFiles({
      'vitest.config.ts': '',
      'src/a.spec.ts': '',
      'tests/b.test.tsx': '',
      'src/helper.ts': '',
    });
    // The vite/vitest generators write this include; for a root project it
    // reaches the workspace glob unprefixed, so it starts with `{`, ends with
    // `}`, and spans three brace groups.
    mockResolvedTestConfig({
      include: ['{src,tests}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
    });

    await expect(getAtomizedTargets('vitest.config.ts')).resolves.toEqual([
      'test-ci--src/a.spec.ts',
      'test-ci--tests/b.test.tsx',
    ]);
  });

  it('should honor a negated include pattern', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.spec.ts': '',
      'libs/lib1/src/b.slow.spec.ts': '',
    });
    mockResolvedTestConfig({
      include: ['**/*.spec.ts', '!**/*.slow.spec.ts'],
    });

    await expect(
      getAtomizedTargets('libs/lib1/vitest.config.ts')
    ).resolves.toEqual(['test-ci--src/a.spec.ts']);
  });

  it('should ignore a negated exclude pattern, as Vitest does', async () => {
    await temp.createFiles({
      'vitest.config.ts': '',
      'src/a.spec.ts': '',
      'src/b.spec.ts': '',
    });
    // Vitest drops a negated `exclude` entry. A root project hands its patterns
    // to the workspace glob unprefixed, where forwarding one would flip the
    // exclude set into an allowlist and leave only `a.spec.ts`.
    mockResolvedTestConfig({ exclude: ['!src/a.spec.ts'] });

    await expect(getAtomizedTargets('vitest.config.ts')).resolves.toEqual([
      'test-ci--src/a.spec.ts',
      'test-ci--src/b.spec.ts',
    ]);
  });

  it('should enumerate from test.dir instead of the project root', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.spec.ts': '',
      'libs/lib1/tests/b.spec.ts': '',
    });
    mockResolvedTestConfig({ dir: 'tests' });

    await expect(
      getAtomizedTargets('libs/lib1/vitest.config.ts')
    ).resolves.toEqual(['test-ci--tests/b.spec.ts']);
  });

  it('should anchor a root-relative exclude to the project root', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.spec.ts': '',
      // `skip/**` must exclude only this project's `skip/`. Without anchoring it
      // to the project root, the workspace glob reads it at the workspace root
      // and never matches `libs/lib1/skip/**`, so the file leaks back in.
      'libs/lib1/skip/b.spec.ts': '',
    });
    mockResolvedTestConfig({
      include: ['**/*.spec.ts'],
      exclude: ['skip/**'],
    });

    await expect(
      getAtomizedTargets('libs/lib1/vitest.config.ts')
    ).resolves.toEqual(['test-ci--src/a.spec.ts']);
  });

  it('should produce no targets when every include pattern is negated', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.spec.ts': '',
      'libs/lib1/src/b.slow.spec.ts': '',
    });
    // An all-negated include has no positive entry. Vitest enumerates nothing;
    // the workspace glob would otherwise invert this to "match every file".
    mockResolvedTestConfig({ include: ['!**/*.slow.spec.ts'] });

    await expect(
      getAtomizedTargets('libs/lib1/vitest.config.ts')
    ).resolves.toEqual([]);
  });

  it('should produce no targets when the include set is empty', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.spec.ts': '',
    });
    mockResolvedTestConfig({ include: [] });

    await expect(
      getAtomizedTargets('libs/lib1/vitest.config.ts')
    ).resolves.toEqual([]);
  });

  it('should give each atomized target its own coverage directory', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.spec.ts': '',
      'libs/lib1/src/b.spec.ts': '',
    });
    mockResolvedTestConfig({});

    const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

    expect(targets['test-ci--src/a.spec.ts'].command).toBe(
      `vitest run src/a.spec.ts --coverage.reportsDirectory=coverage/src/a.spec.ts`
    );
    expect(targets['test-ci--src/a.spec.ts'].outputs).toEqual([
      `{projectRoot}/coverage/src/a.spec.ts`,
    ]);
    expect(targets['test-ci--src/b.spec.ts'].outputs).toEqual([
      `{projectRoot}/coverage/src/b.spec.ts`,
    ]);
  });

  it('should keep atomized coverage directories disjoint for paths a flattening scheme would collide', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.b.spec.ts': '',
      'libs/lib1/src/a/b.spec.ts': '',
    });
    mockResolvedTestConfig({});

    const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

    expect(targets['test-ci--src/a.b.spec.ts'].outputs).toEqual([
      `{projectRoot}/coverage/src/a.b.spec.ts`,
    ]);
    expect(targets['test-ci--src/a/b.spec.ts'].outputs).toEqual([
      `{projectRoot}/coverage/src/a/b.spec.ts`,
    ]);
  });

  it('should keep atomized coverage directory components within filesystem limits for multibyte paths', async () => {
    // Each emoji directory is 240 UTF-8 bytes; flattened into one component
    // they exceed the common 255-byte limit.
    const emojiDir = '🙂'.repeat(60);
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      [`libs/lib1/${emojiDir}/${emojiDir}/a.spec.ts`]: '',
    });
    mockResolvedTestConfig({});

    const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

    const atomOutputs = Object.entries(targets)
      .filter(([name]) => name.startsWith('test-ci--'))
      .flatMap(([, target]) => target.outputs!);
    expect(atomOutputs).toEqual([
      `{projectRoot}/coverage/${emojiDir}/${emojiDir}/a.spec.ts`,
    ]);
    for (const component of atomOutputs[0].split('/')) {
      expect(Buffer.byteLength(component, 'utf8')).toBeLessThanOrEqual(255);
    }
  });

  it('should handle an absolute configured reportsDirectory', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.spec.ts': '',
    });
    mockResolvedTestConfig({
      coverage: { reportsDirectory: `${temp.tempDir}/coverage-abs` },
    });

    const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

    // Join with node:path so the expected absolute command holds on Windows,
    // where the backslashes also get the argument quoted.
    const absoluteDirectory = join(
      temp.tempDir,
      'coverage-abs',
      'libs/lib1/src/a.spec.ts'
    );
    expect(targets['test-ci--src/a.spec.ts'].command).toBe(
      `vitest run src/a.spec.ts --coverage.reportsDirectory=${
        process.platform === 'win32'
          ? `"${absoluteDirectory}"`
          : absoluteDirectory
      }`
    );
    expect(targets['test-ci--src/a.spec.ts'].outputs).toEqual([
      `{workspaceRoot}/coverage-abs/libs/lib1/src/a.spec.ts`,
    ]);
  });

  it('should resolve a relative reportsDirectory against an explicitly configured absolute vitest root', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/test-root/src/a.spec.ts': '',
    });
    mockResolvedTestConfig({}, `${temp.tempDir}/libs/lib1/test-root`);

    const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

    // A relative reportsDirectory resolves against Vitest's root.
    expect(targets['test-ci--test-root/src/a.spec.ts'].command).toBe(
      `vitest run test-root/src/a.spec.ts --coverage.reportsDirectory=coverage/test-root/src/a.spec.ts`
    );
    expect(targets['test-ci--test-root/src/a.spec.ts'].outputs).toEqual([
      `{projectRoot}/test-root/coverage/test-root/src/a.spec.ts`,
    ]);
  });

  it('should resolve a relative vitest root against the project root', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/test-root/src/a.spec.ts': '',
    });
    mockResolvedTestConfig({}, './test-root');

    const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

    // A relative Vitest root resolves against the atom cwd, the project root.
    expect(targets['test-ci--test-root/src/a.spec.ts'].command).toBe(
      `vitest run test-root/src/a.spec.ts --coverage.reportsDirectory=coverage/test-root/src/a.spec.ts`
    );
    expect(targets['test-ci--test-root/src/a.spec.ts'].outputs).toEqual([
      `{projectRoot}/test-root/coverage/test-root/src/a.spec.ts`,
    ]);
  });

  it('should promote test.root over the vite root when computing the coverage base', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/test-root/src/a.spec.ts': '',
    });
    mockResolvedTestConfig({ root: './test-root' }, './other-root');

    const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

    expect(targets['test-ci--test-root/src/a.spec.ts'].command).toBe(
      `vitest run test-root/src/a.spec.ts --coverage.reportsDirectory=coverage/test-root/src/a.spec.ts`
    );
    expect(targets['test-ci--test-root/src/a.spec.ts'].outputs).toEqual([
      `{projectRoot}/test-root/coverage/test-root/src/a.spec.ts`,
    ]);
  });

  it('should let a user config hook override the promoted test.root as vitest does', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/hook-root/src/a.spec.ts': '',
    });
    // Vitest promotes test.root before user hooks, so a user root override wins.
    mockResolvedTestConfig({ root: './test-root' }, undefined, () => ({
      root: './hook-root',
    }));

    const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

    expect(targets['test-ci--hook-root/src/a.spec.ts'].command).toBe(
      `vitest run hook-root/src/a.spec.ts --coverage.reportsDirectory=coverage/hook-root/src/a.spec.ts`
    );
    expect(targets['test-ci--hook-root/src/a.spec.ts'].outputs).toEqual([
      `{projectRoot}/hook-root/coverage/hook-root/src/a.spec.ts`,
    ]);
  });

  it('should treat a reportsDirectory name starting with dots as inside the project', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.spec.ts': '',
    });
    mockResolvedTestConfig({
      coverage: { reportsDirectory: '..coverage' },
    });

    const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

    expect(targets['test-ci--src/a.spec.ts'].command).toBe(
      `vitest run src/a.spec.ts --coverage.reportsDirectory=..coverage/src/a.spec.ts`
    );
    expect(targets['test-ci--src/a.spec.ts'].outputs).toEqual([
      `{projectRoot}/..coverage/src/a.spec.ts`,
    ]);
  });

  it('should not prefix the project root when the configured reportsDirectory already ends with it', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.spec.ts': '',
    });
    mockResolvedTestConfig({
      coverage: { reportsDirectory: '../../coverage/libs/lib1' },
    });

    const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

    expect(targets['test-ci--src/a.spec.ts'].command).toBe(
      `vitest run src/a.spec.ts --coverage.reportsDirectory=../../coverage/libs/lib1/src/a.spec.ts`
    );
    expect(targets['test-ci--src/a.spec.ts'].outputs).toEqual([
      `{workspaceRoot}/coverage/libs/lib1/src/a.spec.ts`,
    ]);
  });

  it('should prefix the project root when the reportsDirectory is outside the project and does not identify it', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.spec.ts': '',
    });
    mockResolvedTestConfig({
      coverage: { reportsDirectory: '../../reports' },
    });

    const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

    expect(targets['test-ci--src/a.spec.ts'].command).toBe(
      `vitest run src/a.spec.ts --coverage.reportsDirectory=../../reports/libs/lib1/src/a.spec.ts`
    );
    expect(targets['test-ci--src/a.spec.ts'].outputs).toEqual([
      `{workspaceRoot}/reports/libs/lib1/src/a.spec.ts`,
    ]);
  });

  it.each(['.', './'])(
    'should not redirect coverage for the reportsDirectory `%s`, which resolves to the vitest root',
    async (reportsDirectory) => {
      await temp.createFiles({
        'libs/lib1/vitest.config.ts': '',
        'libs/lib1/package.json': '{"name":"lib1"}',
        'libs/lib1/src/a.spec.ts': '',
      });
      mockResolvedTestConfig({ coverage: { reportsDirectory } });

      const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

      // Redirecting would point the atom at its own spec file, which Vitest's
      // coverage cleanup deletes. Vitest rejects the directory instead.
      expect(targets['test-ci--src/a.spec.ts'].command).toBe(
        'vitest run src/a.spec.ts'
      );
      expect(targets['test-ci--src/a.spec.ts'].cache).toBe(true);
      expect(targets['test-ci--src/a.spec.ts'].outputs).toEqual([]);
      expect(targets['test-ci'].outputs).toEqual([]);
    }
  );

  it('should not redirect coverage for a reportsDirectory that resolves to the atom cwd', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/test-root/src/a.spec.ts': '',
    });
    // Vitest also rejects its cwd. The base resolves from the configured root
    // back to the project root, which is the atom cwd.
    mockResolvedTestConfig(
      { coverage: { reportsDirectory: '..' } },
      './test-root'
    );

    const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

    expect(targets['test-ci--test-root/src/a.spec.ts'].command).toBe(
      'vitest run test-root/src/a.spec.ts'
    );
    expect(targets['test-ci--test-root/src/a.spec.ts'].outputs).toEqual([]);
    expect(targets['test-ci'].outputs).toEqual([]);
  });

  it('should quote a coverage directory containing shell metacharacters', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.spec.ts': '',
    });
    mockResolvedTestConfig({ coverage: { reportsDirectory: '$HOME/cov' } });

    const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

    // cmd.exe has no literal-preserving quote, so Windows keeps double quotes.
    expect(targets['test-ci--src/a.spec.ts'].command).toBe(
      process.platform === 'win32'
        ? `vitest run src/a.spec.ts --coverage.reportsDirectory="$HOME/cov/src/a.spec.ts"`
        : `vitest run src/a.spec.ts --coverage.reportsDirectory='$HOME/cov/src/a.spec.ts'`
    );
    expect(targets['test-ci--src/a.spec.ts'].outputs).toEqual([
      `{projectRoot}/$HOME/cov/src/a.spec.ts`,
    ]);
  });

  it('should quote a spec path containing shell metacharacters', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a b.spec.ts': '',
    });
    mockResolvedTestConfig({});

    const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

    expect(targets['test-ci--src/a b.spec.ts'].command).toBe(
      process.platform === 'win32'
        ? `vitest run "src/a b.spec.ts" --coverage.reportsDirectory="coverage/src/a b.spec.ts"`
        : `vitest run 'src/a b.spec.ts' --coverage.reportsDirectory='coverage/src/a b.spec.ts'`
    );
  });

  it('should declare exactly the atom coverage directories on the ci parent', async () => {
    await temp.createFiles({
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.spec.ts': '',
      'libs/lib1/src/b.spec.ts': '',
    });
    mockResolvedTestConfig({
      coverage: { reportsDirectory: '../../reports' },
    });

    const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

    expect(targets['test-ci'].cache).toBe(true);
    expect(targets['test-ci'].outputs).toEqual([
      `{workspaceRoot}/reports/libs/lib1/src/a.spec.ts`,
      `{workspaceRoot}/reports/libs/lib1/src/b.spec.ts`,
    ]);
  });

  it('should keep a workspace-root project ci parent off the shared coverage directory a nested project writes under', async () => {
    await temp.createFiles({
      'vitest.config.ts': '',
      'src/root.spec.ts': '',
      'libs/lib1/vitest.config.ts': '',
      'libs/lib1/package.json': '{"name":"lib1"}',
      'libs/lib1/src/a.spec.ts': '',
    });
    mockResolvedTestConfig({ include: ['src/**/*.spec.ts'] });

    const targets = await getProjectTargets('vitest.config.ts');

    // The nested project's atoms write under `coverage/libs/lib1/`; a parent
    // output of `{projectRoot}/coverage` would restore over them.
    expect(targets['test-ci'].outputs).toEqual([
      `{projectRoot}/coverage/src/root.spec.ts`,
    ]);
  });

  describe("cwd: 'workspaceRoot'", () => {
    const workspaceRootOptions: VitestPluginOptions = {
      testTargetName: 'test',
      ciTargetName: 'test-ci',
      cwd: 'workspaceRoot',
    };

    it('should run a nested project from the workspace root with --root', async () => {
      await temp.createFiles({
        'libs/lib1/vitest.config.ts': '',
        'libs/lib1/package.json': '{"name":"lib1"}',
        'libs/lib1/src/a.spec.ts': '',
      });
      mockResolvedTestConfig({}, join(temp.tempDir, 'libs/lib1'));

      const projectRootTargets = await getProjectTargets(
        'libs/lib1/vitest.config.ts'
      );
      const targets = await getProjectTargets(
        'libs/lib1/vitest.config.ts',
        workspaceRootOptions
      );

      expect(targets.test.command).toBe('vitest --root libs/lib1');
      expect(targets.test.options.cwd).toBe('.');
      expect(targets['test-ci--src/a.spec.ts'].command).toBe(
        'vitest run --root libs/lib1 libs/lib1/src/a.spec.ts --coverage.reportsDirectory=coverage/src/a.spec.ts'
      );
      expect(targets['test-ci--src/a.spec.ts'].options.cwd).toBe('.');
      for (const name of ['test', 'test-ci', 'test-ci--src/a.spec.ts']) {
        expect(targets[name].inputs).toEqual(projectRootTargets[name].inputs);
        expect(targets[name].outputs).toEqual(projectRootTargets[name].outputs);
      }
    });

    it('should leave a workspace-root project unchanged', async () => {
      await temp.createFiles({
        'vitest.config.ts': '',
        'src/root.spec.ts': '',
      });
      mockResolvedTestConfig({});

      const projectRootTargets = await getProjectTargets('vitest.config.ts');
      const targets = await getProjectTargets(
        'vitest.config.ts',
        workspaceRootOptions
      );

      expect(targets.test.command).toBe('vitest');
      expect(targets['test-ci--src/root.spec.ts'].command).toBe(
        'vitest run src/root.spec.ts --coverage.reportsDirectory=coverage/src/root.spec.ts'
      );
      expect(targets).toEqual(projectRootTargets);
    });

    it('should map coverage from the project root when --root replaces an authored root', async () => {
      await temp.createFiles({
        'libs/lib1/vitest.config.ts': '',
        'libs/lib1/package.json': '{"name":"lib1"}',
        'libs/lib1/src/a.spec.ts': '',
      });
      mockResolvedTestConfig({}, './test-root');

      const targets = await getProjectTargets(
        'libs/lib1/vitest.config.ts',
        workspaceRootOptions
      );

      expect(targets['test-ci--src/a.spec.ts'].outputs).toEqual([
        `{projectRoot}/coverage/src/a.spec.ts`,
      ]);
    });

    it('should resolve a relative test.root against the workspace root', async () => {
      await temp.createFiles({
        'libs/lib1/vitest.config.ts': '',
        'libs/lib1/package.json': '{"name":"lib1"}',
        'libs/lib1/test-root/src/a.spec.ts': '',
      });
      mockResolvedTestConfig({ root: 'libs/lib1/test-root' });

      const targets = await getProjectTargets(
        'libs/lib1/vitest.config.ts',
        workspaceRootOptions
      );

      expect(targets['test-ci--test-root/src/a.spec.ts'].command).toBe(
        'vitest run --root libs/lib1 libs/lib1/test-root/src/a.spec.ts --coverage.reportsDirectory=coverage/test-root/src/a.spec.ts'
      );
      expect(targets['test-ci--test-root/src/a.spec.ts'].outputs).toEqual([
        `{projectRoot}/test-root/coverage/test-root/src/a.spec.ts`,
      ]);
    });

    it('should enumerate from a test.dir relative to the workspace root', async () => {
      await temp.createFiles({
        'libs/lib1/vitest.config.ts': '',
        'libs/lib1/package.json': '{"name":"lib1"}',
        'libs/lib1/src/a.spec.ts': '',
        'libs/lib1/tests/b.spec.ts': '',
      });
      mockResolvedTestConfig({ dir: 'libs/lib1/tests' });

      const targets = await getProjectTargets(
        'libs/lib1/vitest.config.ts',
        workspaceRootOptions
      );

      expect(
        Object.keys(targets).filter((name) => name.startsWith('test-ci--'))
      ).toEqual(['test-ci--tests/b.spec.ts']);
      expect(targets['test-ci--tests/b.spec.ts'].command).toBe(
        'vitest run --root libs/lib1 libs/lib1/tests/b.spec.ts --coverage.reportsDirectory=coverage/tests/b.spec.ts'
      );
    });

    it('should not redirect coverage for a reportsDirectory that resolves to the project root under test.root', async () => {
      await temp.createFiles({
        'libs/lib1/vitest.config.ts': '',
        'libs/lib1/package.json': '{"name":"lib1"}',
        'libs/lib1/test-root/src/a.spec.ts': '',
      });
      mockResolvedTestConfig({
        root: 'libs/lib1/test-root',
        coverage: { reportsDirectory: '..' },
      });

      const targets = await getProjectTargets(
        'libs/lib1/vitest.config.ts',
        workspaceRootOptions
      );

      expect(targets['test-ci--test-root/src/a.spec.ts'].command).toBe(
        'vitest run --root libs/lib1 libs/lib1/test-root/src/a.spec.ts'
      );
    });

    it('should not redirect coverage for a reportsDirectory that resolves to the workspace root', async () => {
      await temp.createFiles({
        'libs/lib1/vitest.config.ts': '',
        'libs/lib1/package.json': '{"name":"lib1"}',
        'libs/lib1/src/a.spec.ts': '',
      });
      mockResolvedTestConfig({ coverage: { reportsDirectory: '../..' } });

      const targets = await getProjectTargets(
        'libs/lib1/vitest.config.ts',
        workspaceRootOptions
      );

      expect(targets['test-ci--src/a.spec.ts'].command).toBe(
        'vitest run --root libs/lib1 libs/lib1/src/a.spec.ts'
      );
    });
  });

  it.each([
    ['relative', () => '../../../reports'],
    ['absolute', () => join(temp.tempDir, '..', 'reports')],
  ])(
    'should not cache atoms or the ci parent for a %s reportsDirectory outside the workspace',
    async (_, reportsDirectory) => {
      await temp.createFiles({
        'libs/lib1/vitest.config.ts': '',
        'libs/lib1/package.json': '{"name":"lib1"}',
        'libs/lib1/src/a.spec.ts': '',
      });
      mockResolvedTestConfig({
        coverage: { reportsDirectory: reportsDirectory() },
      });

      const targets = await getProjectTargets('libs/lib1/vitest.config.ts');

      expect(targets['test-ci--src/a.spec.ts'].command).toContain(
        '--coverage.reportsDirectory='
      );
      expect(targets['test-ci--src/a.spec.ts'].cache).toBe(false);
      expect(targets['test-ci--src/a.spec.ts'].outputs).toEqual([]);
      expect(targets['test-ci'].cache).toBe(false);
      expect(targets['test-ci'].outputs).toEqual([]);
    }
  );
});
