import type { Mock, MockInstance } from 'vitest';
vi.mock('fs', async () => {
  return {
    ...require('fs'),
    existsSync: vi.fn(),
    readFileSync: vi.fn(),
    statSync: vi.fn(),
  };
});
vi.mock('child_process');
const home = vi.hoisted(() => ({
  missing: false,
  underSharedTmp: false,
}));
vi.mock('./nx-tmp-dir', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./nx-tmp-dir')>();
  return {
    ...actual,
    get NX_HOME_TMP_DIR() {
      return home.missing ? undefined : actual.NX_HOME_TMP_DIR;
    },
    homeDirIsDistinctFromSharedTmp: () => !home.underSharedTmp,
  };
});

import * as fs from 'fs';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import * as childProcess from 'child_process';
import { promisify } from 'util';

// The automocked exec/execFile carry util.promisify.custom as bare vi.fns
// that resolve undefined; the source captured promisify(exec) at load, so
// make the customs delegate to the callback mocks instead.
for (const name of ['exec', 'execFile'] as const) {
  const fn: any = childProcess[name];
  const custom = fn?.[promisify.custom];
  if (custom?.mockImplementation) {
    custom.mockImplementation(
      (...args: any[]) =>
        new Promise((resolve, reject) => {
          fn(...args, (err: any, val: any) =>
            err ? reject(err) : resolve(val)
          );
        })
    );
  }
}
import { homedir, tmpdir } from 'os';
import { parse } from 'yaml';

import * as configModule from '../config/configuration';
import * as projectGraphFileUtils from '../project-graph/file-utils';
import * as fileUtils from '../utils/fileutils';
import { mockCjsModule } from '../internal-testing-utils/cjs-mock';

// package-manager.ts lazy-requires ./registry-config (CJS channel), which
// vi.spyOn on the import namespace cannot reach; replace it there with a
// shared mock that defaults to the real implementation.
const mockGetNpmSpawnRegistryEnv = vi.fn(
  require('./registry-config').getNpmSpawnRegistryEnv
);
mockCjsModule(import.meta.url, './registry-config', {
  ...require('./registry-config'),
  getNpmSpawnRegistryEnv: mockGetNpmSpawnRegistryEnv,
});
beforeEach(() => {
  // mockReset restores the real implementation passed to vi.fn.
  mockGetNpmSpawnRegistryEnv.mockReset();
});
import { workspaceRoot } from './workspace-root';
import {
  addPackagePathToWorkspaces,
  assertValidPackageName,
  clearPackageManagerVersionCache,
  detectPackageManager,
  getPackageManagerCommand,
  getPackageManagerVersion,
  getPackageWorkspaces,
  getWorkspaceRegistryUrlForDisplay,
  InvalidResolvedVersionError,
  isWorkspacesEnabled,
  modifyPnpmWorkspaceYamlToFitNewDirectory,
  modifyYarnRcToFitNewDirectory,
  modifyYarnRcYmlToFitNewDirectory,
  packageRegistryPack,
  packageRegistryView,
  parseRegistryViewJson,
  parseVersionFromPackageManagerField,
  resolvePackageVersionUsingInstallation,
  resolvePackageVersionUsingRegistry,
  PackageManager,
} from './package-manager';

describe('package-manager', () => {
  describe('detectPackageManager', () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.clearAllMocks();
      vi.unstubAllEnvs();
    });
    it('should detect package manager in nxJson', () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValueOnce({
        cli: {
          packageManager: 'pnpm',
        },
      });
      expect(detectPackageManager()).toEqual('pnpm');

      vi.spyOn(configModule, 'readNxJson').mockReturnValueOnce({
        cli: {
          packageManager: 'yarn',
        },
      });
      expect(detectPackageManager(workspaceRoot)).toEqual('yarn');
    });

    it('should detect yarn package manager from yarn.lock', () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValueOnce({});
      vi.spyOn(fs, 'existsSync').mockImplementation((p) => {
        switch (p) {
          case join(workspaceRoot, 'yarn.lock'):
            return true;
          case join(workspaceRoot, 'pnpm-lock.yaml'):
            return false;
          case join(workspaceRoot, 'package-lock.json'):
            return false;
          case join(workspaceRoot, 'bun.lockb'):
            return false;
          case join(workspaceRoot, 'bun.lock'):
            return false;
          default:
            return require('fs').existsSync(p);
        }
      });
      const packageManager = detectPackageManager(workspaceRoot);
      expect(packageManager).toEqual('yarn');
    });

    it('should detect pnpm package manager from pnpm-lock.yaml', () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValueOnce({});
      vi.spyOn(fs, 'existsSync').mockImplementation((p) => {
        switch (p) {
          case join(workspaceRoot, 'yarn.lock'):
            return false;
          case join(workspaceRoot, 'pnpm-lock.yaml'):
            return true;
          case join(workspaceRoot, 'package-lock.json'):
            return false;
          case join(workspaceRoot, 'bun.lockb'):
            return false;
          case join(workspaceRoot, 'bun.lock'):
            return false;
          default:
            return require('fs').existsSync(p);
        }
      });
      const packageManager = detectPackageManager(workspaceRoot);
      expect(packageManager).toEqual('pnpm');
    });

    it('should detect bun package manager from bun.lockb', () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValueOnce({});
      vi.spyOn(fs, 'existsSync').mockImplementation((p) => {
        switch (p) {
          case join(workspaceRoot, 'yarn.lock'):
            return false;
          case join(workspaceRoot, 'pnpm-lock.yaml'):
            return false;
          case join(workspaceRoot, 'package-lock.json'):
            return false;
          case join(workspaceRoot, 'bun.lockb'):
            return true;
          case join(workspaceRoot, 'bun.lock'):
            return false;
          default:
            return require('fs').existsSync(p);
        }
      });
      const packageManager = detectPackageManager(workspaceRoot);
      expect(packageManager).toEqual('bun');
    });

    it('should detect bun package manager from bun.lock', () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValueOnce({});
      vi.spyOn(fs, 'existsSync').mockImplementation((p) => {
        switch (p) {
          case join(workspaceRoot, 'yarn.lock'):
            return false;
          case join(workspaceRoot, 'pnpm-lock.yaml'):
            return false;
          case join(workspaceRoot, 'package-lock.json'):
            return false;
          case join(workspaceRoot, 'bun.lock'):
            return true;
          case join(workspaceRoot, 'bun.lockb'):
            return false;
          default:
            return require('fs').existsSync(p);
        }
      });
      const packageManager = detectPackageManager(workspaceRoot);
      expect(packageManager).toEqual('bun');
    });

    it('should use npm package manager as default', () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValueOnce({});
      vi.spyOn(fs, 'existsSync').mockImplementation((p) => {
        switch (p) {
          case join(workspaceRoot, 'yarn.lock'):
            return false;
          case join(workspaceRoot, 'pnpm-lock.yaml'):
            return false;
          case join(workspaceRoot, 'package-lock.json'):
            return false;
          case join(workspaceRoot, 'bun.lockb'):
            return false;
          case join(workspaceRoot, 'bun.lock'):
            return false;
          default:
            return require('fs').existsSync(p);
        }
      });
      const originalUserAgent = process.env.npm_config_user_agent;
      delete process.env.npm_config_user_agent;
      try {
        const packageManager = detectPackageManager(workspaceRoot);
        expect(packageManager).toEqual('npm');
      } finally {
        process.env.npm_config_user_agent = originalUserAgent;
      }
    });

    it('should detect npm package manager from package-lock.json', () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValueOnce({});
      vi.spyOn(fs, 'existsSync').mockImplementation((p) => {
        switch (p) {
          case join(workspaceRoot, 'yarn.lock'):
            return false;
          case join(workspaceRoot, 'pnpm-lock.yaml'):
            return false;
          case join(workspaceRoot, 'package-lock.json'):
            return true;
          case join(workspaceRoot, 'bun.lockb'):
            return false;
          case join(workspaceRoot, 'bun.lock'):
            return false;
          default:
            return require('fs').existsSync(p);
        }
      });
      const packageManager = detectPackageManager(workspaceRoot);
      expect(packageManager).toEqual('npm');
    });

    it.each([
      { name: 'its own lockfile', lockFile: 'yarn.lock', expected: 'yarn' },
      {
        name: 'the invoking manager when no lockfile exists',
        lockFile: undefined,
        expected: 'bun',
      },
    ])(
      'should use $name for an explicit directory',
      ({ lockFile, expected }) => {
        const directory = join(workspaceRoot, '..', 'other-workspace');
        vi.spyOn(configModule, 'readNxJson').mockReturnValueOnce({});
        vi.spyOn(fs, 'existsSync').mockImplementation(
          (p) =>
            p === join(workspaceRoot, 'pnpm-lock.yaml') ||
            (lockFile !== undefined && p === join(directory, lockFile))
        );
        vi.stubEnv('npm_config_user_agent', 'bun/1.0.25');

        expect(detectPackageManager(directory)).toEqual(expected);
      }
    );

    it('should detect pnpm from npm_config_user_agent when no lock file exists', () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValueOnce({});
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      const originalUserAgent = process.env.npm_config_user_agent;
      process.env.npm_config_user_agent =
        'pnpm/8.15.4 npm/? node/v20.11.1 darwin arm64';
      try {
        expect(detectPackageManager()).toEqual('pnpm');
      } finally {
        process.env.npm_config_user_agent = originalUserAgent;
      }
    });

    it('should detect yarn from npm_config_user_agent when no lock file exists', () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValueOnce({});
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      const originalUserAgent = process.env.npm_config_user_agent;
      process.env.npm_config_user_agent =
        'yarn/1.22.21 npm/? node/v20.11.1 darwin arm64';
      try {
        expect(detectPackageManager(workspaceRoot)).toEqual('yarn');
      } finally {
        process.env.npm_config_user_agent = originalUserAgent;
      }
    });

    it('should detect bun from npm_config_user_agent when no lock file exists', () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValueOnce({});
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      const originalUserAgent = process.env.npm_config_user_agent;
      process.env.npm_config_user_agent = 'bun/1.0.25';
      try {
        expect(detectPackageManager()).toEqual('bun');
      } finally {
        process.env.npm_config_user_agent = originalUserAgent;
      }
    });

    it('should prefer lock file detection over npm_config_user_agent', () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValueOnce({});
      vi.spyOn(fs, 'existsSync').mockImplementation((p) => {
        switch (p) {
          case join(workspaceRoot, 'yarn.lock'):
            return true;
          default:
            return false;
        }
      });
      const originalUserAgent = process.env.npm_config_user_agent;
      process.env.npm_config_user_agent =
        'pnpm/8.15.4 npm/? node/v20.11.1 darwin arm64';
      try {
        expect(detectPackageManager(workspaceRoot)).toEqual('yarn');
      } finally {
        process.env.npm_config_user_agent = originalUserAgent;
      }
    });
  });

  describe('getPackageManagerVersion', () => {
    afterEach(() => {
      vi.restoreAllMocks();
      vi.clearAllMocks();
      delete process.env.FSTRACE_OUT;
      delete process.env.NX_PLUGIN_WORKER_PACKAGE_MANAGER;
    });

    describe('in a traced plugin worker', () => {
      beforeEach(() => {
        vi.spyOn(fs, 'existsSync').mockReturnValue(false);
        process.env.NX_PLUGIN_WORKER_PACKAGE_MANAGER = JSON.stringify({
          directory: '/workspace',
          value: { name: 'pnpm', version: '9.9.9' },
        });
      });

      it("should use the host's version without starting a process", () => {
        process.env.FSTRACE_OUT = '/tmp/worker.log';
        const execSync = vi.spyOn(childProcess, 'execSync');

        expect(getPackageManagerVersion('pnpm', '/workspace')).toEqual('9.9.9');
        expect(execSync).not.toHaveBeenCalled();
      });

      it('should read the version of another package manager itself', () => {
        process.env.FSTRACE_OUT = '/tmp/worker.log';
        vi.spyOn(childProcess, 'execSync').mockReturnValue('1.22.10');

        expect(getPackageManagerVersion('yarn', '/workspace')).toEqual(
          '1.22.10'
        );
      });

      it("should ignore the host's version in a process that is not traced", () => {
        vi.spyOn(childProcess, 'execSync').mockReturnValue('10.0.0');

        expect(getPackageManagerVersion('pnpm', '/workspace')).toEqual(
          '10.0.0'
        );
      });
    });

    it('should detect package manager from --version', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      vi.spyOn(childProcess, 'execSync').mockImplementation((p) => {
        switch (p) {
          case 'yarn --version':
            return '1.22.10';
          case 'pnpm --ignore-workspace --version':
            return '5.17.5';
          case 'npm --version':
            return '7.20.3';
          default:
            return require('child_process').execSync(p);
        }
      });
      expect(getPackageManagerVersion('yarn')).toEqual('1.22.10');
      expect(getPackageManagerVersion('pnpm')).toEqual('5.17.5');
      expect(getPackageManagerVersion('npm')).toEqual('7.20.3');
    });

    it('should ignore workspace configuration when detecting the pnpm version', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValue(false);
      const execSync = vi
        .spyOn(childProcess, 'execSync')
        .mockReturnValue('11.2.2');

      expect(getPackageManagerVersion('pnpm', '/workspace')).toEqual('11.2.2');
      expect(execSync).toHaveBeenCalledWith(
        'pnpm --ignore-workspace --version',
        expect.objectContaining({
          cwd: '/workspace',
          encoding: 'utf-8',
          windowsHide: true,
          env: expect.objectContaining({
            PNPM_CONFIG_STORE_DIR: join(homedir(), '.cache/nx-pnpm-store'),
          }),
        })
      );
    });

    it.each(['missing', 'underSharedTmp'] as const)(
      'should leave the pnpm store alone when the home directory is unusable (%s)',
      (reason) => {
        home[reason] = true;
        try {
          vi.spyOn(fs, 'existsSync').mockReturnValue(false);
          const execSync = vi
            .spyOn(childProcess, 'execSync')
            .mockReturnValue('11.2.2');

          getPackageManagerVersion('pnpm', '/workspace');

          expect(execSync.mock.lastCall?.[1]?.env).toBeUndefined();
        } finally {
          home[reason] = false;
        }
      }
    );

    it('should detect pnpm package manager version from package.json packageManager', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValueOnce(true);
      vi.spyOn(childProcess, 'execSync').mockImplementation(() => {
        throw new Error('Command failed');
      });
      vi.spyOn(fileUtils, 'readJsonFile').mockReturnValueOnce({
        packageManager: 'pnpm@6.32.4',
      });
      expect(getPackageManagerVersion('pnpm')).toEqual('6.32.4');
    });

    it('should detect yarn package manager from package.json packageManager', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValueOnce(true);
      vi.spyOn(childProcess, 'execSync').mockImplementation(() => {
        throw new Error('Command failed');
      });
      vi.spyOn(fileUtils, 'readJsonFile').mockReturnValueOnce({
        packageManager: 'yarn@6.32.4',
      });
      expect(getPackageManagerVersion('yarn')).toEqual('6.32.4');
    });

    it('should detect npm package manager from package.json packageManager', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValueOnce(true);
      vi.spyOn(childProcess, 'execSync').mockImplementation(() => {
        throw new Error('Command failed');
      });
      vi.spyOn(fileUtils, 'readJsonFile').mockReturnValueOnce({
        packageManager: 'npm@6.32.4',
      });
      expect(getPackageManagerVersion('npm')).toEqual('6.32.4');
    });

    it('should throw an error if packageManager does not exist in package.json', () => {
      vi.spyOn(childProcess, 'execSync').mockImplementation(() => {
        throw new Error('Command failed');
      });
      vi.spyOn(fileUtils, 'readJsonFile').mockReturnValueOnce({});
      expect(() => getPackageManagerVersion('npm')).toThrow();
    });

    it('should throw an error if packageManager in package.json does not match detected pacakge manager', () => {
      vi.spyOn(childProcess, 'execSync').mockImplementation(() => {
        throw new Error('Command failed');
      });
      vi.spyOn(fileUtils, 'readJsonFile').mockReturnValueOnce({
        packageManager: 'npm@6.32.4',
      });
      expect(() => getPackageManagerVersion('yarn')).toThrow();
    });
  });

  describe('isWorkspacesEnabled', () => {
    it('should return true if package manager is pnpm and pnpm-workspace.yaml exists', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValueOnce(true);
      vi.spyOn(fs, 'readFileSync').mockReturnValueOnce('packages:\n  - apps/*');
      expect(isWorkspacesEnabled('pnpm')).toEqual(true);
    });

    it('should return false if package manager is pnpm and pnpm-workspace.yaml does not exist', () => {
      vi.spyOn(fs, 'existsSync').mockReturnValueOnce(false);
      expect(isWorkspacesEnabled('pnpm')).toEqual(false);
    });

    it('should return true if package manager is yarn and workspaces exists in package.json', () => {
      vi.spyOn(projectGraphFileUtils, 'readPackageJson').mockReturnValueOnce({
        workspaces: ['packages/*'],
      });
      expect(isWorkspacesEnabled('yarn')).toEqual(true);
    });

    it('should return false if package manager is yarn and workspaces does not exist in package.json', () => {
      vi.spyOn(projectGraphFileUtils, 'readPackageJson').mockReturnValueOnce(
        {}
      );
      expect(isWorkspacesEnabled('yarn')).toEqual(false);
    });

    it('should return true if package manager is npm and workspaces exists in package.json', () => {
      vi.spyOn(projectGraphFileUtils, 'readPackageJson').mockReturnValueOnce({
        workspaces: ['packages/*'],
      });
      expect(isWorkspacesEnabled('npm')).toEqual(true);
    });

    it('should return false if package manager is npm and workspaces does not exist in package.json', () => {
      vi.spyOn(projectGraphFileUtils, 'readPackageJson').mockReturnValueOnce(
        {}
      );
      expect(isWorkspacesEnabled('npm')).toEqual(false);
    });
  });

  describe('modifyYarnRcYmlToFitNewDirectory', () => {
    it('should update paths properly', () => {
      expect(
        modifyYarnRcYmlToFitNewDirectory('yarnPath: ./bin/yarn.js')
      ).toEqual('');
    });

    it('should update plugins appropriately', () => {
      expect(
        modifyYarnRcYmlToFitNewDirectory(
          [
            'enableProgressBars: false',
            'plugins:',
            '  - ./scripts/yarn-plugin.js',
            '  - path: .yarn/plugins/imported-plugin.js',
            '    spec: imported-plugin',
          ].join('\n')
        )
      ).toEqual('enableProgressBars: false\n');
    });
  });

  describe('modifyYarnRcToFitNewDirectory', () => {
    it('should update paths properly', () => {
      expect(modifyYarnRcToFitNewDirectory('yarn-path ./bin/yarn.js')).toEqual(
        ''
      );
    });

    it('should not update other options', () => {
      expect(
        modifyYarnRcToFitNewDirectory(
          ['yarn-path ./bin/yarn.js', 'enableProgressBars false'].join('\n')
        )
      ).toEqual('enableProgressBars false');
    });
  });

  describe('modifyPnpmWorkspaceYamlToFitNewDirectory', () => {
    it('should replace member globs with a temp-root self-reference but keep settings', () => {
      const result = modifyPnpmWorkspaceYamlToFitNewDirectory(
        [
          'packages:',
          "  - 'packages/*'",
          "  - '!libs/owners'",
          'minimumReleaseAge: 1440',
          'registry: https://example.com/',
        ].join('\n')
      );
      // The original member globs don't resolve in the temp dir, so drop them...
      expect(result).not.toContain('packages/*');
      expect(result).not.toContain('!libs/owners');
      // ...but keep `packages` non-empty so pnpm <10.5 accepts the manifest.
      expect(parse(result).packages).toEqual(['.']);
      expect(result).toContain('minimumReleaseAge: 1440');
      expect(result).toContain('registry: https://example.com/');
    });

    it('should add a packages field when the source manifest has none', () => {
      // pnpm <10.5 (and corepack's default pnpm) reject a workspace manifest
      // whose `packages` field is missing or empty.
      const result = modifyPnpmWorkspaceYamlToFitNewDirectory(
        ['minimumReleaseAge: 1440', 'registry: https://example.com/'].join('\n')
      );
      expect(parse(result).packages).toEqual(['.']);
      expect(result).toContain('minimumReleaseAge: 1440');
      expect(result).toContain('registry: https://example.com/');
    });

    it('should drop patchedDependencies pointing at relative paths', () => {
      const result = modifyPnpmWorkspaceYamlToFitNewDirectory(
        [
          'patchedDependencies:',
          '  foo@1.0.0: patches/foo@1.0.0.patch',
          'minimumReleaseAge: 1440',
        ].join('\n')
      );
      expect(result).not.toContain('patchedDependencies');
      expect(result).not.toContain('patches/foo');
      expect(result).toContain('minimumReleaseAge: 1440');
    });

    it('should drop link:/file: overrides but keep version overrides', () => {
      // `pnpm link` writes a relative link: override; in the temp dir it points
      // at a non-existent path and hijacks exact-version adds.
      const result = modifyPnpmWorkspaceYamlToFitNewDirectory(
        [
          'overrides:',
          '  nx: link:packages/nx',
          '  foo: file:../foo',
          "  minimist: '^1.2.6'",
          'minimumReleaseAge: 1440',
        ].join('\n')
      );
      expect(result).not.toContain('link:packages/nx');
      expect(result).not.toContain('file:../foo');
      expect(parse(result).overrides).toEqual({ minimist: '^1.2.6' });
      expect(result).toContain('minimumReleaseAge: 1440');
    });

    it('should drop the overrides map entirely when only link: entries exist', () => {
      const result = modifyPnpmWorkspaceYamlToFitNewDirectory(
        ['overrides:', '  nx: link:packages/nx'].join('\n')
      );
      expect(parse(result).overrides).toBeUndefined();
    });

    it('should add a packages field to an empty or comments-only manifest', () => {
      // An empty/comments-only source has null doc contents; older pnpm still
      // rejects a packages-less manifest, so `packages: ['.']` must be added.
      for (const src of ['', '   \n', '# only a comment\n']) {
        expect(
          parse(modifyPnpmWorkspaceYamlToFitNewDirectory(src)).packages
        ).toEqual(['.']);
      }
    });
  });

  describe('getPackageWorkspaces', () => {
    const tempWorkspace = join(tmpdir(), 'addPackagePathToWorkspaces');

    beforeAll(() => {
      if (!existsSync(tempWorkspace)) {
        mkdirSync(tempWorkspace, { recursive: true });
      }
    });
    describe.each(['npm', 'yarn', 'bun'])('%s workspaces', (packageManager) => {
      it('should return workspaces from package.json', () => {
        writeFileSync(
          join(tempWorkspace, 'package.json'),
          '{"workspaces": ["packages/*"]}'
        );
        vi.spyOn(fs, 'readFileSync').mockImplementation((...args) =>
          require('fs').readFileSync(...args)
        );
        const workspaces = getPackageWorkspaces(
          packageManager as PackageManager,
          tempWorkspace
        );
        expect(workspaces).toEqual(['packages/*']);
      });

      it('should return empty array if workspaces does not exist', () => {
        writeFileSync(join(tempWorkspace, 'package.json'), '{}');
        const workspaces = getPackageWorkspaces(
          packageManager as PackageManager,
          tempWorkspace
        );
        expect(workspaces).toEqual([]);
      });
    });

    describe('pnpm workspaces', () => {
      beforeEach(() => {
        if (existsSync(join(tempWorkspace, 'pnpm-workspace.yaml'))) {
          rmSync(join(tempWorkspace, 'pnpm-workspace.yaml'));
        }
      });

      it('should return workspaces from package.json', () => {
        writeFileSync(
          join(tempWorkspace, 'pnpm-workspace.yaml'),
          `packages:\n  - apps/*`
        );

        vi.spyOn(fs, 'readFileSync').mockImplementation((...args) =>
          require('fs').readFileSync(...args)
        );
        vi.spyOn(fs, 'existsSync').mockReturnValueOnce(true);
        const workspaces = getPackageWorkspaces('pnpm', tempWorkspace);
        expect(workspaces).toEqual(['apps/*']);
      });

      it('should return empty array if workspaces is empty', () => {
        writeFileSync(join(tempWorkspace, 'pnpm-workspace.yaml'), '');
        const workspaces = getPackageWorkspaces('pnpm', tempWorkspace);
        expect(workspaces).toEqual([]);
      });
    });
  });

  describe('addPackagePathToWorkspaces', () => {
    const tempWorkspace = join(tmpdir(), 'addPackagePathToWorkspaces');

    beforeAll(() => {
      if (!existsSync(tempWorkspace)) {
        mkdirSync(tempWorkspace, { recursive: true });
      }
    });

    describe.each(['npm', 'yarn', 'bun'])('%s workspaces', (packageManager) => {
      it('should add to workspaces if it is empty', () => {
        writeFileSync(join(tempWorkspace, 'package.json'), '{}');
        addPackagePathToWorkspaces(
          'packages/app',
          packageManager as PackageManager,
          [],
          tempWorkspace
        );
        expect(readFileSync(join(tempWorkspace, 'package.json'), 'utf-8'))
          .toMatchInlineSnapshot(`
          "{
            "workspaces": [
              "packages/app"
            ]
          }"
        `);
      });

      it('should add to workspaces if it is defined', () => {
        writeFileSync(
          join(tempWorkspace, 'package.json'),
          '{"workspaces": ["test"]}'
        );
        addPackagePathToWorkspaces(
          'packages/app',
          packageManager as PackageManager,
          ['test'],
          tempWorkspace
        );
        expect(readFileSync(join(tempWorkspace, 'package.json'), 'utf-8'))
          .toMatchInlineSnapshot(`
            "{
              "workspaces": [
                "test",
                "packages/app"
              ]
            }"
          `);
      });

      it('should keep the other keys of object-form workspaces', () => {
        writeFileSync(
          join(tempWorkspace, 'package.json'),
          JSON.stringify({
            workspaces: {
              packages: ['test'],
              nohoist: ['**/react-native'],
              catalog: { react: '^18.0.0' },
            },
          })
        );
        addPackagePathToWorkspaces(
          'packages/app',
          packageManager as PackageManager,
          ['test'],
          tempWorkspace
        );
        expect(
          JSON.parse(readFileSync(join(tempWorkspace, 'package.json'), 'utf-8'))
        ).toEqual({
          workspaces: {
            packages: ['test', 'packages/app'],
            nohoist: ['**/react-native'],
            catalog: { react: '^18.0.0' },
          },
        });
      });

      it('should not add if package path is already in existing workspaces', () => {
        writeFileSync(
          join(tempWorkspace, 'package.json'),
          '{"workspaces": ["packages/*"]}'
        );
        addPackagePathToWorkspaces(
          'packages/app',
          packageManager as PackageManager,
          ['packages/*'],
          tempWorkspace
        );
      });
    });

    describe('pnpm workspaces', () => {
      beforeEach(() => {
        if (existsSync(join(tempWorkspace, 'pnpm-workspace.yaml'))) {
          rmSync(join(tempWorkspace, 'pnpm-workspace.yaml'));
        }
      });

      it('should create pnpm-workspace.yaml if it does not exist', () => {
        addPackagePathToWorkspaces('packages/app', 'pnpm', [], tempWorkspace);
        expect(
          readFileSync(join(tempWorkspace, 'pnpm-workspace.yaml'), 'utf-8')
        ).toMatchInlineSnapshot(`
          "packages:
            - packages/app
          "
        `);
      });

      it('should add to packages if pnpm-workspace.yaml is empty', () => {
        writeFileSync(join(tempWorkspace, 'pnpm-workspace.yaml'), '');
        addPackagePathToWorkspaces('packages/app', 'pnpm', [], tempWorkspace);
        expect(
          readFileSync(join(tempWorkspace, 'pnpm-workspace.yaml'), 'utf-8')
        ).toMatchInlineSnapshot(`
          "packages:
            - packages/app
          "
        `);
      });

      it('should add to packages if packages is empty', () => {
        writeFileSync(join(tempWorkspace, 'pnpm-workspace.yaml'), 'packages:');
        addPackagePathToWorkspaces('packages/app', 'pnpm', [], tempWorkspace);
        expect(
          readFileSync(join(tempWorkspace, 'pnpm-workspace.yaml'), 'utf-8')
        ).toMatchInlineSnapshot(`
          "packages:
            - packages/app
          "
        `);
      });

      it('should add to pnpm workspace if there are packages defined', () => {
        vi.spyOn(fs, 'existsSync').mockReturnValue(true);
        writeFileSync(
          join(tempWorkspace, 'pnpm-workspace.yaml'),
          `packages:\n  - apps/*`
        );
        addPackagePathToWorkspaces('packages/app', 'pnpm', [], tempWorkspace);
        expect(readFileSync(`${tempWorkspace}/pnpm-workspace.yaml`, 'utf-8'))
          .toMatchInlineSnapshot(`
          "packages:
            - apps/*
            - packages/app
          "
        `);
      });

      it('should not add to pnpm workspace if package path is already in', () => {
        writeFileSync(
          join(tempWorkspace, 'pnpm-workspace.yaml'),
          `packages:\n  - apps/*`
        );
        addPackagePathToWorkspaces('apps/app1', 'pnpm', [], tempWorkspace);
      });

      it('should preserve comments', () => {
        vi.spyOn(fs, 'existsSync').mockReturnValueOnce(true);
        writeFileSync(
          join(tempWorkspace, 'pnpm-workspace.yaml'),
          `packages:\n  - apps/* # comment`
        );
        addPackagePathToWorkspaces('packages/app', 'pnpm', [], tempWorkspace);
        expect(readFileSync(`${tempWorkspace}/pnpm-workspace.yaml`, 'utf-8'))
          .toMatchInlineSnapshot(`
          "packages:
            - apps/* # comment
            - packages/app
          "
        `);
      });

      it('should add packages key if it is not defined', () => {
        vi.spyOn(fs, 'existsSync').mockReturnValueOnce(true);
        writeFileSync(
          join(tempWorkspace, 'pnpm-workspace.yaml'),
          `something:\n  - random/* # comment`
        );
        addPackagePathToWorkspaces('packages/app', 'pnpm', [], tempWorkspace);
        expect(readFileSync(`${tempWorkspace}/pnpm-workspace.yaml`, 'utf-8'))
          .toMatchInlineSnapshot(`
          "something:
            - random/* # comment
          packages:
            - packages/app
          "
        `);
      });
    });
  });

  describe('parseVersionFromPackageManagerField', () => {
    it('should return null for invalid semver', () => {
      expect(parseVersionFromPackageManagerField('yarn', 'bad')).toEqual(null);
      expect(parseVersionFromPackageManagerField('yarn', '2.1')).toEqual(null);
      expect(
        parseVersionFromPackageManagerField(
          'yarn',
          'https://registry.npmjs.org/@yarnpkg/cli-dist/-/cli-dist-3.2.3.tgz#sha224.16a0797d1710d1fb7ec40ab5c3801b68370a612a9b66ba117ad9924b'
        )
      ).toEqual(null);
    });

    it('should <major>.<minor>.<patch> version', () => {
      expect(parseVersionFromPackageManagerField('yarn', 'yarn@3.2.3')).toEqual(
        '3.2.3'
      );
      expect(
        parseVersionFromPackageManagerField(
          'yarn',
          'yarn@3.2.3+sha224.953c8233f7a92884eee2de69a1b92d1f2ec1655e66d08071ba9a02fa'
        )
      ).toEqual('3.2.3');
    });
  });

  describe('getWorkspaceRegistryUrlForDisplay', () => {
    let execFileSyncMock: MockInstance;
    let platform: PropertyDescriptor;

    /** Answers `<pm> config get <key>` from `answers`, `undefined` for the rest. */
    function stubPackageManagerConfig(answers: Record<string, string>): void {
      execFileSyncMock.mockImplementation(
        (_file: string, args: string[]) =>
          `${answers[args[2]] ?? 'undefined'}\n`
      );
    }
    /** The keys the lookup asked the package manager for, in order. */
    const configKeys = (): string[] =>
      execFileSyncMock.mock.calls.map(([, args]) => (args as string[])[2]);

    beforeEach(() => {
      clearPackageManagerVersionCache();
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'npm' },
      });
      (existsSync as Mock).mockReturnValue(false);
      (statSync as Mock).mockImplementation(() => {
        throw new Error('ENOENT: no such file or directory');
      });
      mockGetNpmSpawnRegistryEnv.mockReturnValue({});
      // The version probe shells out on its own; only the lookup under test is
      // argv-based, and only off Windows, so the platform is pinned either way.
      vi.spyOn(childProcess, 'execSync').mockReturnValue('10.0.0\n' as any);
      execFileSyncMock = vi.spyOn(childProcess, 'execFileSync');
      platform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'linux' });
    });

    afterEach(() => {
      Object.defineProperty(process, 'platform', platform);
      vi.restoreAllMocks();
      vi.clearAllMocks();
    });

    it('masks the userinfo the answer carries', () => {
      // It goes into an error message, and a registry declared in a package
      // manager's own config can hold the credential inline.
      stubPackageManagerConfig({
        registry: 'https://ci-token@registry.corp.example/',
      });

      expect(getWorkspaceRegistryUrlForDisplay('nx')).toBe(
        'https://***@registry.corp.example/'
      );
    });

    it.each([
      [
        'a raw @',
        'https://ci-user:Tr0ub4dor@S3cr3tTail@registry.corp.example/',
      ],
      ['a space', 'https://ci-user:correct horse@registry.corp.example/'],
    ])('masks a userinfo with %s the way the URL parser reads it', (_, url) => {
      stubPackageManagerConfig({ registry: url });

      expect(getWorkspaceRegistryUrlForDisplay('nx')).toBe(
        'https://***@registry.corp.example/'
      );
    });

    it('asks npm under the overlay the fetch runs with', () => {
      mockGetNpmSpawnRegistryEnv.mockReturnValue({
        npm_config_registry: 'https://from-overlay.example.com/',
      });
      stubPackageManagerConfig({
        registry: 'https://from-overlay.example.com/',
      });

      expect(getWorkspaceRegistryUrlForDisplay('nx')).toBe(
        'https://from-overlay.example.com/'
      );
      const [, , options] = execFileSyncMock.mock.calls[0];
      expect((options as any).env.npm_config_registry).toBe(
        'https://from-overlay.example.com/'
      );
      // A devEngines pin with onFail: error aborts the lookup without this.
      expect((options as any).env.npm_config_force).toBe('true');
    });

    it('asks for the scope first, then the default it falls back to', () => {
      stubPackageManagerConfig({ registry: 'https://default.example.com/' });

      expect(getWorkspaceRegistryUrlForDisplay('@nx/js')).toBe(
        'https://default.example.com/'
      );
      expect(configKeys()).toEqual(['@nx:registry', 'registry']);
    });

    it('stops at the scoped registry when npm resolves one', () => {
      stubPackageManagerConfig({
        '@nx:registry': 'https://scoped.example.com/',
        registry: 'https://default.example.com/',
      });

      expect(getWorkspaceRegistryUrlForDisplay('@nx/js')).toBe(
        'https://scoped.example.com/'
      );
      expect(configKeys()).toEqual(['@nx:registry']);
    });

    it('resolves nothing when npm declares no registry at all', () => {
      stubPackageManagerConfig({});

      expect(getWorkspaceRegistryUrlForDisplay('nx')).toBeNull();
    });

    it('uses the pnpm registry-map default after a scoped miss', () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'pnpm' },
      });
      vi.spyOn(childProcess, 'execSync').mockReturnValue('11.2.2\n' as any);
      stubPackageManagerConfig({
        'registries.default': 'https://ws.example.com/',
        registry: 'https://npmrc.example.com/',
      });

      expect(getWorkspaceRegistryUrlForDisplay('@foo/pkg')).toBe(
        'https://ws.example.com/'
      );
      expect(configKeys()).toEqual(['@foo:registry', 'registries.default']);
      expect(
        execFileSyncMock.mock.calls.every(([file]) => file === 'pnpm')
      ).toBe(true);
      expect(execFileSyncMock.mock.calls[0][2].env).toBe(process.env);
      expect(mockGetNpmSpawnRegistryEnv).not.toHaveBeenCalled();
    });

    it('falls through to the flat registry when native pnpm declares no map default', () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'pnpm' },
      });
      vi.spyOn(childProcess, 'execSync').mockReturnValue('11.2.2\n' as any);
      stubPackageManagerConfig({ registry: 'https://npmrc.example.com/' });

      expect(getWorkspaceRegistryUrlForDisplay('nx')).toBe(
        'https://npmrc.example.com/'
      );
      expect(configKeys()).toEqual(['registries.default', 'registry']);
    });

    it('reports no registry over a malformed map default the fetch died on', () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'pnpm' },
      });
      vi.spyOn(childProcess, 'execSync').mockReturnValue('11.2.2\n' as any);
      stubPackageManagerConfig({
        'registries.default': '{\n  "nested": "https://nested.example.com/"\n}',
        registry: 'https://npmrc.example.com/',
      });

      expect(getWorkspaceRegistryUrlForDisplay('nx')).toBeNull();
      expect(configKeys()).toEqual(['registries.default']);
    });

    it('reports no registry over a non-HTTP(S) map default the fetch died on', () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'pnpm' },
      });
      vi.spyOn(childProcess, 'execSync').mockReturnValue('11.2.2\n' as any);
      stubPackageManagerConfig({
        'registries.default': 'mailto:registry@example.com/',
        registry: 'https://npmrc.example.com/',
      });

      expect(getWorkspaceRegistryUrlForDisplay('nx')).toBeNull();
      expect(configKeys()).toEqual(['registries.default']);
    });

    it('quotes the key into the command Windows needs a shell for', () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const execSyncMock = vi
        .spyOn(childProcess, 'execSync')
        .mockImplementation((command: string) =>
          command.startsWith('npm config')
            ? ('https://from-shell.example.com/\n' as any)
            : ('10.0.0\n' as any)
        );

      expect(getWorkspaceRegistryUrlForDisplay('@nx/js')).toBe(
        'https://from-shell.example.com/'
      );
      expect(execFileSyncMock).not.toHaveBeenCalled();
      // The version probe shells out first, so the lookup is not call zero.
      expect(
        execSyncMock.mock.calls
          .map(([command]) => command as string)
          .filter((command) => command.startsWith('npm config'))
      ).toEqual(['npm config get @nx:registry']);
    });
  });

  describe('getPackageManagerCommand', () => {
    const publishCmdParam: [string, string, string, string] = [
      'dist/packages/my-pkg',
      'https://registry.npmjs.org/',
      '@org:registry',
      'latest',
    ];
    beforeEach(() => {
      clearPackageManagerVersionCache();
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each(['yarn', 'pnpm'] as const)(
      'should check the %s version once per root',
      (pm) => {
        const execSync = vi
          .spyOn(childProcess, 'execSync')
          .mockReturnValue('10.5.0' as any);
        vi.spyOn(fileUtils, 'readJsonFile').mockReturnValue({});
        execSync.mockClear();

        getPackageManagerCommand(pm, '/a');
        getPackageManagerCommand(pm, '/a');
        expect(execSync).toHaveBeenCalledTimes(1);

        getPackageManagerCommand(pm, '/b');
        expect(execSync).toHaveBeenCalledTimes(2);
      }
    );

    it('should assume a modern package manager when its version is unknown', () => {
      vi.spyOn(childProcess, 'execSync').mockImplementation(() => {
        throw new Error('command not found');
      });
      vi.spyOn(fileUtils, 'readJsonFile').mockReturnValue({});

      expect(getPackageManagerCommand('yarn')).toMatchObject({
        preInstall: 'yarn set version latest',
        dlx: 'yarn dlx',
      });
      expect(getPackageManagerCommand('pnpm').exec).toBe('pnpm exec');
    });

    it.each([
      ['npm', 'npm run build'],
      ['yarn', 'yarn build'],
      ['pnpm', 'pnpm run build'],
      ['bun', 'bun run build'],
    ] as const)('should run a %s script without args', (pm, expected) => {
      expect(getPackageManagerCommand(pm).run('build')).toBe(expected);
    });

    it('should run a bun script without a separator when the args are empty', () => {
      expect(getPackageManagerCommand('bun').run('build', '')).toBe(
        'bun run build'
      );
    });

    it('should pass script args for bun', () => {
      expect(getPackageManagerCommand('bun').run('build', '--watch')).toBe(
        'bun run build -- --watch'
      );
    });

    it.each([
      ['6.35.1', 'pnpm run build -- --watch'],
      ['10.5.0', 'pnpm run build --watch'],
    ])('should pass script args for pnpm %s', (pnpmVersion, expected) => {
      vi.spyOn(childProcess, 'execSync').mockReturnValue(pnpmVersion as any);
      vi.spyOn(fileUtils, 'readJsonFile').mockReturnValue({});
      expect(getPackageManagerCommand('pnpm').run('build', '--watch')).toBe(
        expected
      );
    });

    it('should return npm publish command', () => {
      const commands = getPackageManagerCommand('npm');
      expect(commands.publish(...publishCmdParam)).toEqual(
        'npm publish dist/packages/my-pkg --json --@org:registry=https://registry.npmjs.org/ --tag=latest'
      );
    });

    it('should return yarn publish command using npm publish', () => {
      const commands = getPackageManagerCommand('yarn');
      expect(commands.publish(...publishCmdParam)).toEqual(
        'npm publish dist/packages/my-pkg --json --@org:registry=https://registry.npmjs.org/ --tag=latest'
      );
    });

    it.each(['9.15.7', '10.5.0', '10.99.0'])(
      'should return pnpm publish command with scoped registry when provided for pnpm version %s',
      (pnpmVersion) => {
        vi.spyOn(childProcess, 'execSync').mockImplementation((p) => {
          switch (p) {
            case 'pnpm --ignore-workspace --version':
              return pnpmVersion;
          }
        });
        const commands = getPackageManagerCommand('pnpm');
        expect(commands.publish(...publishCmdParam)).toEqual(
          'pnpm publish dist/packages/my-pkg --json --@org:registry=https://registry.npmjs.org/ --tag=latest --no-git-checks'
        );
      }
    );

    it.each(['11.0.0', '12.1.0'])(
      'should return pnpm publish command with config-scoped registry for pnpm version %s',
      (pnpmVersion) => {
        vi.spyOn(childProcess, 'execSync').mockImplementation((p) => {
          switch (p) {
            case 'pnpm --ignore-workspace --version':
              return pnpmVersion;
          }
        });
        const commands = getPackageManagerCommand('pnpm');
        expect(commands.publish(...publishCmdParam)).toEqual(
          'pnpm publish dist/packages/my-pkg --json --config.@org:registry=https://registry.npmjs.org/ --tag=latest --no-git-checks'
        );
      }
    );

    it('should return pnpm publish command without use scoped registry for pnpm version < 9.15.7', () => {
      vi.spyOn(childProcess, 'execSync').mockImplementation((p) => {
        switch (p) {
          case 'pnpm --ignore-workspace --version':
            return '9.10.1';
          default:
            throw new Error('Command failed');
        }
      });
      vi.spyOn(fileUtils, 'readJsonFile').mockReturnValueOnce({});
      const commands = getPackageManagerCommand('pnpm');
      expect(commands.publish(...publishCmdParam)).toEqual(
        'pnpm publish dist/packages/my-pkg --json --registry=https://registry.npmjs.org/ --tag=latest --no-git-checks'
      );
    });

    it('should return bun publish command with registry and tag', () => {
      const commands = getPackageManagerCommand('bun');
      expect(commands.publish(...publishCmdParam)).toEqual(
        'bun publish --cwd=dist/packages/my-pkg --registry=https://registry.npmjs.org/ --tag=latest'
      );
    });

    describe('untrusted .npmrc values', () => {
      // `tag` and `registry` come from `npm config get`, i.e. verbatim from a
      // workspace .npmrc an install script can write.
      const TAG_PAYLOAD = 'latest; touch NX_PWNED';
      // an .npmrc `tag = "latest\ncalc"` yields an interior newline, which
      // getNpmConfigValue's stdout.trim() does not remove
      const NEWLINE_TAG_PAYLOAD = 'latest\ntouch NX_PWNED';
      const REGISTRY_PAYLOAD = 'https://r.example.com/"; touch NX_PWNED; "';

      it.each(['npm', 'yarn', 'pnpm', 'bun'] as const)(
        'should keep a %s tag carrying shell syntax in one argv element',
        (packageManager) => {
          const { args } = getPackageManagerCommand(packageManager).publishArgv(
            'dist/packages/my-pkg',
            'https://registry.npmjs.org/',
            '@org:registry',
            TAG_PAYLOAD
          );
          expect(args).toContain(`--tag=${TAG_PAYLOAD}`);
        }
      );

      it.each(['npm', 'yarn', 'pnpm', 'bun'] as const)(
        'should keep a %s registry carrying quotes in one argv element',
        (packageManager) => {
          const { args } = getPackageManagerCommand(packageManager).publishArgv(
            'dist/packages/my-pkg',
            REGISTRY_PAYLOAD,
            '@org:registry',
            'latest'
          );
          expect(args.some((arg) => arg.endsWith(`=${REGISTRY_PAYLOAD}`))).toBe(
            true
          );
        }
      );

      it.each(['npm', 'yarn', 'pnpm', 'bun'] as const)(
        'should leave the registry to %s when none is given',
        (packageManager) => {
          const { args } = getPackageManagerCommand(packageManager).publishArgv(
            'dist/packages/my-pkg',
            undefined,
            '@org:registry',
            'latest'
          );
          expect(args.some((arg) => arg.includes('registry'))).toBe(false);
        }
      );

      it.each(['npm', 'yarn', 'pnpm', 'bun'] as const)(
        'should keep a %s tag carrying a line break in one argv element',
        (packageManager) => {
          const { args } = getPackageManagerCommand(packageManager).publishArgv(
            'dist/packages/my-pkg',
            'https://registry.npmjs.org/',
            '@org:registry',
            NEWLINE_TAG_PAYLOAD
          );
          expect(args).toContain(`--tag=${NEWLINE_TAG_PAYLOAD}`);
        }
      );

      it('should refuse a line break on Windows rather than emitting it', () => {
        const original = Object.getOwnPropertyDescriptor(process, 'platform');
        Object.defineProperty(process, 'platform', { value: 'win32' });
        try {
          expect(() =>
            getPackageManagerCommand('npm').publish(
              'dist/packages/my-pkg',
              'https://registry.npmjs.org/',
              '@org:registry',
              NEWLINE_TAG_PAYLOAD
            )
          ).toThrow('a line break inside it');
        } finally {
          Object.defineProperty(process, 'platform', original);
        }
      });

      it.runIf(process.platform !== 'win32')(
        'should quote both fields in the string form',
        () => {
          expect(
            getPackageManagerCommand('npm').publish(
              'dist/packages/my-pkg',
              REGISTRY_PAYLOAD,
              '@org:registry',
              TAG_PAYLOAD
            )
          ).toEqual(
            `npm publish dist/packages/my-pkg --json ` +
              `'--@org:registry=https://r.example.com/"; touch NX_PWNED; "' ` +
              `'--tag=latest; touch NX_PWNED'`
          );
        }
      );

      it.runIf(process.platform !== 'win32')(
        'should tokenize the string form back into exactly the argv, executing nothing',
        async () => {
          const { execSync: realExecSync } =
            await vi.importActual<typeof import('child_process')>(
              'child_process'
            );
          const realFs = await vi.importActual<typeof import('fs')>('fs');
          const cwd = realFs.mkdtempSync(join(tmpdir(), 'nx-publish-quoting-'));

          const commands = getPackageManagerCommand('npm');
          const publishArgs = [
            'dist/packages/my-pkg',
            REGISTRY_PAYLOAD,
            '@org:registry',
            TAG_PAYLOAD,
          ] as const;
          const { command, args } = commands.publishArgv(...publishArgs);

          // `$@` hands back exactly what the shell parsed the emitted string
          // into, so the payload forking into extra tokens shows up here. NUL
          // delimits, because a newline payload would forge a boundary.
          const tokens = realExecSync(
            `sh -c 'printf "%s\\0" "$@"' _ ${commands.publish(...publishArgs)}`,
            { cwd, encoding: 'utf-8' }
          );

          try {
            expect(tokens.split('\0').slice(0, -1)).toEqual([command, ...args]);
            expect(realFs.existsSync(join(cwd, 'NX_PWNED'))).toBe(false);
          } finally {
            realFs.rmSync(cwd, { recursive: true, force: true });
          }
        }
      );
    });

    it('should return pnpm add commands with --config.frozen-lockfile=false in a workspace', () => {
      vi.spyOn(childProcess, 'execSync').mockImplementation((p) => {
        if (p === 'pnpm --ignore-workspace --version') {
          return '9.15.7';
        }
        throw new Error(`Unexpected command: ${p}`);
      });
      (existsSync as Mock).mockImplementation((path: string) =>
        path.endsWith('pnpm-workspace.yaml')
      );
      const commands = getPackageManagerCommand('pnpm');
      expect(commands.add).toEqual(
        'pnpm add -w --config.frozen-lockfile=false'
      );
      expect(commands.addDev).toEqual(
        'pnpm add -Dw --config.frozen-lockfile=false'
      );
    });

    it('should return pnpm add commands with --config.frozen-lockfile=false outside a workspace', () => {
      vi.spyOn(childProcess, 'execSync').mockImplementation((p) => {
        if (p === 'pnpm --ignore-workspace --version') {
          return '9.15.7';
        }
        throw new Error(`Unexpected command: ${p}`);
      });
      (existsSync as Mock).mockReturnValue(false);
      const commands = getPackageManagerCommand('pnpm');
      expect(commands.add).toEqual('pnpm add --config.frozen-lockfile=false');
      expect(commands.addDev).toEqual(
        'pnpm add -D --config.frozen-lockfile=false'
      );
    });
  });

  describe('packageRegistryView', () => {
    let execMock: MockInstance;

    beforeEach(() => {
      clearPackageManagerVersionCache();
      // clearAllMocks keeps implementations, so pin the default here or a
      // test's statSync stub would leak into its neighbors.
      (statSync as Mock).mockImplementation(() => {
        throw new Error('ENOENT: no such file or directory');
      });
      execMock = vi.spyOn(childProcess, 'execFile').mockImplementation(((
        _file: string,
        _args: string[],
        options: any,
        callback: any
      ) => {
        const cb = typeof options === 'function' ? options : callback;
        cb(null, { stdout: '' });
        return undefined;
      }) as any);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.clearAllMocks();
    });

    it('should force npm to bypass devEngines enforcement when substituting npm in a yarn workspace', async () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'yarn' },
      });

      await packageRegistryView('nx', 'latest', ['--json']);

      const [file, fileArgs, options] = execMock.mock.calls[0];
      expect(file).toBe('npm');
      expect(fileArgs).toEqual(['view', 'nx@latest', '--json']);
      expect(options.env.npm_config_force).toBe('true');
    });

    it('should not force when querying through pnpm', async () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'pnpm' },
      });

      await packageRegistryView('nx', 'latest', ['--json']);

      const [file, fileArgs, options] = execMock.mock.calls[0];
      expect(file).toBe('pnpm');
      expect(fileArgs).toEqual(['view', 'nx@latest', '--json']);
      expect(options.env?.npm_config_force).toBeUndefined();
    });

    it('runs a pnpm >= 11 view on the ambient environment without building the overlay', async () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'pnpm' },
      });
      (existsSync as Mock).mockReturnValue(false);
      vi.spyOn(childProcess, 'execSync').mockReturnValue('11.2.0' as any);
      const overlaySpy = mockGetNpmSpawnRegistryEnv.mockReturnValue({});

      await packageRegistryView('nx', 'latest', ['--json']);

      const [file, , options] = execMock.mock.calls[0];
      expect(file).toBe('pnpm');
      expect(options.env).toBe(process.env);
      // Skipping the overlay keeps the resolver's npm-bridging warnings
      // (tokenHelper) away from a fetch pnpm authenticates itself.
      expect(overlaySpy).not.toHaveBeenCalled();
    });

    it('keeps the overlay for a pnpm 10 view, which delegates to the npm CLI', async () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'pnpm' },
      });
      (existsSync as Mock).mockReturnValue(false);
      vi.spyOn(childProcess, 'execSync').mockReturnValue('10.13.1' as any);
      mockGetNpmSpawnRegistryEnv.mockReturnValue({
        npm_config_registry: 'https://sentinel.example.com/',
      });

      await packageRegistryView('nx', 'latest', ['--json']);

      const [file, , options] = execMock.mock.calls[0];
      expect(file).toBe('pnpm');
      expect(options.env.npm_config_registry).toBe(
        'https://sentinel.example.com/'
      );
    });

    it('keeps the overlay when a pnpm >= 11 view is forced through npm', async () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'pnpm' },
      });
      (existsSync as Mock).mockReturnValue(false);
      vi.spyOn(childProcess, 'execSync').mockReturnValue('11.2.0' as any);
      mockGetNpmSpawnRegistryEnv.mockReturnValue({
        npm_config_registry: 'https://sentinel.example.com/',
      });

      await packageRegistryView('nx', 'latest', ['--json'], { forceNpm: true });

      const [file, , options] = execMock.mock.calls[0];
      expect(file).toBe('npm');
      expect(options.env.npm_config_registry).toBe(
        'https://sentinel.example.com/'
      );
      expect(options.env.npm_config_force).toBe('true');
    });

    it('should query the bare package name when no version is given', async () => {
      // The full packument is fetched with an empty version, so the spec stays
      // the bare name rather than carrying a trailing `@`.
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'npm' },
      });

      await packageRegistryView('nx', '', ['--json']);

      const [, fileArgs] = execMock.mock.calls[0];
      expect(fileArgs).toEqual(['view', 'nx', '--json']);
    });

    it('should pass each argument through as its own argv entry', async () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'npm' },
      });

      await packageRegistryView('nx', 'latest', [
        'nx-migrations',
        'ng-update',
        '--json',
      ]);

      const [, fileArgs] = execMock.mock.calls[0];
      expect(fileArgs).toEqual([
        'view',
        'nx@latest',
        'nx-migrations',
        'ng-update',
        '--json',
      ]);
    });

    it.each([
      '--userconfig=/tmp/other.npmrc',
      '-g',
      '../outside',
      '/tmp/outside',
      'https://example.com/pkg.tgz',
      '',
    ])('should not hand %j to the package manager', async (pkg) => {
      await expect(
        packageRegistryView(pkg, 'latest', ['version'])
      ).rejects.toThrow(`Invalid package name: "${pkg}".`);

      expect(execMock).not.toHaveBeenCalled();
    });

    it('should keep a shell on Windows and quote every argument', async () => {
      // Node refuses to execFile the package manager's .cmd shim without a
      // shell, so the spawn stays on exec there.
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'npm' },
      });
      const shellMock = vi.spyOn(childProcess, 'exec').mockImplementation(((
        _cmd: string,
        options: any,
        callback: any
      ) => {
        const cb = typeof options === 'function' ? options : callback;
        cb(null, { stdout: '' });
        return undefined;
      }) as any);
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'win32' });

      try {
        await packageRegistryView('nx', '>=0.0.0', ['--json']);
      } finally {
        Object.defineProperty(process, 'platform', platform);
      }

      expect(execMock).not.toHaveBeenCalled();
      const [cmd] = shellMock.mock.calls[0];
      expect(cmd).toBe('npm view "nx@>=0.0.0" --json');
    });

    it('should run from the workspace root and apply the registry overlay to the spawn env', async () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'bun' },
      });
      vi.spyOn(childProcess, 'execSync').mockReturnValue('1.2.0' as any);
      (existsSync as Mock).mockImplementation(
        (p: string) => p === join(workspaceRoot, 'package.json')
      );
      const overlaySpy = mockGetNpmSpawnRegistryEnv.mockReturnValue({
        npm_config_registry: 'https://sentinel.example.com/',
      });

      await packageRegistryView('nx', 'latest', ['--json']);

      const [, , options] = execMock.mock.calls[0];
      expect(options.cwd).toBe(workspaceRoot);
      expect(options.env.npm_config_registry).toBe(
        'https://sentinel.example.com/'
      );
      expect(overlaySpy).toHaveBeenNthCalledWith(
        1,
        'nx',
        workspaceRoot,
        'bun',
        '1.2.0'
      );
    });

    it('resolves the package manager version once per root and reuses it across calls', async () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'bun' },
      });
      // No package.json on disk, so the version resolves through execSync, which
      // this spy owns.
      (existsSync as Mock).mockReturnValue(false);
      const versionSpy = vi
        .spyOn(childProcess, 'execSync')
        .mockReturnValue('1.2.0' as any);
      const overlaySpy = mockGetNpmSpawnRegistryEnv.mockReturnValue({});

      await packageRegistryView('nx', 'latest', ['--json']);
      // The second call hits the cache, so the changed mock must not reach it.
      versionSpy.mockReturnValue('9.9.9' as any);
      await packageRegistryView('nx', 'latest', ['--json']);

      expect(versionSpy).toHaveBeenCalledTimes(1);
      expect(overlaySpy.mock.calls.map((c) => c[3])).toEqual([
        '1.2.0',
        '1.2.0',
      ]);
    });

    it('should drop an ambient npm config key that spells an overlaid setting differently', async () => {
      // npm's env tier is last-write-wins over the key order it receives and the
      // spawn path's shells rebuild that order, so both spellings surviving would
      // let the ambient one win.
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'bun' },
      });
      vi.spyOn(childProcess, 'execSync').mockReturnValue('1.2.0' as any);
      mockGetNpmSpawnRegistryEnv.mockReturnValue({
        npm_config_registry: 'https://sentinel.example.com/',
      });
      const saved = process.env.NPM_CONFIG_REGISTRY;
      process.env.NPM_CONFIG_REGISTRY = 'https://ambient.example.com/';

      try {
        await packageRegistryView('nx', 'latest', ['--json']);
      } finally {
        if (saved === undefined) {
          delete process.env.NPM_CONFIG_REGISTRY;
        } else {
          process.env.NPM_CONFIG_REGISTRY = saved;
        }
      }

      const [, , options] = execMock.mock.calls[0];
      expect(options.env.NPM_CONFIG_REGISTRY).toBeUndefined();
      expect(options.env.npm_config_registry).toBe(
        'https://sentinel.example.com/'
      );
    });

    it('should drop an ambient credential the workspace pnpm 11.0-11.5 ignores from an npm-forced view', async () => {
      // The overlay does not carry the setting, so only mergeNpmConfigEnv's third
      // argument (ignoresNpmConfigEnv) drops it here.
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'pnpm' },
      });
      (existsSync as Mock).mockReturnValue(false);
      vi.spyOn(childProcess, 'execSync').mockReturnValue('11.5.0' as any);
      mockGetNpmSpawnRegistryEnv.mockReturnValue({});
      const key = 'npm_config_//reg.example.com/:_authToken';
      const saved = process.env[key];
      process.env[key] = 'ambient-token';

      try {
        await packageRegistryView('nx', 'latest', ['--json'], {
          forceNpm: true,
        });
      } finally {
        if (saved === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = saved;
        }
      }

      const [, , options] = execMock.mock.calls[0];
      expect(options.env[key]).toBeUndefined();
    });

    it('should keep an ambient URL-scoped credential pnpm reads from 11.6.0 on in an npm-forced view', async () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'pnpm' },
      });
      (existsSync as Mock).mockReturnValue(false);
      vi.spyOn(childProcess, 'execSync').mockReturnValue('11.6.0' as any);
      mockGetNpmSpawnRegistryEnv.mockReturnValue({});
      const key = 'npm_config_//reg.example.com/:_authToken';
      const saved = process.env[key];
      process.env[key] = 'ambient-token';

      try {
        await packageRegistryView('nx', 'latest', ['--json'], {
          forceNpm: true,
        });
      } finally {
        if (saved === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = saved;
        }
      }

      const [, , options] = execMock.mock.calls[0];
      expect(options.env[key]).toBe('ambient-token');
    });

    it('redacts a credential embedded in a registry URL from a view failure', async () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'npm' },
      });
      const leakyUrl = 'https://SECRET-TOKEN-123@reg.example.com/nx';
      execMock.mockImplementation(((
        _file: string,
        _args: string[],
        options: any,
        callback: any
      ) => {
        const cb = typeof options === 'function' ? options : callback;
        const err: any = new Error(
          `Command failed: npm view\nnpm error request to ${leakyUrl} failed`
        );
        err.stderr = `npm error request to ${leakyUrl} failed`;
        err.stdout = `request to ${leakyUrl}`;
        cb(err);
        return undefined;
      }) as any);

      let caught: any;
      try {
        await packageRegistryView('nx', 'latest', ['--json']);
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeDefined();
      const text = [caught.message, caught.stderr, caught.stdout].join('\n');
      expect(text).not.toContain('SECRET-TOKEN-123');
      expect(text).toContain('https://***@reg.example.com/nx');
    });

    it('redacts a password with a raw @ up to the last @ of the authority', async () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'npm' },
      });
      const leakyUrl =
        'https://ci-user:Tr0ub4dor@S3cr3tTail@reg.example.com/nx';
      execMock.mockImplementation(((
        _file: string,
        _args: string[],
        options: any,
        callback: any
      ) => {
        const cb = typeof options === 'function' ? options : callback;
        const err: any = new Error(
          `Command failed: npm view\nnpm error request to ${leakyUrl} failed`
        );
        // An `@` past the authority belongs to the package spec.
        err.stderr = `npm error request to ${leakyUrl}@1.0.0 failed`;
        cb(err);
        return undefined;
      }) as any);

      let caught: any;
      try {
        await packageRegistryView('nx', 'latest', ['--json']);
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeDefined();
      const text = [caught.message, caught.stderr].join('\n');
      expect(text).not.toContain('S3cr3tTail');
      expect(text).toContain('https://***@reg.example.com/nx failed');
      expect(text).toContain('https://***@reg.example.com/nx@1.0.0 failed');
    });

    it('should resolve config from the Nx installation directory in a non-JS workspace', async () => {
      const installationPath = join(workspaceRoot, '.nx', 'installation');
      (existsSync as Mock).mockReturnValue(false);
      (statSync as Mock).mockReturnValue({ isDirectory: () => true });
      const overlaySpy = mockGetNpmSpawnRegistryEnv.mockReturnValue({});

      await packageRegistryView('nx', 'latest', ['--json']);

      const [, , options] = execMock.mock.calls[0];
      expect(options.cwd).toBe(installationPath);
      expect(overlaySpy.mock.calls[0][1]).toBe(installationPath);
    });

    it('should fall back to the workspace root when the Nx installation directory does not exist', async () => {
      (existsSync as Mock).mockReturnValue(false);
      (statSync as Mock).mockImplementation(() => {
        throw new Error('ENOENT: no such file or directory');
      });
      mockGetNpmSpawnRegistryEnv.mockReturnValue({});

      await packageRegistryView('nx', 'latest', ['--json']);

      const [, , options] = execMock.mock.calls[0];
      expect(options.cwd).toBe(workspaceRoot);
    });

    it('should fall back to the workspace root when the Nx installation path is not a directory', async () => {
      const installationPath = join(workspaceRoot, '.nx', 'installation');
      (existsSync as Mock).mockImplementation(
        (p: string) => p === installationPath
      );
      (statSync as Mock).mockReturnValue({ isDirectory: () => false });
      mockGetNpmSpawnRegistryEnv.mockReturnValue({});

      await packageRegistryView('nx', 'latest', ['--json']);

      const [, , options] = execMock.mock.calls[0];
      expect(options.cwd).toBe(workspaceRoot);
    });
  });

  describe('parseRegistryViewJson', () => {
    it('returns a bare value unchanged', () => {
      expect(parseRegistryViewJson('{"version":"1.0.0"}')).toEqual({
        version: '1.0.0',
      });
    });

    it('unwraps the one-element array npm 12 prints for an exact spec', () => {
      expect(parseRegistryViewJson('[{"version":"1.0.0"}]')).toEqual({
        version: '1.0.0',
      });
    });

    it('keeps a multi-version array intact', () => {
      expect(
        parseRegistryViewJson('[{"version":"1.0.0"},{"version":"1.1.0"}]')
      ).toEqual([{ version: '1.0.0' }, { version: '1.1.0' }]);
    });
  });

  describe('packageRegistryPack', () => {
    let execMock: MockInstance;

    beforeEach(() => {
      clearPackageManagerVersionCache();
      // clearAllMocks keeps implementations, so pin the default here or a
      // test's statSync stub would leak into its neighbors.
      (statSync as Mock).mockImplementation(() => {
        throw new Error('ENOENT: no such file or directory');
      });
      execMock = vi.spyOn(childProcess, 'execFile').mockImplementation(((
        _file: string,
        _args: string[],
        options: any,
        callback: any
      ) => {
        const cb = typeof options === 'function' ? options : callback;
        cb(null, { stdout: 'nx-1.0.0.tgz' });
        return undefined;
      }) as any);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.clearAllMocks();
    });

    it('should force npm to bypass devEngines enforcement', async () => {
      await packageRegistryPack('/tmp/pack', 'nx', '1.0.0');

      const [file, fileArgs, options] = execMock.mock.calls[0];
      expect(file).toBe('npm');
      expect(fileArgs).toEqual([
        'pack',
        'nx@1.0.0',
        '--pack-destination',
        '/tmp/pack',
      ]);
      expect(options.env.npm_config_force).toBe('true');
    });

    it('should keep npm from running scripts of what it packs', async () => {
      vi.stubEnv('npm_config_ignore_scripts', 'false');
      await packageRegistryPack('/tmp/pack', 'nx', '1.0.0');
      vi.unstubAllEnvs();

      const [, , options] = execMock.mock.calls[0];
      expect(options.env.npm_config_ignore_scripts).toBe('true');
    });

    it('should not hand a flag-shaped package name to npm', async () => {
      await expect(
        packageRegistryPack('/tmp/pack', '--userconfig=/tmp/x', '1.0.0')
      ).rejects.toThrow('Invalid package name: "--userconfig=/tmp/x".');

      expect(execMock).not.toHaveBeenCalled();
    });

    it('should leave npm min-release-age alone by default', async () => {
      await packageRegistryPack('/tmp/pack', 'nx', '1.0.0');

      const [, , options] = execMock.mock.calls[0];
      expect(options.env.npm_config_min_release_age).toBeUndefined();
    });

    it('should disable npm min-release-age when the caller vouches for the version', async () => {
      await packageRegistryPack('/tmp/pack', 'nx', '1.0.0', {
        bypassMinReleaseAge: true,
      });

      const [, , options] = execMock.mock.calls[0];
      expect(options.env.npm_config_min_release_age).toBe('0');
    });

    it('should pass --pack-destination and run from the workspace root with the overlay', async () => {
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'bun' },
      });
      vi.spyOn(childProcess, 'execSync').mockReturnValue('1.2.0' as any);
      (existsSync as Mock).mockImplementation(
        (p: string) => p === join(workspaceRoot, 'package.json')
      );
      const overlaySpy = mockGetNpmSpawnRegistryEnv.mockReturnValue({
        npm_config_registry: 'https://sentinel.example.com/',
      });

      await packageRegistryPack('/tmp/pack', 'nx', '1.0.0');

      const [, fileArgs, options] = execMock.mock.calls[0];
      expect(fileArgs).toEqual([
        'pack',
        'nx@1.0.0',
        '--pack-destination',
        '/tmp/pack',
      ]);
      expect(options.cwd).toBe(workspaceRoot);
      expect(options.env.npm_config_registry).toBe(
        'https://sentinel.example.com/'
      );
      expect(overlaySpy).toHaveBeenNthCalledWith(
        1,
        'nx',
        workspaceRoot,
        'bun',
        '1.2.0'
      );
    });

    it('should drop an ambient credential the workspace pnpm 11.0-11.5 ignores', async () => {
      // The overlay does not carry the setting, so only mergeNpmConfigEnv's third
      // argument (ignoresNpmConfigEnv) drops it here.
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'pnpm' },
      });
      (existsSync as Mock).mockReturnValue(false);
      vi.spyOn(childProcess, 'execSync').mockReturnValue('11.5.0' as any);
      mockGetNpmSpawnRegistryEnv.mockReturnValue({});
      const key = 'npm_config_//reg.example.com/:_authToken';
      const saved = process.env[key];
      process.env[key] = 'ambient-token';

      try {
        await packageRegistryPack('/tmp/pack', 'nx', '1.0.0');
      } finally {
        if (saved === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = saved;
        }
      }

      const [, , options] = execMock.mock.calls[0];
      expect(options.env[key]).toBeUndefined();
    });

    it('redacts a credential embedded in a registry URL from a pack failure', async () => {
      const leakyUrl = 'https://SECRET-TOKEN-123@reg.example.com/nx';
      execMock.mockImplementation(((
        _file: string,
        _args: string[],
        options: any,
        callback: any
      ) => {
        const cb = typeof options === 'function' ? options : callback;
        const err: any = new Error(
          `Command failed: npm pack\nnpm error request to ${leakyUrl} failed`
        );
        err.stderr = `npm error request to ${leakyUrl} failed`;
        cb(err);
        return undefined;
      }) as any);

      let caught: any;
      try {
        await packageRegistryPack('/tmp/pack', 'nx', '1.0.0');
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeDefined();
      const text = [caught.message, caught.stderr].join('\n');
      expect(text).not.toContain('SECRET-TOKEN-123');
      expect(text).toContain('https://***@reg.example.com/nx');
    });

    it('should resolve config from the Nx installation directory in a non-JS workspace', async () => {
      const installationPath = join(workspaceRoot, '.nx', 'installation');
      (existsSync as Mock).mockReturnValue(false);
      (statSync as Mock).mockReturnValue({ isDirectory: () => true });
      const overlaySpy = mockGetNpmSpawnRegistryEnv.mockReturnValue({});

      await packageRegistryPack('/tmp/pack', 'nx', '1.0.0');

      const [, , options] = execMock.mock.calls[0];
      expect(options.cwd).toBe(installationPath);
      expect(overlaySpy.mock.calls[0][1]).toBe(installationPath);
    });
  });

  describe('resolvePackageVersionUsingRegistry', () => {
    beforeEach(() => {
      clearPackageManagerVersionCache();
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'npm' },
      });
      (existsSync as Mock).mockReturnValue(false);
      (statSync as Mock).mockImplementation(() => {
        throw new Error('ENOENT: no such file or directory');
      });
      vi.spyOn(childProcess, 'execSync').mockReturnValue('10.0.0' as any);
      mockGetNpmSpawnRegistryEnv.mockReturnValue({});
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.clearAllMocks();
    });

    it('redacts a credential embedded in a registry URL from the error cause', async () => {
      // npm masks only the password half of URL userinfo, so the token sits in the
      // username position here.
      const leakyUrl = 'https://SECRET-TOKEN-123@reg.example.com/nx';
      vi.spyOn(childProcess, 'execFile').mockImplementation(((
        _file: string,
        _args: string[],
        options: any,
        callback: any
      ) => {
        const cb = typeof options === 'function' ? options : callback;
        const err: any = new Error(
          `Command failed: npm view\nnpm error request to ${leakyUrl} failed`
        );
        err.stderr = `npm error request to ${leakyUrl} failed`;
        err.stack = `${err.message}\n    at <anonymous>`;
        cb(err);
        return undefined;
      }) as any);

      let caught: any;
      try {
        await resolvePackageVersionUsingRegistry('nx', 'latest');
      } catch (e) {
        caught = e;
      }

      expect(caught).toBeDefined();
      const causeText = [
        caught.cause?.message,
        caught.cause?.stack,
        caught.cause?.stderr,
      ].join('\n');
      expect(causeText).not.toContain('SECRET-TOKEN-123');
      expect(causeText).toContain('https://***@reg.example.com/nx');
    });

    function mockViewOutput(stdout: string) {
      vi.spyOn(childProcess, 'execFile').mockImplementation(((
        _file: string,
        _args: string[],
        options: any,
        callback: any
      ) => {
        const cb = typeof options === 'function' ? options : callback;
        cb(null, { stdout });
        return undefined;
      }) as any);
    }

    it('returns the version the registry reports', async () => {
      mockViewOutput('3.0.0\n');

      await expect(
        resolvePackageVersionUsingRegistry('pkg', 'latest')
      ).resolves.toBe('3.0.0');
    });

    it('returns the highest of the versions matching a range', async () => {
      mockViewOutput("pkg@3.0.0 '3.0.0'\npkg@3.1.0 '3.1.0'\n");

      await expect(
        resolvePackageVersionUsingRegistry('pkg', '^3.0.0')
      ).resolves.toBe('3.1.0');
    });

    it.each([
      ['a single release', 'git+https://git.example.com/pkg.git\n'],
      [
        'one of several releases',
        "pkg@3.0.0 '3.0.0'\npkg@3.1.0 'git+https://git.example.com/pkg.git'\n",
      ],
    ])(
      'rejects a version field of %s that is not a version',
      async (_, stdout) => {
        mockViewOutput(stdout);

        await expect(
          resolvePackageVersionUsingRegistry('pkg', '^3.0.0')
        ).rejects.toBeInstanceOf(InvalidResolvedVersionError);
      }
    );
  });

  describe('resolvePackageVersionUsingInstallation', () => {
    beforeEach(() => {
      clearPackageManagerVersionCache();
      vi.spyOn(configModule, 'readNxJson').mockReturnValue({
        cli: { packageManager: 'yarn' },
      });
      (existsSync as Mock).mockReturnValue(false);
      (statSync as Mock).mockImplementation(() => {
        throw new Error('ENOENT: no such file or directory');
      });
      (readFileSync as Mock).mockImplementation(require('fs').readFileSync);
      vi.spyOn(childProcess, 'execSync').mockReturnValue('10.0.0' as any);
    });

    afterEach(() => {
      vi.restoreAllMocks();
      vi.clearAllMocks();
    });

    // The add command lands the given package.json in the temp directory.
    function mockInstalledPackageJson(packageJson: object) {
      vi.spyOn(childProcess, 'exec').mockImplementation(((
        _command: string,
        options: any,
        callback: any
      ) => {
        mkdirSync(join(options.cwd, 'node_modules/pkg'), { recursive: true });
        writeFileSync(
          join(options.cwd, 'node_modules/pkg/package.json'),
          JSON.stringify(packageJson)
        );
        callback(null, { stdout: '' });
        return undefined;
      }) as any);
    }

    it('returns the version of the installed package', async () => {
      mockInstalledPackageJson({ name: 'pkg', version: '4.0.0' });

      await expect(
        resolvePackageVersionUsingInstallation('pkg', 'latest')
      ).resolves.toBe('4.0.0');
    });

    it('rejects a version of the installed package that is not a version', async () => {
      mockInstalledPackageJson({
        name: 'pkg',
        version: 'git+https://git.example.com/pkg.git',
      });

      await expect(
        resolvePackageVersionUsingInstallation('pkg', 'latest')
      ).rejects.toBeInstanceOf(InvalidResolvedVersionError);
    });

    it('passes the package spec to the shell as a single argument', async () => {
      const execMock = vi.spyOn(childProcess, 'exec').mockImplementation(((
        _cmd: string,
        options: any,
        callback: any
      ) => {
        const cb = typeof options === 'function' ? options : callback;
        cb(new Error('install failed'));
        return undefined;
      }) as any);
      const platform = Object.getOwnPropertyDescriptor(process, 'platform');
      Object.defineProperty(process, 'platform', { value: 'linux' });

      try {
        await expect(
          resolvePackageVersionUsingInstallation(
            'typescript',
            'latest; echo x > marker'
          )
        ).rejects.toThrow('install failed');
      } finally {
        Object.defineProperty(process, 'platform', platform);
      }

      expect(execMock.mock.calls[0][0]).toContain(
        " 'typescript@latest; echo x > marker'"
      );
    });

    it.each([
      ['1.22.22', 'yarn add -W mypackage@next --ignore-scripts'],
      ['4.0.0', 'yarn add mypackage@next'],
    ])(
      'installs without lifecycle scripts with yarn %s',
      async (version, expectedCommand) => {
        clearPackageManagerVersionCache();
        vi.spyOn(configModule, 'readNxJson').mockReturnValue({
          cli: { packageManager: 'yarn' },
        });
        (existsSync as Mock).mockReturnValue(false);
        vi.spyOn(childProcess, 'execSync').mockReturnValue(version as any);
        const exec = vi.spyOn(childProcess, 'exec').mockImplementation(((
          _command: string,
          _options: any,
          callback: any
        ) => {
          callback(new Error('install stubbed'));
          return undefined;
        }) as any);

        await expect(
          resolvePackageVersionUsingInstallation('mypackage', 'next')
        ).rejects.toThrow('install stubbed');

        const [command, options] = exec.mock.calls[0];
        expect(command).toBe(expectedCommand);
        expect((options as any).env.YARN_ENABLE_SCRIPTS).toBe('false');
      }
    );

    it('should not hand a flag-shaped package name to the package manager', async () => {
      const execMock = vi.spyOn(childProcess, 'exec');

      await expect(
        resolvePackageVersionUsingInstallation('--userconfig=/tmp/x', 'latest')
      ).rejects.toThrow('Invalid package name: "--userconfig=/tmp/x".');

      expect(execMock).not.toHaveBeenCalled();
    });
  });

  describe('assertValidPackageName', () => {
    it.each([
      'nx',
      '@nx/js',
      'JSONStream',
      'lodash.merge',
      'a_b-c~d',
      '7zip',
      '@scope/_plugin',
      '@scope/-plugin',
      '@_scope/plugin',
      '@-scope/plugin',
    ])('should accept %j', (name) => {
      expect(() => assertValidPackageName(name)).not.toThrow();
    });

    it.each([
      '--userconfig=/tmp/other.npmrc',
      '-g',
      '.hidden',
      '_private',
      '@scope/.plugin',
      '@scope',
      '@scope/',
      '@/name',
      'name/extra',
      '@scope/../outside',
      'nx@latest',
      'nx; id',
      '$(id)',
      '',
    ])('should reject %j', (name) => {
      expect(() => assertValidPackageName(name)).toThrow(
        /Invalid package name/
      );
    });
  });
});
