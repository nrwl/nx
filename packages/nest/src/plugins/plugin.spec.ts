import * as childProcess from 'node:child_process';
import { symlinkSync } from 'node:fs';
import { join } from 'node:path';
import * as devkitModule from '@nx/devkit';
import type { CreateNodesContext } from '@nx/devkit';
import { TS_SOLUTION_SETUP_TSCONFIG_INPUT } from '@nx/js/internal';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { createNodes } from './plugin';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  exec: vi.fn(),
  execSync: vi.fn(),
  spawn: vi.fn(),
  spawnSync: vi.fn(),
}));

vi.mock('@nx/devkit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@nx/devkit')>()),
  generateFiles: vi.fn(),
  formatFiles: vi.fn(),
  runTasksInSerial: vi.fn(),
}));

const defaultNestCliConfig = {
  $schema: 'https://json.schemastore.org/nest-cli',
  collection: '@nestjs/schematics',
  sourceRoot: 'src',
};

describe('@nx/nest/plugin', () => {
  const createNodesFunction = createNodes[1];
  let context: CreateNodesContext;
  let tempFs: TempFs;
  let cwd: string;

  beforeEach(() => {
    tempFs = new TempFs('nest-plugin-tests');
    cwd = process.cwd();
    process.chdir(tempFs.tempDir);
    context = {
      workspaceRoot: tempFs.tempDir,
      nxJsonConfiguration: {
        namedInputs: {
          default: ['{projectRoot}/**/*'],
          production: ['!{projectRoot}/**/*.spec.ts'],
        },
      },
    };

    vi.mocked(childProcess.execSync).mockImplementation(() => {
      throw new Error('execSync should not be called by @nx/nest/plugin');
    });
    vi.mocked(childProcess.spawn).mockImplementation(() => {
      throw new Error('spawn should not be called by @nx/nest/plugin');
    });
    vi.mocked(childProcess.spawnSync).mockImplementation(() => {
      throw new Error('spawnSync should not be called by @nx/nest/plugin');
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
    tempFs.cleanup();
    process.chdir(cwd);
  });

  it('detects a root Nest CLI project', async () => {
    await tempFs.createFiles(createNestProjectFiles('.'));

    const results = await createNodesFunction(['nest-cli.json'], {}, context);

    expect(results).toEqual([
      [
        'nest-cli.json',
        {
          projects: {
            '.': {
              root: '.',
              targets: {
                build: {
                  cache: true,
                  command: 'nest build',
                  dependsOn: ['^build'],
                  inputs: [
                    'production',
                    '^production',
                    {
                      externalDependencies: ['@nestjs/cli'],
                    },
                    TS_SOLUTION_SETUP_TSCONFIG_INPUT,
                  ],
                  metadata: {
                    description: 'Build the Nest project.',
                    technologies: ['nest'],
                  },
                  options: {
                    cwd: '.',
                  },
                  outputs: ['{projectRoot}/dist'],
                },
                start: {
                  command: 'nest start',
                  continuous: true,
                  metadata: {
                    description: 'Run the Nest project.',
                    technologies: ['nest'],
                  },
                  options: {
                    cwd: '.',
                  },
                },
              },
              metadata: {
                technologies: ['nest'],
              },
            },
          },
        },
      ],
    ]);
  });

  it('detects a nested Nest CLI project', async () => {
    await tempFs.createFiles(createNestProjectFiles('apps/api'));

    const results = await createNodesFunction(
      ['apps/api/nest-cli.json'],
      {},
      context
    );

    expect(results[0][1].projects?.['apps/api']).toMatchObject({
      root: 'apps/api',
      metadata: {
        technologies: ['nest'],
      },
    });
  });

  it('ignores nest-cli.json without package.json or project.json', async () => {
    await tempFs.createFiles({
      'tools/nest-cli.json': JSON.stringify(defaultNestCliConfig, null, 2),
    });

    const results = await createNodesFunction(
      ['tools/nest-cli.json'],
      {},
      context
    );

    expect(results).toEqual([]);
  });

  it('infers a build target', async () => {
    await tempFs.createFiles(createNestProjectFiles('apps/api'));

    const project = await createProject('apps/api/nest-cli.json');

    expect(project.targets.build).toBeDefined();
  });

  it('infers a start target', async () => {
    await tempFs.createFiles(createNestProjectFiles('apps/api'));

    const project = await createProject('apps/api/nest-cli.json');

    expect(project.targets.start).toBeDefined();
  });

  it('build target uses the Nest CLI command', async () => {
    await tempFs.createFiles(createNestProjectFiles('apps/api'));

    const project = await createProject('apps/api/nest-cli.json');

    expect(project.targets.build).toMatchObject({
      command: 'nest build',
      options: {
        cwd: 'apps/api',
      },
    });
  });

  it('start target uses the Nest CLI command', async () => {
    await tempFs.createFiles(createNestProjectFiles('apps/api'));

    const project = await createProject('apps/api/nest-cli.json');

    expect(project.targets.start).toMatchObject({
      command: 'nest start',
      continuous: true,
      options: {
        cwd: 'apps/api',
      },
    });
  });

  it('build target includes the root tsconfig input', async () => {
    await tempFs.createFiles(createNestProjectFiles('apps/api'));

    const project = await createProject('apps/api/nest-cli.json');

    expect(project.targets.build.inputs).toContainEqual(
      TS_SOLUTION_SETUP_TSCONFIG_INPUT
    );
  });

  it('build target falls back to dist when no tsconfig sets outDir', async () => {
    await tempFs.createFiles(createNestProjectFiles('apps/api'));

    const project = await createProject('apps/api/nest-cli.json');

    expect(project.targets.build.outputs).toEqual(['{projectRoot}/dist']);
  });

  it('build target follows the outDir of the resolved tsconfig', async () => {
    await tempFs.createFiles(
      createNestProjectFiles(
        'apps/api',
        {},
        { 'tsconfig.build.json': { compilerOptions: { outDir: 'build' } } }
      )
    );

    const project = await createProject('apps/api/nest-cli.json');

    expect(project.targets.build.outputs).toEqual(['{projectRoot}/build']);
  });

  it('build target follows an explicit tsConfigPath', async () => {
    await tempFs.createFiles(
      createNestProjectFiles(
        'apps/api',
        { compilerOptions: { tsConfigPath: 'tsconfig.app.json' } },
        {
          'tsconfig.app.json': { compilerOptions: { outDir: 'out-app' } },
          'tsconfig.build.json': { compilerOptions: { outDir: 'ignored' } },
        }
      )
    );

    const project = await createProject('apps/api/nest-cli.json');

    expect(project.targets.build.outputs).toEqual(['{projectRoot}/out-app']);
  });

  it('build target follows a tsc builder configPath', async () => {
    await tempFs.createFiles(
      createNestProjectFiles(
        'apps/api',
        {
          compilerOptions: {
            builder: {
              type: 'tsc',
              options: { configPath: 'tsconfig.ci.json' },
            },
          },
        },
        {
          'tsconfig.ci.json': { compilerOptions: { outDir: 'out-ci' } },
          'tsconfig.build.json': { compilerOptions: { outDir: 'ignored' } },
        }
      )
    );

    const project = await createProject('apps/api/nest-cli.json');

    expect(project.targets.build.outputs).toEqual(['{projectRoot}/out-ci']);
  });

  it.each([
    ['a webpack builder', { builder: 'webpack' }],
    ['a webpack builder object', { builder: { type: 'webpack' } }],
    ['the webpack flag', { webpack: true }],
    ['an rspack builder', { builder: 'rspack' }],
  ])(
    'build target uses the bundler default dist folder for %s',
    async (_, compilerOptions) => {
      await tempFs.createFiles(
        createNestProjectFiles(
          'apps/api',
          { compilerOptions },
          { 'tsconfig.build.json': { compilerOptions: { outDir: 'build' } } }
        )
      );

      const project = await createProject('apps/api/nest-cli.json');

      expect(project.targets.build.outputs).toEqual(['{projectRoot}/dist']);
    }
  );

  it.each([
    { builder: 'webpack', assets: ['**/*.txt'] },
    { builder: { type: 'rspack' }, assets: [{ include: '**/*.txt' }] },
  ])(
    'tracks both the bundle and separately copied assets for $builder',
    async (compilerOptions) => {
      await tempFs.createFiles(
        createNestProjectFiles(
          'apps/api',
          { compilerOptions },
          {
            'tsconfig.json': { compilerOptions: { outDir: 'compiled' } },
            'tsconfig.build.json': { extends: './tsconfig.json' },
          }
        )
      );

      const { targets } = await createProject('apps/api/nest-cli.json');
      expect(targets.build.outputs).toEqual([
        '{projectRoot}/dist',
        '{projectRoot}/compiled',
      ]);
      expect(targets.build.cache).toBe(true);
    }
  );

  it('uses explicit asset destinations without claiming the unused TypeScript output', async () => {
    await tempFs.createFiles(
      createNestProjectFiles(
        'apps/api',
        {
          compilerOptions: {
            webpack: true,
            assets: [
              { include: '**/*.txt', outDir: 'dist/data' },
              { include: '**/*.html', outDir: 'templates' },
            ],
          },
        },
        { 'tsconfig.build.json': { compilerOptions: { outDir: 'unused' } } }
      )
    );

    const { targets } = await createProject('apps/api/nest-cli.json');
    expect(targets.build.outputs).toEqual([
      '{projectRoot}/dist',
      '{projectRoot}/templates',
    ]);
  });

  it.each([
    { builder: 'webpack', webpackConfigPath: 'custom.js' },
    { builder: { type: 'rspack', options: { configPath: 'custom.js' } } },
    { builder: 'rspack' },
  ])(
    'does not guess outputs or run custom bundler config for $builder',
    async (compilerOptions) => {
      await tempFs.createFiles({
        ...createNestProjectFiles('apps/api', { compilerOptions }),
        'apps/api/custom.js': 'throw new Error("unexpected config load")',
        ...(compilerOptions.builder === 'rspack'
          ? {
              'apps/api/rspack.config.js':
                'throw new Error("unexpected config load")',
            }
          : {}),
      });

      const { targets } = await createProject('apps/api/nest-cli.json');
      expect(targets.build.cache).toBe(false);
      expect(targets.build.outputs).toEqual([]);
    }
  );

  it.each([
    { webpack: true },
    { builder: 'webpack' },
    { builder: 'rspack' },
    { builder: 'swc' },
  ])(
    'lets Nx hash optional builder dependencies for %o',
    async (compilerOptions) => {
      await tempFs.createFiles(
        createNestProjectFiles('apps/api', { compilerOptions })
      );

      const { targets } = await createProject('apps/api/nest-cli.json');
      expect(targets.build.inputs).toEqual([
        'production',
        '^production',
        TS_SOLUTION_SETUP_TSCONFIG_INPUT,
      ]);
    }
  );

  it('build target follows an outDir inherited through extends', async () => {
    await tempFs.createFiles(
      createNestProjectFiles(
        'apps/api',
        {},
        {
          'tsconfig.json': { compilerOptions: { outDir: 'from-base' } },
          'tsconfig.build.json': { extends: './tsconfig.json' },
        }
      )
    );

    const project = await createProject('apps/api/nest-cli.json');

    expect(project.targets.build.outputs).toEqual(['{projectRoot}/from-base']);
  });

  it('build target escapes the project root when outDir does', async () => {
    await tempFs.createFiles(
      createNestProjectFiles(
        'apps/api',
        {},
        {
          'tsconfig.build.json': {
            compilerOptions: { outDir: '../../dist/apps/api' },
          },
        }
      )
    );

    const project = await createProject('apps/api/nest-cli.json');

    expect(project.targets.build.outputs).toEqual([
      '{workspaceRoot}/dist/apps/api',
    ]);
  });

  it('build target handles an absolute outDir', async () => {
    await tempFs.createFiles(
      createNestProjectFiles(
        'apps/api',
        {},
        {
          'tsconfig.build.json': {
            compilerOptions: {
              outDir: join(tempFs.tempDir, 'dist', 'absolute-api'),
            },
          },
        }
      )
    );

    const project = await createProject('apps/api/nest-cli.json');

    expect(project.targets.build.outputs).toEqual([
      '{workspaceRoot}/dist/absolute-api',
    ]);
  });

  it('custom buildTargetName works', async () => {
    await tempFs.createFiles(createNestProjectFiles('apps/api'));

    const project = await createProject('apps/api/nest-cli.json', {
      buildTargetName: 'compile',
    });

    expect(project.targets.compile).toMatchObject({
      command: 'nest build',
      dependsOn: ['^compile'],
    });
    expect(project.targets.build).toBeUndefined();
  });

  it('custom startTargetName works', async () => {
    await tempFs.createFiles(createNestProjectFiles('apps/api'));

    const project = await createProject('apps/api/nest-cli.json', {
      startTargetName: 'dev',
    });

    expect(project.targets.dev).toMatchObject({
      command: 'nest start',
      continuous: true,
    });
    expect(project.targets.start).toBeUndefined();
  });

  it('deprecated serveTargetName still works', async () => {
    await tempFs.createFiles(createNestProjectFiles('apps/api'));

    const project = await createProject('apps/api/nest-cli.json', {
      serveTargetName: 'dev',
    });

    expect(project.targets.dev).toMatchObject({
      command: 'nest start',
      continuous: true,
    });
    expect(project.targets.start).toBeUndefined();
  });

  it('detects a Nest project when project.json is present', async () => {
    const files = createNestProjectFiles('apps/api');
    delete files['apps/api/package.json'];
    files['apps/api/project.json'] = JSON.stringify({ name: 'api' }, null, 2);

    await tempFs.createFiles(files);

    const project = await createProject('apps/api/nest-cli.json');

    expect(project.root).toBe('apps/api');
  });

  it('does not infer a test target', async () => {
    await tempFs.createFiles(createNestProjectFiles('apps/api'));

    const project = await createProject('apps/api/nest-cli.json');

    expect(project.targets.test).toBeUndefined();
  });

  it('does not infer a lint target', async () => {
    await tempFs.createFiles(createNestProjectFiles('apps/api'));

    const project = await createProject('apps/api/nest-cli.json');

    expect(project.targets.lint).toBeUndefined();
  });

  it('does not execute a Nest CLI process', async () => {
    await tempFs.createFiles(createNestProjectFiles('apps/api'));

    await createProject('apps/api/nest-cli.json');

    expect(childProcess.exec).not.toHaveBeenCalled();
    expect(childProcess.execSync).not.toHaveBeenCalled();
    expect(childProcess.spawn).not.toHaveBeenCalled();
    expect(childProcess.spawnSync).not.toHaveBeenCalled();
  });

  it('does not execute a package manager', async () => {
    await tempFs.createFiles({
      ...createNestProjectFiles('apps/api'),
      'package-lock.json': '{}',
      'pnpm-lock.yaml': 'lockfileVersion: 9.0',
    });

    await createProject('apps/api/nest-cli.json');

    expect(childProcess.exec).not.toHaveBeenCalled();
    expect(childProcess.execSync).not.toHaveBeenCalled();
    expect(childProcess.spawn).not.toHaveBeenCalled();
    expect(childProcess.spawnSync).not.toHaveBeenCalled();
  });

  it('does not invoke generators', async () => {
    await tempFs.createFiles(createNestProjectFiles('apps/api'));

    await createProject('apps/api/nest-cli.json');

    expect(devkitModule.generateFiles).not.toHaveBeenCalled();
    expect(devkitModule.formatFiles).not.toHaveBeenCalled();
    expect(devkitModule.runTasksInSerial).not.toHaveBeenCalled();
  });

  it('invalidates inferred outputs when an inherited config outside the project changes', async () => {
    await tempFs.createFiles({
      ...createNestProjectFiles(
        'apps/api',
        {},
        {
          'tsconfig.build.json': { extends: '../../tsconfig.base.json' },
        }
      ),
      'tsconfig.base.json': JSON.stringify({
        compilerOptions: { outDir: 'dist/first' },
      }),
    });

    const first = await createProject('apps/api/nest-cli.json');
    expect(first.targets.build.outputs).toEqual(['{workspaceRoot}/dist/first']);

    tempFs.writeFile(
      'tsconfig.base.json',
      JSON.stringify({
        compilerOptions: { outDir: 'dist/second' },
      })
    );

    const second = await createProject('apps/api/nest-cli.json');
    expect(second.targets.build.outputs).toEqual([
      '{workspaceRoot}/dist/second',
    ]);
    expect(second.targets.build.inputs).toContain(
      '{workspaceRoot}/tsconfig.base.json'
    );
    expect(second.targets.build.cache).toBe(true);
  });

  it('tracks all configs in array and transitive extends chains', async () => {
    await tempFs.createFiles({
      ...createNestProjectFiles(
        'apps/api',
        {},
        {
          'tsconfig.build.json': {
            extends: [
              '../../tsconfig.base.json',
              '../../configs/tsconfig.json',
            ],
          },
        }
      ),
      'tsconfig.base.json': '{}',
      'configs/tsconfig.json': JSON.stringify({ extends: './parent.json' }),
      'configs/parent.json': JSON.stringify({
        compilerOptions: { outDir: '../dist/first' },
      }),
    });

    const first = await createProject('apps/api/nest-cli.json');
    expect(first.targets.build.inputs).toEqual(
      expect.arrayContaining([
        '{workspaceRoot}/tsconfig.base.json',
        '{workspaceRoot}/configs/tsconfig.json',
        '{workspaceRoot}/configs/parent.json',
      ])
    );
    expect(first.targets.build.outputs).toEqual(['{workspaceRoot}/dist/first']);

    tempFs.writeFile(
      'configs/parent.json',
      JSON.stringify({
        compilerOptions: { outDir: '../dist/second' },
      })
    );
    const second = await createProject('apps/api/nest-cli.json');
    expect(second.targets.build.outputs).toEqual([
      '{workspaceRoot}/dist/second',
    ]);
  });

  it('does not track unrelated configs outside the project', async () => {
    await tempFs.createFiles({
      ...createNestProjectFiles('apps/api'),
      'tsconfig.unused.json': JSON.stringify({
        compilerOptions: { outDir: 'unused' },
      }),
    });

    const project = await createProject('apps/api/nest-cli.json');
    expect(project.targets.build.inputs).not.toContain(
      '{workspaceRoot}/tsconfig.unused.json'
    );
    expect(project.targets.build.outputs).toEqual(['{projectRoot}/dist']);
    expect(project.targets.build.cache).toBe(true);
  });

  it('tracks package-form extends as an external dependency', async () => {
    await tempFs.createFiles({
      ...createNestProjectFiles(
        'apps/api',
        {},
        {
          'tsconfig.build.json': { extends: '@test/config/base.json' },
        }
      ),
      'node_modules/@test/config/package.json': JSON.stringify({
        name: '@test/config',
        version: '1.0.0',
      }),
      'node_modules/@test/config/base.json': JSON.stringify({
        compilerOptions: { strict: true },
      }),
    });

    const project = await createProject('apps/api/nest-cli.json');
    expect(project.targets.build.inputs).toContainEqual({
      externalDependencies: ['@nestjs/cli', '@test/config'],
    });
    expect(project.targets.build.inputs).not.toContain(
      '{workspaceRoot}/node_modules/@test/config/base.json'
    );
    expect(project.targets.build.cache).toBe(true);
  });

  it('disables build caching for inherited configs outside the workspace', async () => {
    const outside = new TempFs('nest-external-config', false);
    try {
      await outside.createFiles({
        'base.json': JSON.stringify({ compilerOptions: { strict: true } }),
      });
      await tempFs.createFiles(
        createNestProjectFiles(
          'apps/api',
          {},
          {
            'tsconfig.build.json': {
              extends: join(outside.tempDir, 'base.json'),
            },
          }
        )
      );

      const project = await createProject('apps/api/nest-cli.json');
      expect(project.targets.build.cache).toBe(false);
      expect(project.targets.build.inputs).not.toEqual(
        expect.arrayContaining([expect.stringContaining('{workspaceRoot}/..')])
      );
    } finally {
      outside.cleanup();
    }
  });

  it('infers the same build target when the workspace root is a symlink', async () => {
    const links = new TempFs('nest-workspace-link', false);
    try {
      await tempFs.createFiles({
        ...createNestProjectFiles(
          'apps/api',
          {},
          {
            'tsconfig.build.json': { extends: '../../tsconfig.base.json' },
          }
        ),
        'tsconfig.base.json': JSON.stringify({
          compilerOptions: { outDir: 'dist/api' },
        }),
      });
      const linkedWorkspaceRoot = join(links.tempDir, 'workspace');
      symlinkSync(tempFs.tempDir, linkedWorkspaceRoot);

      const direct = await createProject('apps/api/nest-cli.json');
      context = { ...context, workspaceRoot: linkedWorkspaceRoot };
      const linked = await createProject('apps/api/nest-cli.json');

      expect(linked.targets.build).toEqual(direct.targets.build);
      expect(linked.targets.build.cache).toBe(true);
      expect(linked.targets.build.inputs).toContain(
        '{workspaceRoot}/tsconfig.base.json'
      );
    } finally {
      links.cleanup();
    }
  });

  it('disables build caching for configs outside a symlinked workspace root', async () => {
    const links = new TempFs('nest-workspace-link', false);
    const outside = new TempFs('nest-external-config', false);
    try {
      await outside.createFiles({ 'base.json': '{}' });
      await tempFs.createFiles(
        createNestProjectFiles(
          'apps/api',
          {},
          {
            'tsconfig.build.json': {
              extends: join(outside.tempDir, 'base.json'),
            },
          }
        )
      );
      const linkedWorkspaceRoot = join(links.tempDir, 'workspace');
      symlinkSync(tempFs.tempDir, linkedWorkspaceRoot);
      context = { ...context, workspaceRoot: linkedWorkspaceRoot };

      const project = await createProject('apps/api/nest-cli.json');
      expect(project.targets.build.cache).toBe(false);
    } finally {
      outside.cleanup();
      links.cleanup();
    }
  });

  async function createProject(
    configFilePath: string,
    options: Record<string, string> = {}
  ) {
    const results = await createNodesFunction(
      [configFilePath],
      options,
      context
    );
    const projectRoot =
      configFilePath === 'nest-cli.json'
        ? '.'
        : configFilePath.replace('/nest-cli.json', '');
    const project = results[0][1].projects?.[projectRoot];
    if (!project?.targets) {
      throw new Error(`Expected targets for ${projectRoot}`);
    }
    return { ...project, targets: project.targets };
  }
});

function createNestProjectFiles(
  projectRoot: string,
  nestCliConfig: Record<string, unknown> = {},
  tsConfigs: Record<string, unknown> = {}
): Record<string, string> {
  const root = projectRoot === '.' ? '' : `${projectRoot}/`;
  const extraTsConfigs = Object.fromEntries(
    Object.entries(tsConfigs).map(([name, contents]) => [
      `${root}${name}`,
      JSON.stringify(contents, null, 2),
    ])
  );

  return {
    [`${root}nest-cli.json`]: JSON.stringify(
      {
        ...defaultNestCliConfig,
        ...nestCliConfig,
      },
      null,
      2
    ),
    [`${root}package.json`]: JSON.stringify(
      {
        name: projectRoot === '.' ? 'workspace-root' : 'api',
      },
      null,
      2
    ),
    [`${root}src/main.ts`]: 'console.log("nest");\n',
    [`${root}tsconfig.json`]: '{}\n',
    [`${root}tsconfig.build.json`]: '{}\n',
    ...extraTsConfigs,
  };
}
