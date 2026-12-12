import type { MockedFunction } from 'vitest';
import { type ExecutorContext } from '@nx/devkit/executors';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  generatePrunedDeployOutput,
  getWorkspacePackagesFromGraph,
} from '@nx/devkit/internals/js';
import { getCatalogManager } from '@nx/devkit/internals/workspace';
import { type PackageJson } from '@nx/devkit/internals/utils';
import pruneLockfileExecutor, {
  resolveCatalogReferences,
} from './prune-lockfile';

// The executor reads `workspaceRoot` from `@nx/devkit`, which is captured at
// module load and isn't updated by `TempFs.setWorkspaceRoot`. Point it at the
// per-test temp dir via a getter; everything else stays real.
let mockWorkspaceRoot = '';
vi.mock('@nx/devkit/workspace', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/workspace')),
  get workspaceRoot() {
    return mockWorkspaceRoot;
  },
}));

vi.mock('@nx/devkit/internals/workspace', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/internals/workspace')),
  getCatalogManager: vi.fn(),
}));

// The real entry point reads the workspace's own root lockfile, which no temp
// fixture provides; stub it with the contract the executor depends on.
vi.mock('nx/src/plugins/js/lock-file/lock-file', async () => {
  const { stripPrunedLockfilePnpmConfig } = await vi.importActual<any>(
    'nx/src/plugins/js/lock-file/pruned-output'
  );
  return {
    ...(await vi.importActual<any>('nx/src/plugins/js/lock-file/lock-file')),
    generatePrunedDeployOutput: vi.fn((packageJson) => {
      // a successful prune strips the manifest's baked pnpm config, and the
      // executor writes the manifest afterwards
      stripPrunedLockfilePnpmConfig(packageJson);
    }),
  };
});
vi.mock(
  'nx/src/plugins/js/utils/get-workspace-packages-from-graph',
  async () => ({
    ...(await vi.importActual<any>(
      'nx/src/plugins/js/utils/get-workspace-packages-from-graph'
    )),
    getWorkspacePackagesFromGraph: vi.fn(() => new Map()),
  })
);

const PROJECT_ROOT = 'apps/app';

describe('pruneLockfileExecutor - allowScripts', () => {
  let tempFs: TempFs;

  beforeEach(() => {
    tempFs = new TempFs('prune-lockfile');
    mockWorkspaceRoot = tempFs.tempDir;
  });

  afterEach(() => {
    tempFs.cleanup();
    vi.clearAllMocks();
  });

  function setupWorkspace(
    rootPackageJson: PackageJson,
    projectPackageJson: PackageJson
  ) {
    tempFs.createFilesSync({
      'package.json': JSON.stringify(rootPackageJson),
      'package-lock.json': JSON.stringify({ name: 'root', lockfileVersion: 3 }),
      [`${PROJECT_ROOT}/package.json`]: JSON.stringify(projectPackageJson),
    });
    tempFs.createDirSync('dist/app');
  }

  async function runExecutor() {
    return pruneLockfileExecutor(
      {
        buildTarget: 'app:build',
        outputPath: join(tempFs.tempDir, 'dist/app'),
      },
      {
        root: tempFs.tempDir,
        cwd: tempFs.tempDir,
        isVerbose: false,
        projectGraph: {
          nodes: {
            app: { name: 'app', type: 'app', data: { root: PROJECT_ROOT } },
          },
          dependencies: {},
          externalNodes: {},
        },
      } as unknown as ExecutorContext
    );
  }

  function readGeneratedPackageJson(): PackageJson {
    return JSON.parse(
      readFileSync(join(tempFs.tempDir, 'dist', 'app', 'package.json'), 'utf-8')
    );
  }

  it('generates the deploy output before writing the manifest', async () => {
    setupWorkspace(
      { name: 'root', version: '0.0.0' },
      { name: 'app', version: '0.0.1' }
    );

    await runExecutor();

    expect(generatePrunedDeployOutput).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'app' }),
      expect.objectContaining({ nodes: expect.any(Object) }),
      PROJECT_ROOT,
      {
        outputDirectory: join(tempFs.tempDir, 'dist/app'),
        packageManager: 'npm',
        workspaceRoot: tempFs.tempDir,
      }
    );
  });

  it('copies the root allowScripts verbatim regardless of key shape', async () => {
    setupWorkspace(
      {
        name: 'root',
        version: '0.0.0',
        allowScripts: {
          'esbuild@0.19.0': true,
          sharp: true,
          'node-sass': false,
          '@scope/pkg@1.0.0': true,
          'org/repo#main': true,
          'git@github.com:org/repo.git': true,
          'file:../local-pkg': true,
          'https://example.com/a.tgz': true,
        },
      },
      { name: 'app', version: '0.0.1' }
    );

    await runExecutor();

    expect(readGeneratedPackageJson().allowScripts).toEqual({
      'esbuild@0.19.0': true,
      sharp: true,
      'node-sass': false,
      '@scope/pkg@1.0.0': true,
      'org/repo#main': true,
      'git@github.com:org/repo.git': true,
      'file:../local-pkg': true,
      'https://example.com/a.tgz': true,
    });
  });

  it('merges root and project allowScripts, with project winning on conflict', async () => {
    setupWorkspace(
      {
        name: 'root',
        version: '0.0.0',
        allowScripts: { sharp: true, esbuild: true },
      },
      { name: 'app', version: '0.0.1', allowScripts: { sharp: false } }
    );

    await runExecutor();

    expect(readGeneratedPackageJson().allowScripts).toEqual({
      sharp: false,
      esbuild: true,
    });
  });

  it('leaves the project allowScripts untouched when the root has none', async () => {
    setupWorkspace(
      { name: 'root', version: '0.0.0' },
      { name: 'app', version: '0.0.1', allowScripts: { foo: true } }
    );

    await runExecutor();

    expect(readGeneratedPackageJson().allowScripts).toEqual({ foo: true });
  });

  it('omits allowScripts when neither the root nor the project define it', async () => {
    setupWorkspace(
      { name: 'root', version: '0.0.0' },
      { name: 'app', version: '0.0.1' }
    );

    await runExecutor();

    expect(readGeneratedPackageJson().allowScripts).toBeUndefined();
  });
});

describe('pruneLockfileExecutor - workspace module dependencies', () => {
  const mockGetWorkspacePackages =
    getWorkspacePackagesFromGraph as MockedFunction<
      typeof getWorkspacePackagesFromGraph
    >;
  let tempFs: TempFs;

  beforeEach(() => {
    tempFs = new TempFs('prune-lockfile');
    mockWorkspaceRoot = tempFs.tempDir;
  });

  afterEach(() => {
    tempFs.cleanup();
    vi.clearAllMocks();
  });

  it('rewrites only graph workspace packages, leaving non-workspace file: deps alone', async () => {
    tempFs.createFilesSync({
      'package.json': JSON.stringify({ name: 'root', version: '0.0.0' }),
      'package-lock.json': JSON.stringify({ name: 'root', lockfileVersion: 3 }),
      [`${PROJECT_ROOT}/package.json`]: JSON.stringify({
        name: 'app',
        version: '0.0.1',
        dependencies: {
          '@myorg/lib': 'workspace:*',
          vendored: 'file:./vendor/vendored.tgz',
          lodash: '^4.17.21',
        },
      }),
    });
    tempFs.createDirSync('dist/app');

    // Only @myorg/lib is an actual workspace project in the graph.
    mockGetWorkspacePackages.mockReturnValueOnce(
      new Map([['@myorg/lib', { data: { root: 'libs/lib' } } as any]])
    );

    await pruneLockfileExecutor(
      {
        buildTarget: 'app:build',
        outputPath: join(tempFs.tempDir, 'dist/app'),
      },
      {
        root: tempFs.tempDir,
        cwd: tempFs.tempDir,
        isVerbose: false,
        projectGraph: {
          nodes: {
            app: { name: 'app', type: 'app', data: { root: PROJECT_ROOT } },
          },
          dependencies: {},
          externalNodes: {},
        },
      } as unknown as ExecutorContext
    );

    const generated: PackageJson = JSON.parse(
      readFileSync(join(tempFs.tempDir, 'dist', 'app', 'package.json'), 'utf-8')
    );
    expect(generated.dependencies).toEqual({
      // a real workspace project -> rewritten to its copied directory
      '@myorg/lib': 'file:./workspace_modules/@myorg/lib',
      // a non-workspace local file: dep -> left untouched
      vendored: 'file:./vendor/vendored.tgz',
      // a registry dep -> left untouched
      lodash: '^4.17.21',
    });
  });

  it('rewrites workspace packages declared under optionalDependencies', async () => {
    tempFs.createFilesSync({
      'package.json': JSON.stringify({ name: 'root', version: '0.0.0' }),
      'package-lock.json': JSON.stringify({ name: 'root', lockfileVersion: 3 }),
      [`${PROJECT_ROOT}/package.json`]: JSON.stringify({
        name: 'app',
        version: '0.0.1',
        dependencies: { lodash: '^4.17.21' },
        optionalDependencies: { '@myorg/optional-lib': 'workspace:*' },
      }),
    });
    tempFs.createDirSync('dist/app');

    mockGetWorkspacePackages.mockReturnValueOnce(
      new Map([
        ['@myorg/optional-lib', { data: { root: 'libs/optional-lib' } } as any],
      ])
    );

    await pruneLockfileExecutor(
      {
        buildTarget: 'app:build',
        outputPath: join(tempFs.tempDir, 'dist/app'),
      },
      {
        root: tempFs.tempDir,
        cwd: tempFs.tempDir,
        isVerbose: false,
        projectGraph: {
          nodes: {
            app: { name: 'app', type: 'app', data: { root: PROJECT_ROOT } },
          },
          dependencies: {},
          externalNodes: {},
        },
      } as unknown as ExecutorContext
    );

    const generated: PackageJson = JSON.parse(
      readFileSync(join(tempFs.tempDir, 'dist', 'app', 'package.json'), 'utf-8')
    );
    // a workspace project under optionalDependencies -> rewritten to its copy
    expect(generated.optionalDependencies).toEqual({
      '@myorg/optional-lib': 'file:./workspace_modules/@myorg/optional-lib',
    });
    // a registry dep in dependencies is left untouched
    expect(generated.dependencies).toEqual({ lodash: '^4.17.21' });
  });

  it('rewrites workspace packages declared under devDependencies', async () => {
    tempFs.createFilesSync({
      'package.json': JSON.stringify({ name: 'root', version: '0.0.0' }),
      'package-lock.json': JSON.stringify({ name: 'root', lockfileVersion: 3 }),
      [`${PROJECT_ROOT}/package.json`]: JSON.stringify({
        name: 'app',
        version: '0.0.1',
        dependencies: { lodash: '^4.17.21' },
        devDependencies: { '@myorg/dev-lib': 'workspace:*' },
      }),
    });
    tempFs.createDirSync('dist/app');

    mockGetWorkspacePackages.mockReturnValueOnce(
      new Map([['@myorg/dev-lib', { data: { root: 'libs/dev-lib' } } as any]])
    );

    await pruneLockfileExecutor(
      {
        buildTarget: 'app:build',
        outputPath: join(tempFs.tempDir, 'dist/app'),
      },
      {
        root: tempFs.tempDir,
        cwd: tempFs.tempDir,
        isVerbose: false,
        projectGraph: {
          nodes: {
            app: { name: 'app', type: 'app', data: { root: PROJECT_ROOT } },
          },
          dependencies: {},
          externalNodes: {},
        },
      } as unknown as ExecutorContext
    );

    const generated: PackageJson = JSON.parse(
      readFileSync(join(tempFs.tempDir, 'dist', 'app', 'package.json'), 'utf-8')
    );
    // a workspace project under devDependencies -> rewritten to its copy so
    // pnpm install --frozen-lockfile does not fail on the workspace:* spec (#35425)
    expect(generated.devDependencies).toEqual({
      '@myorg/dev-lib': 'file:./workspace_modules/@myorg/dev-lib',
    });
    // a registry dep in dependencies is left untouched
    expect(generated.dependencies).toEqual({ lodash: '^4.17.21' });
  });

  it('moves workspace packages declared under peerDependencies into dependencies', async () => {
    tempFs.createFilesSync({
      'package.json': JSON.stringify({ name: 'root', version: '0.0.0' }),
      'package-lock.json': JSON.stringify({ name: 'root', lockfileVersion: 3 }),
      [`${PROJECT_ROOT}/package.json`]: JSON.stringify({
        name: 'app',
        version: '0.0.1',
        dependencies: { lodash: '^4.17.21' },
        peerDependencies: { '@myorg/peer-lib': 'workspace:*' },
        peerDependenciesMeta: { '@myorg/peer-lib': { optional: true } },
      }),
    });
    tempFs.createDirSync('dist/app');

    mockGetWorkspacePackages.mockReturnValueOnce(
      new Map([['@myorg/peer-lib', { data: { root: 'libs/peer-lib' } } as any]])
    );

    await pruneLockfileExecutor(
      {
        buildTarget: 'app:build',
        outputPath: join(tempFs.tempDir, 'dist/app'),
      },
      {
        root: tempFs.tempDir,
        cwd: tempFs.tempDir,
        isVerbose: false,
        projectGraph: {
          nodes: {
            app: { name: 'app', type: 'app', data: { root: PROJECT_ROOT } },
          },
          dependencies: {},
          externalNodes: {},
        },
      } as unknown as ExecutorContext
    );

    const generated: PackageJson = JSON.parse(
      readFileSync(join(tempFs.tempDir, 'dist', 'app', 'package.json'), 'utf-8')
    );
    // pnpm rejects a file: spec under peerDependencies, so a peer-declared
    // workspace project is moved into dependencies (installed as a regular dep);
    // a workspace:* spec, or a file: spec left under peer, fails the install.
    expect(generated.dependencies).toEqual({
      lodash: '^4.17.21',
      '@myorg/peer-lib': 'file:./workspace_modules/@myorg/peer-lib',
    });
    expect(generated.peerDependencies).toBeUndefined();
    // the orphaned optional marker for the moved module is dropped
    expect(generated.peerDependenciesMeta).toBeUndefined();
  });

  it('moves a required (non-optional) peer workspace package into dependencies', async () => {
    tempFs.createFilesSync({
      'package.json': JSON.stringify({ name: 'root', version: '0.0.0' }),
      'package-lock.json': JSON.stringify({ name: 'root', lockfileVersion: 3 }),
      // A required peer carries no peerDependenciesMeta entry.
      [`${PROJECT_ROOT}/package.json`]: JSON.stringify({
        name: 'app',
        version: '0.0.1',
        dependencies: { lodash: '^4.17.21' },
        peerDependencies: { '@myorg/peer-lib': 'workspace:*' },
      }),
    });
    tempFs.createDirSync('dist/app');

    mockGetWorkspacePackages.mockReturnValueOnce(
      new Map([['@myorg/peer-lib', { data: { root: 'libs/peer-lib' } } as any]])
    );

    await pruneLockfileExecutor(
      {
        buildTarget: 'app:build',
        outputPath: join(tempFs.tempDir, 'dist/app'),
      },
      {
        root: tempFs.tempDir,
        cwd: tempFs.tempDir,
        isVerbose: false,
        projectGraph: {
          nodes: {
            app: { name: 'app', type: 'app', data: { root: PROJECT_ROOT } },
          },
          dependencies: {},
          externalNodes: {},
        },
      } as unknown as ExecutorContext
    );

    const generated: PackageJson = JSON.parse(
      readFileSync(join(tempFs.tempDir, 'dist', 'app', 'package.json'), 'utf-8')
    );
    expect(generated.dependencies).toEqual({
      lodash: '^4.17.21',
      '@myorg/peer-lib': 'file:./workspace_modules/@myorg/peer-lib',
    });
    expect(generated.peerDependencies).toBeUndefined();
    expect(generated.peerDependenciesMeta).toBeUndefined();
  });

  it.each<{
    lockFile: string | null;
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  }>([
    {
      lockFile: 'bun.lock',
      dependencies: {
        '@myorg/a': 'file:./workspace_modules/@myorg/a',
        '@myorg/b': 'file:./workspace_modules/@myorg/b',
        '@myorg/c': 'file:./workspace_modules/@myorg/c',
        avend: 'file:../../libs/a/vendor/avend',
        lodash: '^4.17.21',
        shared: 'file:../../vendor/shared',
        util: 'file:../../vendor/util',
      },
      devDependencies: {
        '@myorg/t': 'file:./workspace_modules/@myorg/t',
        '@myorg/u': 'file:./workspace_modules/@myorg/u',
        uvend: 'file:../../libs/u/vendor/uvend',
      },
      optionalDependencies: { aopt: 'file:../../libs/a/vendor/aopt' },
    },
    // a Bun workspace without the text bun.lock, on bun.lockb or with no lockfile
    ...['bun.lockb', null].map((lockFile) => ({
      lockFile,
      dependencies: {
        '@myorg/a': 'file:./workspace_modules/@myorg/a',
        '@myorg/b': 'file:./workspace_modules/@myorg/b',
        '@myorg/c': 'file:./workspace_modules/@myorg/c',
        lodash: '^4.17.21',
      },
      devDependencies: {
        '@myorg/t': 'file:./workspace_modules/@myorg/t',
        '@myorg/u': 'file:./workspace_modules/@myorg/u',
      },
    })),
    {
      lockFile: 'package-lock.json',
      dependencies: {
        '@myorg/a': 'file:./workspace_modules/@myorg/a',
        lodash: '^4.17.21',
      },
      devDependencies: {
        '@myorg/b': 'file:./workspace_modules/@myorg/b',
        '@myorg/t': 'file:./workspace_modules/@myorg/t',
      },
    },
  ])(
    'declares the workspace modules other modules depend on only for Bun, and their vendored packages only with bun.lock ($lockFile)',
    async ({
      lockFile,
      dependencies,
      devDependencies,
      optionalDependencies,
    }) => {
      const module = (
        name: string,
        deps: Record<string, string> = {},
        optionalDeps?: Record<string, string>
      ) =>
        JSON.stringify({
          name,
          version: '1.0.0',
          dependencies: deps,
          optionalDependencies: optionalDeps,
        });
      tempFs.createFilesSync({
        'package.json': JSON.stringify({ name: 'root', version: '0.0.0' }),
        ...(lockFile ? { [lockFile]: '{}' } : {}),
        [`${PROJECT_ROOT}/package.json`]: JSON.stringify({
          name: 'app',
          version: '0.0.1',
          dependencies: { '@myorg/a': 'workspace:*', lodash: '^4.17.21' },
          // b is also reached from a, so a production install needs it
          devDependencies: {
            '@myorg/b': 'workspace:*',
            '@myorg/t': 'workspace:*',
          },
        }),
        'libs/a/package.json': module(
          '@myorg/a',
          {
            '@myorg/b': 'workspace:*',
            '@myorg/c': 'workspace:*',
            avend: 'file:./vendor/avend',
          },
          { aopt: 'file:./vendor/aopt' }
        ),
        // a vendored package named like the workspace package util
        'libs/b/package.json': module(
          '@myorg/b',
          { util: 'file:../../vendor/util' },
          // c, which a visits after b, requires it
          { shared: 'file:../../vendor/shared' }
        ),
        'libs/util/package.json': module('util', {
          uvend2: 'file:./vendor/uvend2',
        }),
        // the app's own lodash wins
        'libs/c/package.json': module('@myorg/c', {
          lodash: 'file:../../vendor/lodash',
          shared: 'file:../../vendor/shared',
        }),
        'libs/t/package.json': module('@myorg/t', {
          '@myorg/u': 'workspace:*',
        }),
        // u's optional uopt is left out: only devDependencies reach u
        'libs/u/package.json': module(
          '@myorg/u',
          { uvend: 'file:vendor/uvend' },
          { uopt: 'file:./vendor/uopt' }
        ),
      });
      tempFs.createDirSync('dist/app');
      const workspacePackages = new Map([
        ...['a', 'b', 'c', 't', 'u'].map((name): [string, any] => [
          `@myorg/${name}`,
          { data: { root: `libs/${name}` } },
        ]),
        ['util', { data: { root: 'libs/util' } }],
      ]);
      mockGetWorkspacePackages.mockReturnValue(workspacePackages);
      if (!lockFile) {
        // with no lockfile, the invoking package manager decides
        vi.stubEnv('npm_config_user_agent', 'bun/1.4.4');
      }
      try {
        await pruneLockfileExecutor(
          {
            buildTarget: 'app:build',
            outputPath: join(tempFs.tempDir, 'dist/app'),
          },
          {
            root: tempFs.tempDir,
            cwd: tempFs.tempDir,
            isVerbose: false,
            projectGraph: {
              nodes: {
                app: { name: 'app', type: 'app', data: { root: PROJECT_ROOT } },
              },
              dependencies: {},
              externalNodes: {},
            },
          } as unknown as ExecutorContext
        );
      } finally {
        mockGetWorkspacePackages.mockReturnValue(new Map());
        vi.unstubAllEnvs();
      }

      const generated: PackageJson = JSON.parse(
        readFileSync(
          join(tempFs.tempDir, 'dist', 'app', 'package.json'),
          'utf-8'
        )
      );
      expect(generated.dependencies).toEqual(dependencies);
      expect(generated.devDependencies).toEqual(devDependencies);
      expect(generated.optionalDependencies).toEqual(optionalDependencies);
    }
  );

  it.each(['bun.lock', 'pnpm-lock.yaml'])(
    'leaves a vendored package named like a workspace package alone (%s)',
    async (lockFile) => {
      tempFs.createFilesSync({
        'package.json': JSON.stringify({ name: 'root', version: '0.0.0' }),
        [lockFile]: '{}',
        [`${PROJECT_ROOT}/package.json`]: JSON.stringify({
          name: 'app',
          version: '0.0.1',
          dependencies: {
            '@myorg/a': 'workspace:*',
            util: 'file:../../vendor/util',
          },
        }),
        'libs/a/package.json': JSON.stringify({
          name: '@myorg/a',
          version: '1.0.0',
        }),
        'libs/util/package.json': JSON.stringify({
          name: 'util',
          version: '1.0.0',
          dependencies: { uvend: 'file:./vendor/uvend' },
        }),
      });
      tempFs.createDirSync('dist/app');
      mockGetWorkspacePackages.mockReturnValue(
        new Map<string, any>([
          ['@myorg/a', { data: { root: 'libs/a' } }],
          ['util', { data: { root: 'libs/util' } }],
        ])
      );
      try {
        await pruneLockfileExecutor(
          {
            buildTarget: 'app:build',
            outputPath: join(tempFs.tempDir, 'dist/app'),
          },
          {
            root: tempFs.tempDir,
            cwd: tempFs.tempDir,
            isVerbose: false,
            projectGraph: {
              nodes: {
                app: { name: 'app', type: 'app', data: { root: PROJECT_ROOT } },
              },
              dependencies: {},
              externalNodes: {},
            },
          } as unknown as ExecutorContext
        );
      } finally {
        mockGetWorkspacePackages.mockReturnValue(new Map());
      }

      const generated: PackageJson = JSON.parse(
        readFileSync(
          join(tempFs.tempDir, 'dist', 'app', 'package.json'),
          'utf-8'
        )
      );
      expect(generated.dependencies).toEqual({
        '@myorg/a': 'file:./workspace_modules/@myorg/a',
        util: 'file:../../vendor/util',
      });
    }
  );

  it('writes the manifest after the deploy output rewrites it', async () => {
    tempFs.createFilesSync({
      'package.json': JSON.stringify({ name: 'root', version: '0.0.0' }),
      'package-lock.json': JSON.stringify({ name: 'root', lockfileVersion: 3 }),
      [`${PROJECT_ROOT}/package.json`]: JSON.stringify({
        name: 'app',
        version: '0.0.1',
        dependencies: { lodash: '^4.17.21' },
        pnpm: { overrides: { lodash: '4.17.21' } },
      }),
    });
    tempFs.createDirSync('dist/app');

    await pruneLockfileExecutor(
      {
        buildTarget: 'app:build',
        outputPath: join(tempFs.tempDir, 'dist/app'),
      },
      {
        root: tempFs.tempDir,
        cwd: tempFs.tempDir,
        isVerbose: false,
        projectGraph: {
          nodes: {
            app: { name: 'app', type: 'app', data: { root: PROJECT_ROOT } },
          },
          dependencies: {},
          externalNodes: {},
        },
      } as unknown as ExecutorContext
    );

    const generated: PackageJson = JSON.parse(
      readFileSync(join(tempFs.tempDir, 'dist', 'app', 'package.json'), 'utf-8')
    );
    // The deploy output strips the baked resolution-time config from the
    // manifest; the executor must write the manifest after that, or pnpm
    // aborts with ERR_PNPM_LOCKFILE_CONFIG_MISMATCH.
    expect(generated.pnpm).toBeUndefined();
    expect(generated.dependencies).toEqual({ lodash: '^4.17.21' });
  });
});

describe('resolveCatalogReferences', () => {
  const mockGetCatalogManager = getCatalogManager as MockedFunction<
    typeof getCatalogManager
  >;

  function makeManager(catalog: Record<string, string>) {
    return {
      isCatalogReference: (version: string) => version.startsWith('catalog:'),
      resolveCatalogReference: vi.fn(
        (_root: string, packageName: string, _version: string) =>
          catalog[packageName] ?? null
      ),
    } as any;
  }

  beforeEach(() => {
    mockGetCatalogManager.mockReset();
  });

  it('should return input unchanged when no catalog manager is available', () => {
    mockGetCatalogManager.mockReturnValue(null);
    const packageJson: PackageJson = {
      name: 'app',
      version: '0.0.1',
      dependencies: { react: 'catalog:' },
    };

    const result = resolveCatalogReferences(packageJson);

    expect(result).toBe(packageJson);
  });

  it('should resolve catalog references across all dependency sections', () => {
    mockGetCatalogManager.mockReturnValue(
      makeManager({
        react: '^18.0.0',
        zod: '^3.22.0',
        jest: '^29.0.0',
        typescript: '^5.0.0',
      })
    );
    const packageJson: PackageJson = {
      name: 'app',
      version: '0.0.1',
      dependencies: { react: 'catalog:', lodash: '^4.17.0' },
      optionalDependencies: { zod: 'catalog:' },
      devDependencies: { jest: 'catalog:' },
      peerDependencies: { typescript: 'catalog:' },
    };

    const result = resolveCatalogReferences(packageJson);

    expect(result.dependencies).toEqual({
      react: '^18.0.0',
      lodash: '^4.17.0',
    });
    expect(result.optionalDependencies).toEqual({ zod: '^3.22.0' });
    expect(result.devDependencies).toEqual({ jest: '^29.0.0' });
    expect(result.peerDependencies).toEqual({ typescript: '^5.0.0' });
  });

  it('should preserve non-catalog version specifiers', () => {
    mockGetCatalogManager.mockReturnValue(makeManager({ react: '^18.0.0' }));
    const packageJson: PackageJson = {
      name: 'app',
      version: '0.0.1',
      dependencies: {
        react: 'catalog:',
        lodash: '^4.17.0',
        '@scope/pkg': 'workspace:*',
        local: 'file:./local',
      },
    };

    const result = resolveCatalogReferences(packageJson);

    expect(result.dependencies).toEqual({
      react: '^18.0.0',
      lodash: '^4.17.0',
      '@scope/pkg': 'workspace:*',
      local: 'file:./local',
    });
  });

  it('should not mutate the input package.json', () => {
    mockGetCatalogManager.mockReturnValue(makeManager({ react: '^18.0.0' }));
    const packageJson: PackageJson = {
      name: 'app',
      version: '0.0.1',
      dependencies: { react: 'catalog:' },
    };

    const result = resolveCatalogReferences(packageJson);

    expect(packageJson.dependencies).toEqual({ react: 'catalog:' });
    expect(result).not.toBe(packageJson);
    expect(result.dependencies).not.toBe(packageJson.dependencies);
  });

  it('should throw when a catalog reference cannot be resolved', () => {
    mockGetCatalogManager.mockReturnValue(makeManager({}));
    const packageJson: PackageJson = {
      name: 'app',
      version: '0.0.1',
      dependencies: { react: 'catalog:' },
    };

    expect(() => resolveCatalogReferences(packageJson)).toThrow(
      'Could not resolve catalog reference for package react@catalog:.'
    );
  });

  it('should handle missing dependency sections', () => {
    mockGetCatalogManager.mockReturnValue(makeManager({ react: '^18.0.0' }));
    const packageJson: PackageJson = {
      name: 'app',
      version: '0.0.1',
      dependencies: { react: 'catalog:' },
    };

    const result = resolveCatalogReferences(packageJson);

    expect(result.dependencies).toEqual({ react: '^18.0.0' });
    expect(result.devDependencies).toBeUndefined();
    expect(result.peerDependencies).toBeUndefined();
    expect(result.optionalDependencies).toBeUndefined();
  });
});
