import { execSync } from 'node:child_process';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import {
  workspacesToPnpmYaml,
  findWorkspacePackages,
  findAllWorkspacePackageJsons,
  convertStarToWorkspaceProtocol,
  detectInvokedPackageManager,
  getPackageManagerCommand,
} from './package-manager';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execSync: vi.fn(() => '1.3.0\n'),
}));

describe('getPackageManagerCommand', () => {
  it('runs the locally installed nx with bun rather than bunx', () => {
    expect(getPackageManagerCommand('bun').exec).toBe('bun');
  });
});

describe('detectInvokedPackageManager', () => {
  const originalEnv = process.env;
  beforeEach(() => {
    process.env = { ...originalEnv };
  });
  afterEach(() => {
    process.env = originalEnv;
  });

  it.each([
    ['/usr/lib/node_modules/npm/bin/npm-cli.js', 'npm'],
    ['C:\\node\\node_modules\\npm\\bin\\npm-cli.js', 'npm'],
    ['/usr/lib/node_modules/pnpm/bin/pnpm.cjs', 'pnpm'],
    ['/cache/yarn/4.0.2/yarn.js', 'yarn'],
  ])(
    'uses the invoking executable %s over an inherited user agent',
    (execpath, expected) => {
      process.env.npm_execpath = execpath;
      process.env.npm_config_user_agent = 'bun/1.0.0 npm/? node/v22.0.0';
      expect(detectInvokedPackageManager()).toBe(expected);
    }
  );

  it('falls back to the user agent for an unrecognized executable', () => {
    process.env.npm_execpath = '/custom/launcher.js';
    process.env.npm_config_user_agent = 'yarn/4.0.2 npm/? node/v22.0.0';
    expect(detectInvokedPackageManager()).toBe('yarn');
  });
});

describe('generatePackageManagerFiles for pnpm', () => {
  let root: string;
  let yamlPath: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'cnw-test-'));
    yamlPath = join(root, 'pnpm-workspace.yaml');
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ workspaces: ['apps/*'] })
    );
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  async function generate(version: string) {
    // The package manager version is cached for the lifetime of the module.
    vi.resetModules();
    vi.mocked(execSync).mockReturnValueOnce(version);
    const { generatePackageManagerFiles } =
      await import('./package-manager.js');
    generatePackageManagerFiles(root, 'pnpm');
    return parse(readFileSync(yamlPath, 'utf-8'));
  }

  it.each(['11.29.1', '12.30.1'])(
    'sets build defaults for pnpm %s',
    async (version) => {
      expect(await generate(version)).toEqual({
        packages: ['apps/*'],
        allowBuilds: { nx: true },
        strictDepBuilds: false,
      });
    }
  );

  it('preserves template settings and package globs', async () => {
    writeFileSync(
      yamlPath,
      'packages: [libs/*]\nminimumReleaseAgeExclude: [nx]\nallowBuilds: { nx: false }\nstrictDepBuilds: true\n'
    );
    expect(await generate('11.0.0')).toEqual({
      packages: ['libs/*'],
      minimumReleaseAgeExclude: ['nx'],
      allowBuilds: { nx: false },
      strictDepBuilds: true,
    });
  });

  it('fills missing settings when the template only has YAML workspaces', async () => {
    writeFileSync(join(root, 'package.json'), '{}');
    writeFileSync(
      yamlPath,
      'packages: [libs/*]\nallowBuilds: { esbuild: true }\n'
    );
    expect(await generate('11.0.0')).toEqual({
      packages: ['libs/*'],
      allowBuilds: { esbuild: true },
      strictDepBuilds: false,
    });
  });

  it('keeps pnpm 10 workspaces unchanged', async () => {
    expect(await generate('10.30.0')).toEqual({ packages: ['apps/*'] });
  });
});

describe('workspacesToPnpmYaml', () => {
  it('should convert single workspace glob to yaml', () => {
    expect(workspacesToPnpmYaml(['packages/*'])).toMatchInlineSnapshot(`
      "packages:
        - 'packages/*'
      "
    `);
  });

  it('should convert multiple workspace globs to yaml', () => {
    expect(workspacesToPnpmYaml(['packages/*', 'apps/*']))
      .toMatchInlineSnapshot(`
      "packages:
        - 'packages/*'
        - 'apps/*'
      "
    `);
  });

  it('should handle empty array', () => {
    expect(workspacesToPnpmYaml([])).toMatchInlineSnapshot(`
      "packages:

      "
    `);
  });
});

describe('findWorkspacePackages', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cnw-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('should find packages in packages directory', () => {
    mkdirSync(join(tempDir, 'packages', 'pkg-a'), { recursive: true });
    mkdirSync(join(tempDir, 'packages', 'pkg-b'), { recursive: true });
    writeFileSync(
      join(tempDir, 'packages', 'pkg-a', 'package.json'),
      JSON.stringify({ name: '@myorg/pkg-a' })
    );
    writeFileSync(
      join(tempDir, 'packages', 'pkg-b', 'package.json'),
      JSON.stringify({ name: '@myorg/pkg-b' })
    );

    const result = findWorkspacePackages(tempDir);
    expect(result).toEqual(['@myorg/pkg-a', '@myorg/pkg-b']);
  });

  it('should find packages in packages, libs, and apps directories', () => {
    mkdirSync(join(tempDir, 'packages', 'pkg'), { recursive: true });
    mkdirSync(join(tempDir, 'libs', 'lib'), { recursive: true });
    mkdirSync(join(tempDir, 'apps', 'app'), { recursive: true });
    writeFileSync(
      join(tempDir, 'packages', 'pkg', 'package.json'),
      JSON.stringify({ name: '@myorg/pkg' })
    );
    writeFileSync(
      join(tempDir, 'libs', 'lib', 'package.json'),
      JSON.stringify({ name: '@myorg/lib' })
    );
    writeFileSync(
      join(tempDir, 'apps', 'app', 'package.json'),
      JSON.stringify({ name: '@myorg/app' })
    );

    const result = findWorkspacePackages(tempDir);
    expect(result).toEqual(['@myorg/app', '@myorg/lib', '@myorg/pkg']);
  });

  it('should return empty array when no packages found', () => {
    const result = findWorkspacePackages(tempDir);
    expect(result).toEqual([]);
  });

  it('should skip directories without package.json', () => {
    mkdirSync(join(tempDir, 'packages', 'no-pkg'), { recursive: true });
    mkdirSync(join(tempDir, 'packages', 'has-pkg'), { recursive: true });
    writeFileSync(
      join(tempDir, 'packages', 'has-pkg', 'package.json'),
      JSON.stringify({ name: 'has-pkg' })
    );

    const result = findWorkspacePackages(tempDir);
    expect(result).toEqual(['has-pkg']);
  });

  it('should find packages with 2-level nesting', () => {
    // Level 1: libs/utils/package.json
    mkdirSync(join(tempDir, 'libs', 'utils'), { recursive: true });
    writeFileSync(
      join(tempDir, 'libs', 'utils', 'package.json'),
      JSON.stringify({ name: '@myorg/utils' })
    );

    // Level 2: libs/shared/models/package.json
    mkdirSync(join(tempDir, 'libs', 'shared', 'models'), { recursive: true });
    writeFileSync(
      join(tempDir, 'libs', 'shared', 'models', 'package.json'),
      JSON.stringify({ name: '@myorg/shared-models' })
    );

    // Level 2: libs/shared/ui/package.json
    mkdirSync(join(tempDir, 'libs', 'shared', 'ui'), { recursive: true });
    writeFileSync(
      join(tempDir, 'libs', 'shared', 'ui', 'package.json'),
      JSON.stringify({ name: '@myorg/shared-ui' })
    );

    const result = findWorkspacePackages(tempDir);
    expect(result).toEqual([
      '@myorg/shared-models',
      '@myorg/shared-ui',
      '@myorg/utils',
    ]);
  });
});

describe('findAllWorkspacePackageJsons', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cnw-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('should find package.json files at both nesting levels', () => {
    // Level 1
    mkdirSync(join(tempDir, 'packages', 'pkg-a'), { recursive: true });
    writeFileSync(
      join(tempDir, 'packages', 'pkg-a', 'package.json'),
      JSON.stringify({ name: 'pkg-a' })
    );

    // Level 2
    mkdirSync(join(tempDir, 'libs', 'shared', 'models'), { recursive: true });
    writeFileSync(
      join(tempDir, 'libs', 'shared', 'models', 'package.json'),
      JSON.stringify({ name: 'models' })
    );

    const result = findAllWorkspacePackageJsons(tempDir);
    expect(result).toContain(
      join(tempDir, 'packages', 'pkg-a', 'package.json')
    );
    expect(result).toContain(
      join(tempDir, 'libs', 'shared', 'models', 'package.json')
    );
  });
});

describe('convertStarToWorkspaceProtocol', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'cnw-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('should convert "*" to "workspace:*" in dependencies', () => {
    mkdirSync(join(tempDir, 'libs', 'utils'), { recursive: true });
    writeFileSync(
      join(tempDir, 'libs', 'utils', 'package.json'),
      JSON.stringify({
        name: '@myorg/utils',
        dependencies: {
          '@myorg/shared': '*',
          lodash: '^4.0.0',
        },
      })
    );

    convertStarToWorkspaceProtocol(tempDir);

    const result = JSON.parse(
      readFileSync(join(tempDir, 'libs', 'utils', 'package.json'), 'utf-8')
    );
    expect(result.dependencies['@myorg/shared']).toBe('workspace:*');
    expect(result.dependencies['lodash']).toBe('^4.0.0');
  });

  it('should convert "*" to "workspace:*" in devDependencies', () => {
    mkdirSync(join(tempDir, 'apps', 'web'), { recursive: true });
    writeFileSync(
      join(tempDir, 'apps', 'web', 'package.json'),
      JSON.stringify({
        name: '@myorg/web',
        devDependencies: {
          '@myorg/testing': '*',
          jest: '^29.0.0',
        },
      })
    );

    convertStarToWorkspaceProtocol(tempDir);

    const result = JSON.parse(
      readFileSync(join(tempDir, 'apps', 'web', 'package.json'), 'utf-8')
    );
    expect(result.devDependencies['@myorg/testing']).toBe('workspace:*');
    expect(result.devDependencies['jest']).toBe('^29.0.0');
  });

  it('should handle 2-level nested packages', () => {
    mkdirSync(join(tempDir, 'libs', 'shared', 'models'), { recursive: true });
    writeFileSync(
      join(tempDir, 'libs', 'shared', 'models', 'package.json'),
      JSON.stringify({
        name: '@myorg/shared-models',
        dependencies: {
          '@myorg/utils': '*',
        },
      })
    );

    convertStarToWorkspaceProtocol(tempDir);

    const result = JSON.parse(
      readFileSync(
        join(tempDir, 'libs', 'shared', 'models', 'package.json'),
        'utf-8'
      )
    );
    expect(result.dependencies['@myorg/utils']).toBe('workspace:*');
  });

  it('should not modify package.json without "*" dependencies', () => {
    mkdirSync(join(tempDir, 'packages', 'core'), { recursive: true });
    const originalContent = JSON.stringify(
      {
        name: '@myorg/core',
        dependencies: {
          lodash: '^4.0.0',
        },
      },
      null,
      2
    );
    writeFileSync(
      join(tempDir, 'packages', 'core', 'package.json'),
      originalContent
    );

    convertStarToWorkspaceProtocol(tempDir);

    const result = readFileSync(
      join(tempDir, 'packages', 'core', 'package.json'),
      'utf-8'
    );
    // Should remain unchanged (no trailing newline added)
    expect(result).toBe(originalContent);
  });
});
