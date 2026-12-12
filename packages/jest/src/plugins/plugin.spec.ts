import {
  AggregateCreateNodesError,
  CreateNodesContext,
} from '@nx/devkit/graph-plugins';
import { resetWorkspaceContext } from '@nx/devkit/internals/workspace';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { spawnSync } from 'child_process';
import { readdirSync, realpathSync, symlinkSync } from 'fs';
import { join, resolve } from 'path';
import { minimatch } from 'minimatch';
import { createNodesV2 } from './plugin';

jest.mock('nx/src/utils/cache-directory', () => ({
  ...jest.requireActual('nx/src/utils/cache-directory'),
  workspaceDataDirectory: 'tmp/project-graph-cache',
}));

// jest-config sets rootDir on the config object it reads, so each test needs
// its own
const suffixConfig = () => ({
  testMatch: ['**/*.spec.*'],
  moduleFileExtensions: ['js', 'test.ts'],
});
const suffixSpecs = {
  'proj/src/keep.spec.js': '',
  'proj/src/unit.spec.JS': '',
  'proj/src/flow.spec.test.ts': '',
};
// jest-haste-map's native find crawler, used where its find probe succeeds,
// matches extensions as case-insensitive suffixes
const nativeFindSpecs =
  spawnSync(
    'find',
    ['.', '-type', 'f', '(', '-iname', '*.ts', '-o', '-iname', '*.js', ')'],
    { cwd: __dirname, stdio: 'ignore' }
  ).status === 0
    ? ['src/flow.spec.test.ts', 'src/keep.spec.js', 'src/unit.spec.JS']
    : ['src/keep.spec.js'];

describe.each([true, false])('@nx/jest/plugin', (disableJestRuntime) => {
  let createNodesFunction = createNodesV2[1];
  let context: CreateNodesContext;
  let tempFs: TempFs;
  let cwd: string;

  beforeEach(async () => {
    tempFs = new TempFs('test');
    cwd = process.cwd();
    process.chdir(tempFs.tempDir);
    context = {
      nxJsonConfiguration: {
        namedInputs: {
          default: ['{projectRoot}/**/*'],
          production: ['!{projectRoot}/**/*.spec.ts'],
        },
      },
      workspaceRoot: tempFs.tempDir,
    };

    await tempFs.createFiles({
      'package-lock.json': '{}',
      'proj/jest.config.js': `module.exports = {}`,
      'proj/src/unit.spec.ts': '',
      'proj/src/ignore.spec.ts': '',
      'proj/project.json': '{}',
    });
  });

  afterEach(() => {
    jest.resetModules();
    process.chdir(cwd);
    tempFs.cleanup();
  });

  it('should create nodes based on jest.config.ts', async () => {
    mockJestConfig(
      {
        coverageDirectory: '../coverage',
      },
      context
    );
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      {
        targetName: 'test',
        disableJestRuntime,
      },
      context
    );

    expect(results).toMatchInlineSnapshot(`
      [
        [
          "proj/jest.config.js",
          {
            "projects": {
              "proj": {
                "metadata": undefined,
                "root": "proj",
                "targets": {
                  "test": {
                    "cache": true,
                    "command": "jest",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "jest",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run Jest Tests",
                      "help": {
                        "command": "npx jest --help",
                        "example": {
                          "options": {
                            "coverage": true,
                          },
                        },
                      },
                      "technologies": [
                        "jest",
                      ],
                    },
                    "options": {
                      "cwd": "proj",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"moduleResolution":"node10","module":"commonjs","customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{workspaceRoot}/coverage",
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

  it('should report a config that fails to load against its own file and infer the others', async () => {
    mockJestConfig({}, context);
    await tempFs.createFiles({
      'broken/jest.config.js': `throw new Error('cannot load preset');`,
      'broken/project.json': '{}',
    });

    let error: unknown;
    try {
      await createNodesFunction(
        ['proj/jest.config.js', 'broken/jest.config.js'],
        { targetName: 'test', disableJestRuntime },
        context
      );
    } catch (e) {
      error = e;
    }

    expect(error).toBeInstanceOf(AggregateCreateNodesError);
    if (!(error instanceof AggregateCreateNodesError)) {
      throw error;
    }
    expect(error.errors.map(([file, e]) => [file, e.message])).toEqual([
      ['broken/jest.config.js', 'cannot load preset'],
    ]);
    expect(error.partialResults.map(([file]) => file)).toEqual([
      'proj/jest.config.js',
    ]);
  });

  it('should create test-ci targets based on jest.config.ts', async () => {
    mockJestConfig(
      {
        coverageDirectory: '../coverage',
        testMatch: ['**/*.spec.ts'],
        testPathIgnorePatterns: ['ignore.spec.ts'],
      },
      context
    );
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      {
        targetName: 'test',
        ciTargetName: 'test-ci',
        disableJestRuntime,
      },
      context
    );

    expect(results).toMatchInlineSnapshot(`
      [
        [
          "proj/jest.config.js",
          {
            "projects": {
              "proj": {
                "metadata": {
                  "targetGroups": {
                    "TEST (CI)": [
                      "test-ci",
                      "test-ci--src/unit.spec.ts",
                    ],
                  },
                },
                "root": "proj",
                "targets": {
                  "test": {
                    "cache": true,
                    "command": "jest",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "jest",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run Jest Tests",
                      "help": {
                        "command": "npx jest --help",
                        "example": {
                          "options": {
                            "coverage": true,
                          },
                        },
                      },
                      "technologies": [
                        "jest",
                      ],
                    },
                    "options": {
                      "cwd": "proj",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"moduleResolution":"node10","module":"commonjs","customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{workspaceRoot}/coverage",
                    ],
                  },
                  "test-ci": {
                    "cache": true,
                    "dependsOn": [
                      {
                        "options": "forward",
                        "params": "forward",
                        "target": "test-ci--src/unit.spec.ts",
                      },
                    ],
                    "executor": "nx:noop",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "jest",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run Jest Tests in CI",
                      "help": {
                        "command": "npx jest --help",
                        "example": {
                          "options": {
                            "coverage": true,
                          },
                        },
                      },
                      "nonAtomizedTarget": "test",
                      "technologies": [
                        "jest",
                      ],
                    },
                    "outputs": [
                      "{workspaceRoot}/coverage",
                    ],
                  },
                  "test-ci--src/unit.spec.ts": {
                    "cache": true,
                    "command": "jest --runTestsByPath src/unit.spec.ts",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "jest",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run Jest Tests in src/unit.spec.ts",
                      "help": {
                        "command": "npx jest --help",
                        "example": {
                          "options": {
                            "coverage": true,
                          },
                        },
                      },
                      "technologies": [
                        "jest",
                      ],
                      "testFileDirectives": {
                        "file": "proj/src/unit.spec.ts",
                      },
                    },
                    "options": {
                      "cwd": "proj",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"moduleResolution":"node10","module":"commonjs","customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{workspaceRoot}/coverage",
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

  it('should sort atomized test target names regardless of test discovery order', async () => {
    // Cover both branches via the parameterized describe.each:
    //  - disableJestRuntime=true: discovery via globWithWorkspaceContext (Rust
    //    glob, already sorted).
    //  - disableJestRuntime=false: discovery via jest.SearchSource which walks
    //    through jest-haste-map's parallel workers; ordering is not guaranteed.
    // Create spec files in non-alphabetic creation order to surface any
    // creation-time-vs-name ordering quirks in the discovery layer.
    mockJestConfig(
      {
        testMatch: ['**/*.spec.ts'],
        testPathIgnorePatterns: ['ignore.spec.ts'],
      },
      context
    );
    await tempFs.createFiles({
      'proj/src/c.spec.ts': '',
      'proj/src/a.spec.ts': '',
      'proj/src/b.spec.ts': '',
    });

    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', ciTargetName: 'test-ci', disableJestRuntime },
      context
    );

    const targets = results[0][1].projects!['proj'].targets!;
    const atomizedTargetNames = Object.keys(targets).filter((name) =>
      name.startsWith('test-ci--')
    );
    expect(atomizedTargetNames).toEqual([
      'test-ci--src/a.spec.ts',
      'test-ci--src/b.spec.ts',
      'test-ci--src/c.spec.ts',
      'test-ci--src/unit.spec.ts',
    ]);

    // dependsOn and target group ordering must match insertion order so that
    // `nx graph`, CI workflow generators, and snapshots stay reproducible.
    const dependsOnTargets = (
      targets['test-ci'].dependsOn as Array<{ target: string }>
    ).map((d) => d.target);
    expect(dependsOnTargets).toEqual([
      'test-ci--src/a.spec.ts',
      'test-ci--src/b.spec.ts',
      'test-ci--src/c.spec.ts',
      'test-ci--src/unit.spec.ts',
    ]);
  });

  it.each(['src/app/(auth)/[id]/page.spec.ts', 'src/unit.spec.ts'])(
    'should run only the atomized test file %s',
    async (testFile) => {
      const config = { testMatch: ['**/*.spec.ts'] };
      mockJestConfig(config, context);
      // the Jest subprocess reads the real config, not the mock
      await tempFs.createFiles({
        'proj/jest.config.js': `module.exports = ${JSON.stringify(config)};`,
        'proj/src/app/(auth)/[id]/page.spec.ts': '',
        // a regex for src/unit.spec.ts also matches this file
        'proj/lib/src/unit.spec.ts': '',
      });

      const results = await createNodesFunction(
        ['proj/jest.config.js'],
        { targetName: 'test', ciTargetName: 'test-ci', disableJestRuntime },
        context
      );
      const { command, options } =
        results[0][1].projects!['proj'].targets![`test-ci--${testFile}`];
      if (command === undefined) {
        throw new Error(`test-ci--${testFile} has no command`);
      }
      const jestCli = `"${process.execPath}" "${require.resolve('jest/bin/jest')}"`;
      const run = spawnSync(
        `${command.replace(/^jest /, `${jestCli} `)} --listTests --no-watchman`,
        {
          cwd: join(tempFs.tempDir, options.cwd),
          shell: true,
          encoding: 'utf8',
          windowsHide: true,
        }
      );

      expect(run).toEqual(expect.objectContaining({ status: 0 }));
      expect(run.stdout.trim().split(/\r?\n/)).toEqual([
        realpathSync(join(tempFs.tempDir, 'proj', testFile)),
      ]);
    }
  );

  it('should add preset to the inputs', async () => {
    mockJestConfig(
      { coverageDirectory: '../coverage', preset: '../jest.preset.js' },
      context
    );
    tempFs.createFileSync('jest.preset.js', 'module.exports = {};');

    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime },
      context
    );

    expect(results).toMatchInlineSnapshot(`
      [
        [
          "proj/jest.config.js",
          {
            "projects": {
              "proj": {
                "metadata": undefined,
                "root": "proj",
                "targets": {
                  "test": {
                    "cache": true,
                    "command": "jest",
                    "inputs": [
                      "default",
                      "^production",
                      "{workspaceRoot}/jest.preset.js",
                      {
                        "externalDependencies": [
                          "jest",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run Jest Tests",
                      "help": {
                        "command": "npx jest --help",
                        "example": {
                          "options": {
                            "coverage": true,
                          },
                        },
                      },
                      "technologies": [
                        "jest",
                      ],
                    },
                    "options": {
                      "cwd": "proj",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"moduleResolution":"node10","module":"commonjs","customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{workspaceRoot}/coverage",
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

  it.each`
    presetFileName        | content
    ${'jest-preset.json'} | ${'{}'}
    ${'jest-preset.js'}   | ${'module.exports = {};'}
    ${'jest-preset.cjs'}  | ${'module.exports = {};'}
  `(
    'should add package as externalDependencies to the inputs when specified as preset and containing a $presetFileName file',
    async ({ presetFileName, content }) => {
      mockJestConfig(
        { coverageDirectory: '../coverage', preset: 'some-package' },
        context
      );
      await tempFs.createFiles({
        [`node_modules/some-package/${presetFileName}`]: content,
        'node_modules/some-package/package.json':
          '{ "name": "some-package", "version": "1.0.0" }',
      });

      const results = await createNodesFunction(
        ['proj/jest.config.js'],
        { targetName: 'test', disableJestRuntime },
        context
      );

      const snapshot = `
      [
        [
          "proj/jest.config.js",
          {
            "projects": {
              "proj": {
                "metadata": undefined,
                "root": "proj",
                "targets": {
                  "test": {
                    "cache": true,
                    "command": "jest",
                    "inputs": [
                      "default",
                      "^production",
                      {
                        "externalDependencies": [
                          "jest",
                          "some-package",
                        ],
                      },
                    ],
                    "metadata": {
                      "description": "Run Jest Tests",
                      "help": {
                        "command": "npx jest --help",
                        "example": {
                          "options": {
                            "coverage": true,
                          },
                        },
                      },
                      "technologies": [
                        "jest",
                      ],
                    },
                    "options": {
                      "cwd": "proj",
                      "env": {
                        "TS_NODE_COMPILER_OPTIONS": "{"moduleResolution":"node10","module":"commonjs","customConditions":null}",
                      },
                    },
                    "outputs": [
                      "{workspaceRoot}/coverage",
                    ],
                  },
                },
              },
            },
          },
        ],
      ]
    `;
      expect(results).toMatchInlineSnapshot(snapshot);
    }
  );

  function getTestOutputs(results: any, projectRoot: string) {
    return results[0][1].projects[projectRoot].targets['test'].outputs;
  }

  it('should resolve a relative coverageDirectory for a root project', async () => {
    await tempFs.createFiles({
      'package.json': '{"nx":{}}',
      'jest.config.js': `module.exports = {}`,
      'src/unit.spec.ts': '',
    });
    mockJestConfig(
      { coverageDirectory: './coverage' },
      context,
      'jest.config.js'
    );

    const results = await createNodesFunction(
      ['jest.config.js'],
      { targetName: 'test', disableJestRuntime },
      context
    );

    expect(getTestOutputs(results, '.')).toEqual(['{projectRoot}/coverage']);
  });

  it('should resolve a <rootDir> token in coverageDirectory', async () => {
    mockJestConfig({ coverageDirectory: '<rootDir>/coverage' }, context);

    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime },
      context
    );

    expect(getTestOutputs(results, 'proj')).toEqual(['{projectRoot}/coverage']);
  });

  it('should keep an absolute coverageDirectory outside the project', async () => {
    mockJestConfig(
      { coverageDirectory: join(tempFs.tempDir, 'coverage') },
      context
    );

    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime },
      context
    );

    expect(getTestOutputs(results, 'proj')).toEqual([
      '{workspaceRoot}/coverage',
    ]);
  });

  it('should resolve coverageDirectory against a rootDir override', async () => {
    mockJestConfig({ rootDir: '..', coverageDirectory: 'coverage' }, context);

    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime },
      context
    );

    expect(getTestOutputs(results, 'proj')).toEqual([
      '{workspaceRoot}/coverage',
    ]);
  });

  it('should disable caching when coverageDirectory is outside the workspace', async () => {
    mockJestConfig(
      {
        coverageDirectory: resolve(tempFs.tempDir, '..', 'outside-coverage'),
        testMatch: ['**/*.spec.ts'],
      },
      context
    );

    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', ciTargetName: 'test-ci', disableJestRuntime },
      context
    );

    const targets = (results[0][1] as any).projects['proj'].targets;
    for (const targetName of ['test', 'test-ci--src/unit.spec.ts', 'test-ci']) {
      expect(targets[targetName].outputs).toEqual([]);
      expect(targets[targetName].cache).toBe(false);
    }
  });

  it.each([
    [
      'a <rootDir> testMatch glob',
      { testMatch: ['<rootDir>/src/**/*(*.)@(spec|test).[jt]s?(x)'] },
      { 'proj/e2e/flow.spec.ts': '' },
      ['src/ignore.spec.ts', 'src/unit.spec.ts'],
    ],
    [
      'a string testMatch',
      { testMatch: '**/unit.spec.ts' },
      {},
      ['src/unit.spec.ts'],
    ],
    [
      'a group in a testMatch glob next to a negated one',
      { testMatch: ['**/*.(spec|test).ts', '!**/ignore.spec.ts'] },
      { 'proj/src/unit.test.ts': '' },
      ['src/unit.spec.ts', 'src/unit.test.ts'],
    ],
    [
      'only negated testMatch globs',
      { testMatch: ['!**/ignore.spec.ts'] },
      {},
      ['jest.config.js', 'project.json', 'src/unit.spec.ts'],
    ],
    [
      'a <rootDir> testPathIgnorePatterns entry',
      { testPathIgnorePatterns: ['<rootDir>/src/ignore'] },
      {},
      ['src/unit.spec.ts'],
    ],
    [
      'testPathIgnorePatterns from a preset',
      { preset: '../jest.preset.js' },
      {
        'jest.preset.js': `module.exports = { testPathIgnorePatterns: ['ignore'] };`,
      },
      ['src/unit.spec.ts'],
    ],
    [
      'a testRegex matching a file outside the default testMatch',
      { testRegex: '\\.e2e\\.ts$' },
      { 'proj/src/flow.e2e.ts': '' },
      ['src/flow.e2e.ts'],
    ],
    [
      'testRegex from a preset matching the absolute path',
      { preset: '../jest.preset.js' },
      {
        'jest.preset.js': `module.exports = { testRegex: '/proj/src/unit\\\\.spec' };`,
      },
      ['src/unit.spec.ts'],
    ],
    [
      "an empty testRegex over a preset's",
      { preset: '../jest.preset.js', testRegex: '' },
      { 'jest.preset.js': `module.exports = { testRegex: 'neverMatches' };` },
      ['src/ignore.spec.ts', 'src/unit.spec.ts'],
    ],
    [
      "an undefined testRegex over a preset's",
      { preset: '../jest.preset.js', testRegex: undefined },
      { 'jest.preset.js': `module.exports = { testRegex: 'neverMatches' };` },
      ['src/ignore.spec.ts', 'src/unit.spec.ts'],
    ],
    [
      'roots',
      { roots: ['<rootDir>/src'] },
      { 'proj/e2e/flow.spec.ts': '' },
      ['src/ignore.spec.ts', 'src/unit.spec.ts'],
    ],
    [
      'modulePathIgnorePatterns from a preset and the config',
      {
        preset: '../jest.preset.js',
        modulePathIgnorePatterns: ['<rootDir>/src/ignore'],
      },
      {
        'jest.preset.js': `module.exports = { modulePathIgnorePatterns: ['<rootDir>/e2e'] };`,
        'proj/e2e/flow.spec.ts': '',
      },
      ['src/unit.spec.ts'],
    ],
    [
      'a testMatch glob matching a file without a module file extension',
      { testMatch: ['**/*.spec.*'] },
      { 'proj/src/notes.spec.md': '' },
      ['src/ignore.spec.ts', 'src/unit.spec.ts'],
    ],
    [
      'moduleFileExtensions',
      { testMatch: ['**/*.spec.*'], moduleFileExtensions: ['js', 'md'] },
      { 'proj/src/notes.spec.md': '' },
      ['src/notes.spec.md'],
    ],
    [
      'uppercase and compound extensions',
      suffixConfig(),
      suffixSpecs,
      ['src/keep.spec.js'],
    ],
    [
      "a preset's haste",
      { ...suffixConfig(), preset: '../jest.preset.js' },
      { ...suffixSpecs, 'jest.preset.js': `module.exports = { haste: {} };` },
      nativeFindSpecs,
    ],
    [
      "a haste over a preset's",
      { ...suffixConfig(), preset: '../jest.preset.js', haste: {} },
      {
        ...suffixSpecs,
        'jest.preset.js': `module.exports = { haste: { forceNodeFilesystemAPI: true } };`,
      },
      nativeFindSpecs,
    ],
  ])(
    'should atomize the test files Jest runs with %s',
    async (_, config, files, expected) => {
      await tempFs.createFiles(files);
      mockJestConfig(config, context);

      const results = await createNodesFunction(
        ['proj/jest.config.js'],
        { targetName: 'test', ciTargetName: 'test-ci', disableJestRuntime },
        context
      );

      const targets = (results[0][1] as any).projects['proj'].targets;
      expect(
        Object.keys(targets)
          .filter((t) => t.startsWith('test-ci--'))
          .sort()
      ).toEqual(expected.map((file) => `test-ci--${file}`));
    }
  );

  it("should atomize the test files Jest runs with a preset's haste where find fails", async () => {
    await tempFs.createFiles({
      ...suffixSpecs,
      'jest.preset.js': `module.exports = { haste: {} };`,
    });
    mockJestConfig({ ...suffixConfig(), preset: '../jest.preset.js' }, context);
    const childProcess =
      jest.requireActual<typeof import('child_process')>('child_process');
    const spawn = childProcess.spawn;
    const spawnSpy = jest
      .spyOn(childProcess, 'spawn')
      .mockImplementation(((command: string, ...args: any[]) =>
        spawn(
          command === 'find' ? 'nx-missing-find' : command,
          ...args
        )) as typeof spawn);

    try {
      // A fresh plugin module has no cached find probe result
      let isolatedCreateNodes: typeof createNodesFunction | undefined;
      jest.isolateModules(() => {
        isolatedCreateNodes = require('./plugin').createNodesV2[1];
      });
      if (!isolatedCreateNodes) {
        throw new Error('plugin module did not load');
      }
      const results = await isolatedCreateNodes(
        ['proj/jest.config.js'],
        { targetName: 'test', ciTargetName: 'test-ci', disableJestRuntime },
        context
      );

      const targets = (results[0][1] as any).projects['proj'].targets;
      expect(
        Object.keys(targets).filter((t) => t.startsWith('test-ci--'))
      ).toEqual(['test-ci--src/keep.spec.js']);
    } finally {
      spawnSpy.mockRestore();
    }
  });

  it('should match <rootDir> testMatch globs in a workspace path with glob characters', async () => {
    const globCharsFs = new TempFs('test {a,b}');
    try {
      process.chdir(globCharsFs.tempDir);
      await globCharsFs.createFiles({
        'proj/jest.config.js': `module.exports = {}`,
        'proj/src/unit.spec.ts': '',
        'proj/project.json': '{}',
      });
      const globCharsContext = {
        ...context,
        workspaceRoot: globCharsFs.tempDir,
      };
      mockJestConfig(
        { testMatch: ['<rootDir>/src/**/*.spec.ts'] },
        globCharsContext
      );

      const results = await createNodesFunction(
        ['proj/jest.config.js'],
        { targetName: 'test', ciTargetName: 'test-ci', disableJestRuntime },
        globCharsContext
      );

      expect((results[0][1] as any).projects['proj'].targets).toHaveProperty([
        'test-ci--src/unit.spec.ts',
      ]);
    } finally {
      globCharsFs.cleanup();
    }
  });

  it('should atomize the test files Jest runs with a rootDir through a symlink', async () => {
    symlinkSync('.', join(tempFs.tempDir, 'proj/alias'));
    mockJestConfig({ rootDir: 'alias' }, context);

    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', ciTargetName: 'test-ci', disableJestRuntime },
      context
    );

    const targets = (results[0][1] as any).projects['proj'].targets;
    expect(
      Object.keys(targets)
        .filter((t) => t.startsWith('test-ci--'))
        .sort()
    ).toEqual(['test-ci--src/ignore.spec.ts', 'test-ci--src/unit.spec.ts']);
  });

  describe('a test file with an @nx-depends-on directive', () => {
    async function atomizedTargets() {
      mockJestConfig(
        {
          testMatch: ['**/*.spec.ts'],
          testPathIgnorePatterns: ['ignore.spec.ts'],
        },
        context
      );
      const results = await createNodesFunction(
        ['proj/jest.config.js'],
        { targetName: 'test', ciTargetName: 'test-ci', disableJestRuntime },
        context
      );
      return results[0][1].projects!['proj'].targets!;
    }

    it("scopes its atomized target's dependency inputs", async () => {
      await tempFs.createFiles({
        'proj/src/feature.spec.ts':
          '// @nx-depends-on: feature, feature-utils\nimport { x } from "feature";\n',
      });

      const targets = await atomizedTargets();

      expect(targets['test-ci--src/feature.spec.ts'].inputs).toEqual([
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
        { externalDependencies: ['jest'] },
      ]);
      expect(targets['test-ci--src/feature.spec.ts'].dependsOn).toBeUndefined();
      expect(targets['test-ci--src/unit.spec.ts'].inputs).toEqual(
        targets['test'].inputs
      );
    });

    // The plugin cache key covers the project's files, so the cache on disk
    // cannot serve targets built before the directive changed.
    it('rebuilds the cached targets when the directive changes, leaving other files alone', async () => {
      const previous = process.env.NX_CACHE_PROJECT_GRAPH;
      process.env.NX_CACHE_PROJECT_GRAPH = 'true';
      try {
        await tempFs.createFiles({
          'proj/src/feature.spec.ts': 'import { x } from "feature";\n',
        });
        const before = await atomizedTargets();
        expect(before['test-ci--src/feature.spec.ts'].inputs).toEqual(
          before['test'].inputs
        );
        expect(
          readdirSync(join(tempFs.tempDir, 'tmp/project-graph-cache'))
        ).not.toEqual([]);

        await tempFs.createFiles({
          'proj/src/feature.spec.ts':
            '// @nx-depends-on: feature\nimport { x } from "feature";\n',
        });
        // A new process (or the daemon's watcher) sees the edit.
        resetWorkspaceContext();
        const after = await atomizedTargets();

        expect(after['test-ci--src/feature.spec.ts'].inputs).toContainEqual({
          input: 'production',
          projects: ['feature'],
          always: true,
        });
        expect(JSON.stringify(after['test-ci--src/unit.spec.ts'])).toBe(
          JSON.stringify(before['test-ci--src/unit.spec.ts'])
        );
      } finally {
        if (previous === undefined) {
          delete process.env.NX_CACHE_PROJECT_GRAPH;
        } else {
          process.env.NX_CACHE_PROJECT_GRAPH = previous;
        }
      }
    });

    it('ignores a directive that lists no projects, with a warning naming the file', async () => {
      await tempFs.createFiles({
        'proj/src/feature.spec.ts': '// @nx-depends-on:\n',
      });
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const targets = await atomizedTargets();

        expect(targets['test-ci--src/feature.spec.ts'].inputs).toEqual(
          targets['test'].inputs
        );
        expect(warn).toHaveBeenCalledWith(
          'proj/src/feature.spec.ts: "@nx-depends-on:" lists no projects, so Nx ignores it. List the projects the test depends on, separated by commas.'
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('ignores "@nx-ignore-server-inputs" with a warning naming the file', async () => {
      await tempFs.createFiles({
        'proj/src/feature.spec.ts': '// @nx-ignore-server-inputs\n',
      });
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});

      try {
        const targets = await atomizedTargets();

        expect(targets['test-ci--src/feature.spec.ts'].inputs).toEqual(
          targets['test'].inputs
        );
        expect(warn).toHaveBeenCalledWith(
          'proj/src/feature.spec.ts: "@nx-ignore-server-inputs" is not supported in this test file, so Nx ignores it.'
        );
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('configFiles', () => {
    beforeEach(async () => {
      await tempFs.createFiles({
        'proj/jest.config.e2e.js': `module.exports = {}`,
      });
      mockJestConfig({}, context);
      mockJestConfig({}, context, 'proj/jest.config.e2e.js');
    });

    it('globs config files with a suffix after jest.config', () => {
      expect(
        minimatch('proj/jest.config.e2e.ts', createNodesV2[0], { dot: true })
      ).toBe(true);
    });

    it('infers nothing from a non-default config without the option', async () => {
      await tempFs.createFiles({
        'e2e-only/jest.config.e2e.js': `module.exports = {}`,
        'e2e-only/project.json': '{}',
      });

      const results = await createNodesFunction(
        [
          'proj/jest.config.js',
          'proj/jest.config.e2e.js',
          'e2e-only/jest.config.e2e.js',
        ],
        { targetName: 'test', disableJestRuntime },
        context
      );

      expect(results.map(([file]) => file)).toEqual(['proj/jest.config.js']);
    });

    it('infers a target that runs the mapped config', async () => {
      const results = await createNodesFunction(
        ['proj/jest.config.js', 'proj/jest.config.e2e.js'],
        {
          targetName: 'test',
          configFiles: { 'jest.config.e2e.js': 'e2e' },
          disableJestRuntime,
        },
        context
      );

      const [[, defaultResult], [, mappedResult]] = results;
      const { test } = defaultResult.projects['proj'].targets;
      const { e2e, ...rest } = mappedResult.projects['proj'].targets;
      expect(test.command).toBe('jest');
      expect(rest).toEqual({});
      expect(e2e).toEqual({
        ...test,
        command: 'jest --config jest.config.e2e.js',
      });
    });

    it('names the atomized targets of a mapped config after its target', async () => {
      mockJestConfig(
        { testMatch: ['**/*.spec.ts'], testPathIgnorePatterns: ['ignore'] },
        context,
        'proj/jest.config.e2e.js'
      );

      const [[, result]] = await createNodesFunction(
        ['proj/jest.config.e2e.js'],
        {
          targetName: 'test',
          ciTargetName: 'test-ci',
          ciGroupName: 'Unit (CI)',
          configFiles: {
            'jest.config.e2e.js': { target: 'e2e', ci: 'e2e-ci' },
          },
          disableJestRuntime,
        },
        context
      );

      const { targets, metadata } = result.projects['proj'];
      expect(Object.keys(targets).sort()).toEqual([
        'e2e',
        'e2e-ci',
        'e2e-ci--src/unit.spec.ts',
      ]);
      expect(targets['e2e-ci--src/unit.spec.ts'].command).toBe(
        'jest --config jest.config.e2e.js --runTestsByPath src/unit.spec.ts'
      );
      expect(targets['e2e-ci'].metadata.nonAtomizedTarget).toBe('e2e');
      expect(metadata.targetGroups).toEqual({
        'E2E (CI)': ['e2e-ci', 'e2e-ci--src/unit.spec.ts'],
      });
    });

    it('infers no CI target for a string entry', async () => {
      mockJestConfig(
        { testMatch: ['**/*.spec.ts'] },
        context,
        'proj/jest.config.e2e.js'
      );

      const [[, result]] = await createNodesFunction(
        ['proj/jest.config.e2e.js'],
        {
          targetName: 'test',
          ciTargetName: 'test-ci',
          configFiles: { 'jest.config.e2e.js': 'e2e' },
          disableJestRuntime,
        },
        context
      );

      const { targets, metadata } = result.projects['proj'];
      expect(Object.keys(targets)).toEqual(['e2e']);
      expect(metadata).toBeUndefined();
    });

    it('overrides the top-level target names for the default config', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      mockJestConfig(
        { testMatch: ['**/*.spec.ts'], testPathIgnorePatterns: ['ignore'] },
        context
      );
      const unit = `unit-${disableJestRuntime}`;
      const options = {
        targetName: 'test',
        ciTargetName: 'test-ci',
        configFiles: {
          'jest.config.js': { target: unit, ci: `${unit}-ci` },
        },
        disableJestRuntime,
      };

      try {
        await createNodesFunction(['proj/jest.config.js'], options, context);
        const [[, result]] = await createNodesFunction(
          ['proj/jest.config.js'],
          options,
          context
        );

        const { targets } = result.projects['proj'];
        expect(Object.keys(targets).sort()).toEqual([
          unit,
          `${unit}-ci`,
          `${unit}-ci--src/unit.spec.ts`,
        ]);
        expect(targets[unit].command).toBe('jest');
        expect(
          warn.mock.calls.filter(([message]) =>
            String(message).includes(`target to "${unit}"`)
          )
        ).toEqual([
          [
            expect.stringContaining(
              `@nx/jest/plugin: configFiles sets the "jest.config.js" target to "${unit}", overriding targetName "test".`
            ),
          ],
        ]);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `@nx/jest/plugin: configFiles sets the "jest.config.js" ci target to "${unit}-ci", overriding ciTargetName "test-ci".`
          )
        );
      } finally {
        warn.mockRestore();
      }
    });

    it('does not warn when the default config entry agrees with or replaces an unset option', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      mockJestConfig(
        { testMatch: ['**/*.spec.ts'], testPathIgnorePatterns: ['ignore'] },
        context
      );

      try {
        const [[, matching]] = await createNodesFunction(
          ['proj/jest.config.js'],
          {
            targetName: 'unit',
            configFiles: { 'jest.config.js': 'unit' },
            disableJestRuntime,
          },
          context
        );
        const [[, unset]] = await createNodesFunction(
          ['proj/jest.config.js'],
          {
            configFiles: {
              'jest.config.js': { target: 'spec', ci: 'spec-ci' },
            },
            disableJestRuntime,
          },
          context
        );

        expect(Object.keys(matching.projects['proj'].targets)).toEqual([
          'unit',
        ]);
        expect(Object.keys(unset.projects['proj'].targets).sort()).toEqual([
          'spec',
          'spec-ci',
          'spec-ci--src/unit.spec.ts',
        ]);
        expect(warn).not.toHaveBeenCalled();
      } finally {
        warn.mockRestore();
      }
    });

    it('needs a project.json or package.json beside the mapped config', async () => {
      await tempFs.createFiles({
        'no-project/jest.config.e2e.js': `module.exports = {}`,
      });

      const results = await createNodesFunction(
        ['no-project/jest.config.e2e.js'],
        {
          targetName: 'test',
          configFiles: { 'jest.config.e2e.js': 'e2e' },
          disableJestRuntime,
        },
        context
      );

      expect(results).toEqual([]);
    });

    it('reports a mapped config that infers the same target as another config', async () => {
      let error: AggregateCreateNodesError;
      try {
        await createNodesFunction(
          ['proj/jest.config.js', 'proj/jest.config.e2e.js'],
          {
            targetName: 'test',
            configFiles: { 'jest.config.e2e.js': 'test' },
            disableJestRuntime,
          },
          context
        );
      } catch (e) {
        error = e;
      }

      expect(error).toBeInstanceOf(AggregateCreateNodesError);
      expect(error.errors.map(([file, e]) => [file, e.message])).toEqual([
        [
          'proj/jest.config.e2e.js',
          '@nx/jest/plugin: "proj/jest.config.e2e.js" and "proj/jest.config.js" in "proj" both infer the "test" target. Give each config file its own target name.',
        ],
      ]);
      expect(error.partialResults.map(([file]) => file)).toEqual([
        'proj/jest.config.js',
      ]);
    });

    it('reports a mapped config that infers the name of an atomized target of another config', async () => {
      mockJestConfig(
        { testMatch: ['**/*.spec.ts'], testPathIgnorePatterns: ['ignore'] },
        context
      );

      let error: AggregateCreateNodesError;
      try {
        await createNodesFunction(
          ['proj/jest.config.js', 'proj/jest.config.e2e.js'],
          {
            targetName: 'test',
            ciTargetName: 'test-ci',
            configFiles: { 'jest.config.e2e.js': 'test-ci--src/unit.spec.ts' },
            disableJestRuntime,
          },
          context
        );
      } catch (e) {
        error = e;
      }

      expect(error).toBeInstanceOf(AggregateCreateNodesError);
      expect(error.errors.map(([file, e]) => [file, e.message])).toEqual([
        [
          'proj/jest.config.e2e.js',
          '@nx/jest/plugin: "proj/jest.config.e2e.js" and "proj/jest.config.js" in "proj" both infer the "test-ci--src/unit.spec.ts" target. Give each config file its own target name.',
        ],
      ]);
      expect(
        Object.keys(error.partialResults[0][1].projects['proj'].targets).sort()
      ).toEqual(['test', 'test-ci', 'test-ci--src/unit.spec.ts']);
    });

    it('warns once about an entry the plugin can never read', async () => {
      const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
      const fileName = `jest.${disableJestRuntime}.config.js`;
      const options = {
        targetName: 'test',
        configFiles: { [fileName]: 'e2e' },
        disableJestRuntime,
      };

      try {
        await createNodesFunction(['proj/jest.config.js'], options, context);
        await createNodesFunction(['proj/jest.config.js'], options, context);

        expect(warn).toHaveBeenCalledTimes(1);
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `@nx/jest/plugin: ignoring the "${fileName}" entry of configFiles because the plugin only reads config files named jest.config*.{cjs,mjs,js,cts,mts,ts}.`
          )
        );
      } finally {
        warn.mockRestore();
      }
    });
  });

  describe('ciGroupName', () => {
    it('should name atomized tasks group using provided group name', async () => {
      mockJestConfig(
        {
          coverageDirectory: '../coverage',
          testMatch: ['**/*.spec.ts'],
          testPathIgnorePatterns: ['ignore.spec.ts'],
        },
        context
      );
      const results = await createNodesFunction(
        ['proj/jest.config.js'],
        {
          ciTargetName: 'test-ci',
          ciGroupName: 'MY ATOMIZED TEST TASKS (CI)',
          disableJestRuntime,
        },
        context
      );

      expect(results).toMatchInlineSnapshot(`
        [
          [
            "proj/jest.config.js",
            {
              "projects": {
                "proj": {
                  "metadata": {
                    "targetGroups": {
                      "MY ATOMIZED TEST TASKS (CI)": [
                        "test-ci",
                        "test-ci--src/unit.spec.ts",
                      ],
                    },
                  },
                  "root": "proj",
                  "targets": {
                    "test": {
                      "cache": true,
                      "command": "jest",
                      "inputs": [
                        "default",
                        "^production",
                        {
                          "externalDependencies": [
                            "jest",
                          ],
                        },
                      ],
                      "metadata": {
                        "description": "Run Jest Tests",
                        "help": {
                          "command": "npx jest --help",
                          "example": {
                            "options": {
                              "coverage": true,
                            },
                          },
                        },
                        "technologies": [
                          "jest",
                        ],
                      },
                      "options": {
                        "cwd": "proj",
                        "env": {
                          "TS_NODE_COMPILER_OPTIONS": "{"moduleResolution":"node10","module":"commonjs","customConditions":null}",
                        },
                      },
                      "outputs": [
                        "{workspaceRoot}/coverage",
                      ],
                    },
                    "test-ci": {
                      "cache": true,
                      "dependsOn": [
                        {
                          "options": "forward",
                          "params": "forward",
                          "target": "test-ci--src/unit.spec.ts",
                        },
                      ],
                      "executor": "nx:noop",
                      "inputs": [
                        "default",
                        "^production",
                        {
                          "externalDependencies": [
                            "jest",
                          ],
                        },
                      ],
                      "metadata": {
                        "description": "Run Jest Tests in CI",
                        "help": {
                          "command": "npx jest --help",
                          "example": {
                            "options": {
                              "coverage": true,
                            },
                          },
                        },
                        "nonAtomizedTarget": "test",
                        "technologies": [
                          "jest",
                        ],
                      },
                      "outputs": [
                        "{workspaceRoot}/coverage",
                      ],
                    },
                    "test-ci--src/unit.spec.ts": {
                      "cache": true,
                      "command": "jest --runTestsByPath src/unit.spec.ts",
                      "inputs": [
                        "default",
                        "^production",
                        {
                          "externalDependencies": [
                            "jest",
                          ],
                        },
                      ],
                      "metadata": {
                        "description": "Run Jest Tests in src/unit.spec.ts",
                        "help": {
                          "command": "npx jest --help",
                          "example": {
                            "options": {
                              "coverage": true,
                            },
                          },
                        },
                        "technologies": [
                          "jest",
                        ],
                        "testFileDirectives": {
                          "file": "proj/src/unit.spec.ts",
                        },
                      },
                      "options": {
                        "cwd": "proj",
                        "env": {
                          "TS_NODE_COMPILER_OPTIONS": "{"moduleResolution":"node10","module":"commonjs","customConditions":null}",
                        },
                      },
                      "outputs": [
                        "{workspaceRoot}/coverage",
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

    it('should deduct atomized tasks group name (from ci target name) when not explicitly provided', async () => {
      mockJestConfig(
        {
          coverageDirectory: '../coverage',
          testMatch: ['**/*.spec.ts'],
          testPathIgnorePatterns: ['ignore.spec.ts'],
        },
        context
      );
      const results = await createNodesFunction(
        ['proj/jest.config.js'],
        {
          ciTargetName: 'test-ci',
          disableJestRuntime,
        },
        context
      );

      expect(results).toMatchInlineSnapshot(`
        [
          [
            "proj/jest.config.js",
            {
              "projects": {
                "proj": {
                  "metadata": {
                    "targetGroups": {
                      "TEST (CI)": [
                        "test-ci",
                        "test-ci--src/unit.spec.ts",
                      ],
                    },
                  },
                  "root": "proj",
                  "targets": {
                    "test": {
                      "cache": true,
                      "command": "jest",
                      "inputs": [
                        "default",
                        "^production",
                        {
                          "externalDependencies": [
                            "jest",
                          ],
                        },
                      ],
                      "metadata": {
                        "description": "Run Jest Tests",
                        "help": {
                          "command": "npx jest --help",
                          "example": {
                            "options": {
                              "coverage": true,
                            },
                          },
                        },
                        "technologies": [
                          "jest",
                        ],
                      },
                      "options": {
                        "cwd": "proj",
                        "env": {
                          "TS_NODE_COMPILER_OPTIONS": "{"moduleResolution":"node10","module":"commonjs","customConditions":null}",
                        },
                      },
                      "outputs": [
                        "{workspaceRoot}/coverage",
                      ],
                    },
                    "test-ci": {
                      "cache": true,
                      "dependsOn": [
                        {
                          "options": "forward",
                          "params": "forward",
                          "target": "test-ci--src/unit.spec.ts",
                        },
                      ],
                      "executor": "nx:noop",
                      "inputs": [
                        "default",
                        "^production",
                        {
                          "externalDependencies": [
                            "jest",
                          ],
                        },
                      ],
                      "metadata": {
                        "description": "Run Jest Tests in CI",
                        "help": {
                          "command": "npx jest --help",
                          "example": {
                            "options": {
                              "coverage": true,
                            },
                          },
                        },
                        "nonAtomizedTarget": "test",
                        "technologies": [
                          "jest",
                        ],
                      },
                      "outputs": [
                        "{workspaceRoot}/coverage",
                      ],
                    },
                    "test-ci--src/unit.spec.ts": {
                      "cache": true,
                      "command": "jest --runTestsByPath src/unit.spec.ts",
                      "inputs": [
                        "default",
                        "^production",
                        {
                          "externalDependencies": [
                            "jest",
                          ],
                        },
                      ],
                      "metadata": {
                        "description": "Run Jest Tests in src/unit.spec.ts",
                        "help": {
                          "command": "npx jest --help",
                          "example": {
                            "options": {
                              "coverage": true,
                            },
                          },
                        },
                        "technologies": [
                          "jest",
                        ],
                        "testFileDirectives": {
                          "file": "proj/src/unit.spec.ts",
                        },
                      },
                      "options": {
                        "cwd": "proj",
                        "env": {
                          "TS_NODE_COMPILER_OPTIONS": "{"moduleResolution":"node10","module":"commonjs","customConditions":null}",
                        },
                      },
                      "outputs": [
                        "{workspaceRoot}/coverage",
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

    it('should default to "${ciTargetName.toUpperCase()} (CI)" when group name cannot be automatically deducted from ci target name', async () => {
      mockJestConfig(
        {
          coverageDirectory: '../coverage',
          testMatch: ['**/*.spec.ts'],
          testPathIgnorePatterns: ['ignore.spec.ts'],
        },
        context
      );
      const results = await createNodesFunction(
        ['proj/jest.config.js'],
        {
          ciTargetName: 'testci', // missing "-ci" suffix or similar construct, so group name cannot reliably be deducted from ci target name
          disableJestRuntime,
        },
        context
      );

      expect(results).toMatchInlineSnapshot(`
        [
          [
            "proj/jest.config.js",
            {
              "projects": {
                "proj": {
                  "metadata": {
                    "targetGroups": {
                      "TESTCI (CI)": [
                        "testci",
                        "testci--src/unit.spec.ts",
                      ],
                    },
                  },
                  "root": "proj",
                  "targets": {
                    "test": {
                      "cache": true,
                      "command": "jest",
                      "inputs": [
                        "default",
                        "^production",
                        {
                          "externalDependencies": [
                            "jest",
                          ],
                        },
                      ],
                      "metadata": {
                        "description": "Run Jest Tests",
                        "help": {
                          "command": "npx jest --help",
                          "example": {
                            "options": {
                              "coverage": true,
                            },
                          },
                        },
                        "technologies": [
                          "jest",
                        ],
                      },
                      "options": {
                        "cwd": "proj",
                        "env": {
                          "TS_NODE_COMPILER_OPTIONS": "{"moduleResolution":"node10","module":"commonjs","customConditions":null}",
                        },
                      },
                      "outputs": [
                        "{workspaceRoot}/coverage",
                      ],
                    },
                    "testci": {
                      "cache": true,
                      "dependsOn": [
                        {
                          "options": "forward",
                          "params": "forward",
                          "target": "testci--src/unit.spec.ts",
                        },
                      ],
                      "executor": "nx:noop",
                      "inputs": [
                        "default",
                        "^production",
                        {
                          "externalDependencies": [
                            "jest",
                          ],
                        },
                      ],
                      "metadata": {
                        "description": "Run Jest Tests in CI",
                        "help": {
                          "command": "npx jest --help",
                          "example": {
                            "options": {
                              "coverage": true,
                            },
                          },
                        },
                        "nonAtomizedTarget": "test",
                        "technologies": [
                          "jest",
                        ],
                      },
                      "outputs": [
                        "{workspaceRoot}/coverage",
                      ],
                    },
                    "testci--src/unit.spec.ts": {
                      "cache": true,
                      "command": "jest --runTestsByPath src/unit.spec.ts",
                      "inputs": [
                        "default",
                        "^production",
                        {
                          "externalDependencies": [
                            "jest",
                          ],
                        },
                      ],
                      "metadata": {
                        "description": "Run Jest Tests in src/unit.spec.ts",
                        "help": {
                          "command": "npx jest --help",
                          "example": {
                            "options": {
                              "coverage": true,
                            },
                          },
                        },
                        "technologies": [
                          "jest",
                        ],
                        "testFileDirectives": {
                          "file": "proj/src/unit.spec.ts",
                        },
                      },
                      "options": {
                        "cwd": "proj",
                        "env": {
                          "TS_NODE_COMPILER_OPTIONS": "{"moduleResolution":"node10","module":"commonjs","customConditions":null}",
                        },
                      },
                      "outputs": [
                        "{workspaceRoot}/coverage",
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
  });
});

describe('@nx/jest/plugin config file inputs', () => {
  let createNodesFunction = createNodesV2[1];
  let context: CreateNodesContext;
  let tempFs: TempFs;
  let cwd: string;

  beforeEach(async () => {
    tempFs = new TempFs('test');
    cwd = process.cwd();
    process.chdir(tempFs.tempDir);
    context = {
      nxJsonConfiguration: {
        namedInputs: {
          default: ['{projectRoot}/**/*'],
          production: ['!{projectRoot}/**/*.spec.ts'],
        },
      },
      workspaceRoot: tempFs.tempDir,
    };

    await tempFs.createFiles({
      'package-lock.json': '{}',
      'proj/jest.config.js': `module.exports = {}`,
      'proj/src/unit.spec.ts': '',
      'proj/project.json': '{}',
    });
  });

  afterEach(() => {
    jest.resetModules();
    process.chdir(cwd);
    tempFs.cleanup();
  });

  function mockConfig(config: any) {
    jest.mock(
      join(context.workspaceRoot, 'proj/jest.config.js'),
      () => config,
      { virtual: true }
    );
  }

  function getTestInputs(results: any) {
    return results[0][1].projects['proj'].targets['test'].inputs;
  }

  it('should resolve resolver from config as file input', async () => {
    await tempFs.createFiles({ 'custom-resolver.js': '' });
    mockConfig({ resolver: '../custom-resolver.js' });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    expect(getTestInputs(results)).toContainEqual(
      '{workspaceRoot}/custom-resolver.js'
    );
  });

  it('should resolve resolver as npm package to external dependency', async () => {
    mockConfig({ resolver: 'jest-resolver-enhanced' });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    expect(getTestInputs(results)).toContainEqual(
      expect.objectContaining({
        externalDependencies: expect.arrayContaining([
          'jest-resolver-enhanced',
        ]),
      })
    );
  });

  it('should resolve resolver from preset when not in config', async () => {
    await tempFs.createFiles({
      'jest.preset.js': `module.exports = { resolver: '../scripts/custom-resolver.js' };`,
      'scripts/custom-resolver.js': '',
    });
    mockConfig({ preset: '../jest.preset.js' });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    expect(getTestInputs(results)).toContainEqual(
      '{workspaceRoot}/scripts/custom-resolver.js'
    );
  });

  it('should resolve setupFiles concatenated from preset and config', async () => {
    await tempFs.createFiles({
      'jest.preset.js': `module.exports = { setupFiles: ['../scripts/preset-setup.js'] };`,
      'scripts/preset-setup.js': '',
      'proj/local-setup.js': '',
    });
    mockConfig({
      preset: '../jest.preset.js',
      setupFiles: ['./local-setup.js'],
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).toContainEqual('{workspaceRoot}/scripts/preset-setup.js');
    expect(inputs).toContainEqual('{projectRoot}/local-setup.js');
  });

  it('should resolve setupFilesAfterEnv with <rootDir> prefix', async () => {
    await tempFs.createFiles({ 'scripts/test-setup.js': '' });
    mockConfig({
      setupFilesAfterEnv: ['<rootDir>/../scripts/test-setup.js'],
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    expect(getTestInputs(results)).toContainEqual(
      '{workspaceRoot}/scripts/test-setup.js'
    );
  });

  it('should resolve globalSetup and globalTeardown as file inputs', async () => {
    await tempFs.createFiles({
      'scripts/global-setup.js': '',
      'scripts/global-teardown.js': '',
    });
    mockConfig({
      globalSetup: '../scripts/global-setup.js',
      globalTeardown: '../scripts/global-teardown.js',
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).toContainEqual('{workspaceRoot}/scripts/global-setup.js');
    expect(inputs).toContainEqual('{workspaceRoot}/scripts/global-teardown.js');
  });

  it('should escape glob characters in resolved file input paths', async () => {
    await tempFs.createFiles({
      'proj/(group)/[id]/setup.js': '',
      'scripts/(group)/[id]/setup.js': '',
    });
    mockConfig({
      setupFiles: [
        './(group)/[id]/setup.js',
        '../scripts/(group)/[id]/setup.js',
      ],
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).toContainEqual(
      '{projectRoot}/\\(group\\)/\\[id\\]/setup.js'
    );
    expect(inputs).toContainEqual(
      '{workspaceRoot}/scripts/\\(group\\)/\\[id\\]/setup.js'
    );
  });

  it('should resolve moduleNameMapper file values and skip backreferences', async () => {
    await tempFs.createFiles({ 'scripts/mock-file.js': '' });
    mockConfig({
      moduleNameMapper: {
        '^module$': '../scripts/mock-file.js',
        '^@app/(.*)$': '<rootDir>/src/$1',
      },
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).toContainEqual('{workspaceRoot}/scripts/mock-file.js');
    const fileInputStrings = inputs.filter((i: any) => typeof i === 'string');
    expect(fileInputStrings).not.toContainEqual(expect.stringContaining('$1'));
  });

  it('should resolve moduleNameMapper array values', async () => {
    await tempFs.createFiles({
      'scripts/mock-a.js': '',
      'scripts/mock-b.js': '',
    });
    mockConfig({
      moduleNameMapper: {
        '^module$': ['../scripts/mock-a.js', '../scripts/mock-b.js'],
      },
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).toContainEqual('{workspaceRoot}/scripts/mock-a.js');
    expect(inputs).toContainEqual('{workspaceRoot}/scripts/mock-b.js');
  });

  it('should resolve transform npm package as external dependency', async () => {
    mockConfig({ transform: { '^.+\\.ts$': 'ts-jest' } });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    expect(getTestInputs(results)).toContainEqual(
      expect.objectContaining({
        externalDependencies: expect.arrayContaining(['ts-jest']),
      })
    );
  });

  it('should resolve transform tuple value', async () => {
    mockConfig({
      transform: {
        '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.json' }],
      },
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    expect(getTestInputs(results)).toContainEqual(
      expect.objectContaining({
        externalDependencies: expect.arrayContaining(['ts-jest']),
      })
    );
  });

  it('should deduplicate inputs from multiple properties', async () => {
    mockConfig({
      resolver: 'jest-resolver-enhanced',
      transform: { '^.+\\.ts$': 'jest-resolver-enhanced' },
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    const extDepsInputs = inputs.filter(
      (i: any) => typeof i === 'object' && 'externalDependencies' in i
    );
    expect(extDepsInputs).toHaveLength(1);
    const allExtDeps = extDepsInputs[0].externalDependencies;
    const enhancedCount = allExtDeps.filter(
      (d: string) => d === 'jest-resolver-enhanced'
    ).length;
    expect(enhancedCount).toBe(1);
  });

  it('should resolve moduleNameMapper <rootDir> to correct scoped package name', async () => {
    await tempFs.createFiles({
      'node_modules/@acme/utils/package.json':
        '{ "name": "@acme/utils", "version": "1.0.0" }',
      'node_modules/@acme/utils/index.js': '{}',
    });
    mockConfig({
      moduleNameMapper: {
        '^@acme/utils$': '<rootDir>/../node_modules/@acme/utils/index.js',
      },
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    expect(getTestInputs(results)).toContainEqual(
      expect.objectContaining({
        externalDependencies: expect.arrayContaining(['@acme/utils']),
      })
    );
  });

  it('should resolve snapshotResolver as local file', async () => {
    await tempFs.createFiles({ 'proj/snapshot-resolver.js': '' });
    mockConfig({ snapshotResolver: './snapshot-resolver.js' });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    expect(getTestInputs(results)).toContainEqual(
      '{projectRoot}/snapshot-resolver.js'
    );
  });

  it('should resolve runner as npm package', async () => {
    mockConfig({ runner: 'jest-runner-eslint' });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    expect(getTestInputs(results)).toContainEqual(
      expect.objectContaining({
        externalDependencies: expect.arrayContaining(['jest-runner-eslint']),
      })
    );
  });

  it('should resolve runner shorthand with jest-runner- prefix', async () => {
    mockConfig({ runner: 'eslint' });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    expect(getTestInputs(results)).toContainEqual(
      expect.objectContaining({
        externalDependencies: expect.arrayContaining(['jest-runner-eslint']),
      })
    );
  });

  it('should resolve watchPlugins shorthand with jest-watch- prefix', async () => {
    mockConfig({
      watchPlugins: ['typeahead', 'master'],
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).toContainEqual(
      expect.objectContaining({
        externalDependencies: expect.arrayContaining(['jest-watch-typeahead']),
      })
    );
    expect(inputs).toContainEqual(
      expect.objectContaining({
        externalDependencies: expect.arrayContaining(['jest-watch-master']),
      })
    );
  });

  it('should resolve testResultsProcessor as npm package', async () => {
    mockConfig({ testResultsProcessor: 'jest-sonar-reporter' });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    expect(getTestInputs(results)).toContainEqual(
      expect.objectContaining({
        externalDependencies: expect.arrayContaining(['jest-sonar-reporter']),
      })
    );
  });

  it('should resolve reporters with tuple format and skip built-ins', async () => {
    mockConfig({
      reporters: [
        'default',
        'summary',
        ['jest-junit', { outputDirectory: 'reports' }],
      ],
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).toContainEqual(
      expect.objectContaining({
        externalDependencies: expect.arrayContaining(['jest-junit']),
      })
    );
    const allExtDeps = inputs
      .filter((i: any) => typeof i === 'object' && 'externalDependencies' in i)
      .flatMap((i: any) => i.externalDependencies);
    expect(allExtDeps).not.toContain('default');
    expect(allExtDeps).not.toContain('summary');
  });

  it('should resolve watchPlugins with tuple format', async () => {
    mockConfig({
      watchPlugins: [
        ['jest-watch-typeahead/filename', { key: 'p' }],
        'jest-watch-master',
      ],
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).toContainEqual(
      expect.objectContaining({
        externalDependencies: expect.arrayContaining(['jest-watch-typeahead']),
      })
    );
    expect(inputs).toContainEqual(
      expect.objectContaining({
        externalDependencies: expect.arrayContaining(['jest-watch-master']),
      })
    );
  });

  it('should resolve snapshotSerializers as replaced array', async () => {
    mockConfig({
      snapshotSerializers: ['jest-serializer-html'],
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    expect(getTestInputs(results)).toContainEqual(
      expect.objectContaining({
        externalDependencies: expect.arrayContaining(['jest-serializer-html']),
      })
    );
  });

  it('should load preset from npm package', async () => {
    await tempFs.createFiles({
      'node_modules/my-jest-preset/jest-preset.js':
        'module.exports = { setupFiles: [] };',
      'node_modules/my-jest-preset/package.json':
        '{ "name": "my-jest-preset", "version": "1.0.0" }',
    });
    mockConfig({ preset: 'my-jest-preset' });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    expect(getTestInputs(results)).toContainEqual(
      expect.objectContaining({
        externalDependencies: expect.arrayContaining(['my-jest-preset']),
      })
    );
  });

  it('should resolve paths relative to custom rootDir', async () => {
    await tempFs.createFiles({
      'shared/setup.js': '',
    });
    mockConfig({
      rootDir: '../shared',
      setupFiles: ['./setup.js'],
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    expect(getTestInputs(results)).toContainEqual(
      '{workspaceRoot}/shared/setup.js'
    );
  });

  it('should resolve preset with <rootDir> prefix', async () => {
    await tempFs.createFiles({
      'shared/jest.preset.js':
        'module.exports = { globalSetup: "./global-setup.js" };',
      'shared/global-setup.js': '',
      'proj/global-setup.js': '',
    });
    mockConfig({
      preset: '<rootDir>/../shared/jest.preset.js',
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    // Preset is resolved via <rootDir>, so it should appear as an input
    expect(getTestInputs(results)).toContainEqual(
      '{workspaceRoot}/shared/jest.preset.js'
    );
    // globalSetup from preset resolves relative to rootDir (proj/),
    // matching Jest's behavior
    expect(getTestInputs(results)).toContainEqual(
      '{projectRoot}/global-setup.js'
    );
  });

  it('should use jest-resolve when useJestResolver is true', async () => {
    await tempFs.createFiles({
      'node_modules/my-jest-preset/jest-preset.js':
        'module.exports = { setupFiles: [] };',
      'node_modules/my-jest-preset/package.json':
        '{ "name": "my-jest-preset", "version": "1.0.0" }',
    });
    mockConfig({ preset: 'my-jest-preset' });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true, useJestResolver: true },
      context
    );
    expect(getTestInputs(results)).toContainEqual(
      expect.objectContaining({
        externalDependencies: expect.arrayContaining(['my-jest-preset']),
      })
    );
  });

  it('should classify workspace-linked preset as file input when using jest resolver', async () => {
    await tempFs.createFiles({
      'libs/my-preset/jest-preset.js': 'module.exports = {};',
      'libs/my-preset/package.json':
        '{ "name": "@my-org/jest-preset", "version": "0.0.0" }',
      'node_modules/@my-org/jest-preset': '',
    });
    // Simulate a workspace-linked package via symlink
    const fs = await import('fs');
    fs.rmSync(join(tempFs.tempDir, 'node_modules/@my-org/jest-preset'));
    fs.mkdirSync(join(tempFs.tempDir, 'node_modules/@my-org'), {
      recursive: true,
    });
    fs.symlinkSync(
      join(tempFs.tempDir, 'libs/my-preset'),
      join(tempFs.tempDir, 'node_modules/@my-org/jest-preset')
    );
    mockConfig({ preset: '@my-org/jest-preset' });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true, useJestResolver: true },
      context
    );
    const inputs = getTestInputs(results);
    // useJestResolver follows symlinks into the workspace
    expect(inputs).toContainEqual(
      expect.stringContaining('libs/my-preset/jest-preset.js')
    );
    const extDeps = inputs
      .filter((i: any) => typeof i === 'object' && 'externalDependencies' in i)
      .flatMap((i: any) => i.externalDependencies);
    expect(extDeps).not.toContain('@my-org/jest-preset');
  });

  it('should add dependentTasksOutputFiles when ts-jest is used without isolatedModules', async () => {
    mockConfig({
      transform: { '^.+\\.ts$': 'ts-jest' },
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).toContainEqual({
      dependentTasksOutputFiles: '**/*.d.ts',
      transitive: true,
    });
  });

  it('should add dependentTasksOutputFiles when ts-jest has tsconfig without isolatedModules', async () => {
    await tempFs.createFiles({
      'proj/tsconfig.json': JSON.stringify({
        compilerOptions: { isolatedModules: false },
      }),
    });
    mockConfig({
      transform: {
        '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.json' }],
      },
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).toContainEqual({
      dependentTasksOutputFiles: '**/*.d.ts',
      transitive: true,
    });
  });

  it('should not add dependentTasksOutputFiles when ts-jest has isolatedModules enabled in tsconfig', async () => {
    await tempFs.createFiles({
      'proj/tsconfig.spec.json': JSON.stringify({
        compilerOptions: { isolatedModules: true },
      }),
    });
    mockConfig({
      transform: {
        '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.spec.json' }],
      },
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).not.toContainEqual(
      expect.objectContaining({ dependentTasksOutputFiles: '**/*.d.ts' })
    );
  });

  it('should not add dependentTasksOutputFiles when using @swc/jest', async () => {
    mockConfig({
      transform: { '^.+\\.ts$': '@swc/jest' },
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).not.toContainEqual(
      expect.objectContaining({ dependentTasksOutputFiles: '**/*.d.ts' })
    );
  });

  it('should add dependentTasksOutputFiles when ts-jest is inherited from a preset', async () => {
    await tempFs.createFiles({
      'jest.preset.js': `module.exports = { transform: { '^.+\\\\.ts$': 'ts-jest' } };`,
    });
    mockConfig({ preset: '../jest.preset.js' });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).toContainEqual({
      dependentTasksOutputFiles: '**/*.d.ts',
      transitive: true,
    });
  });

  it('should resolve <rootDir> in the ts-jest tsconfig option', async () => {
    await tempFs.createFiles({
      'proj/tsconfig.spec.json': JSON.stringify({
        compilerOptions: { isolatedModules: true },
      }),
    });
    mockConfig({
      transform: {
        '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.spec.json' }],
      },
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).not.toContainEqual(
      expect.objectContaining({ dependentTasksOutputFiles: '**/*.d.ts' })
    );
  });

  it('should follow the tsconfig extends chain to find isolatedModules', async () => {
    await tempFs.createFiles({
      'proj/tsconfig.json': JSON.stringify({
        compilerOptions: { isolatedModules: true },
      }),
      'proj/tsconfig.spec.json': JSON.stringify({
        extends: './tsconfig.json',
        compilerOptions: { types: ['jest'] },
      }),
    });
    mockConfig({
      transform: {
        '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.spec.json' }],
      },
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).not.toContainEqual(
      expect.objectContaining({ dependentTasksOutputFiles: '**/*.d.ts' })
    );
  });

  it('should treat verbatimModuleSyntax as implying isolatedModules', async () => {
    await tempFs.createFiles({
      'proj/tsconfig.json': JSON.stringify({
        compilerOptions: { verbatimModuleSyntax: true },
      }),
    });
    mockConfig({
      transform: {
        '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.json' }],
      },
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).not.toContainEqual(
      expect.objectContaining({ dependentTasksOutputFiles: '**/*.d.ts' })
    );
  });

  it('should respect last-entry precedence in multi-extends arrays', async () => {
    await tempFs.createFiles({
      'proj/tsconfig.isolated.json': JSON.stringify({
        compilerOptions: { isolatedModules: true },
      }),
      'proj/tsconfig.not-isolated.json': JSON.stringify({
        compilerOptions: { isolatedModules: false },
      }),
      'proj/tsconfig.spec.json': JSON.stringify({
        extends: ['./tsconfig.isolated.json', './tsconfig.not-isolated.json'],
      }),
    });
    mockConfig({
      transform: {
        '^.+\\.ts$': ['ts-jest', { tsconfig: 'tsconfig.spec.json' }],
      },
    });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).toContainEqual({
      dependentTasksOutputFiles: '**/*.d.ts',
      transitive: true,
    });
  });

  it('should not add dependentTasksOutputFiles when no transform is specified', async () => {
    mockConfig({});
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).not.toContainEqual(
      expect.objectContaining({ dependentTasksOutputFiles: '**/*.d.ts' })
    );
  });

  it('should not crash when preset fails to load', async () => {
    mockConfig({
      preset: '../nonexistent-preset.js',
      setupFiles: ['./local-setup.js'],
    });
    await tempFs.createFiles({ 'proj/local-setup.js': '' });
    const results = await createNodesFunction(
      ['proj/jest.config.js'],
      { targetName: 'test', disableJestRuntime: true },
      context
    );
    const inputs = getTestInputs(results);
    expect(inputs).toContainEqual('{projectRoot}/local-setup.js');
  });
});

function mockJestConfig(
  config: any,
  context: CreateNodesContext,
  configPath = 'proj/jest.config.js'
) {
  jest.mock(join(context.workspaceRoot, configPath), () => config, {
    virtual: true,
  });
}
