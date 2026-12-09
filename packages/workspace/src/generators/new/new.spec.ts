import type { MockInstance } from 'vitest';
import * as childProcess from 'child_process';
import { join } from 'path';
import { readJson, Tree, writeJson } from '@nx/devkit/generators';
import * as devkitGenerators from '@nx/devkit/generators';
import * as devkitWorkspace from '@nx/devkit/workspace';
import { createTree } from '@nx/devkit/testing';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { load } from '@zkochan/js-yaml';
import {
  angularCliVersion,
  nxVersion,
  typescriptVersion,
} from '../../utils/versions';
import { Preset } from '../utils/presets';
import { newGenerator, NormalizedSchema } from './new';
import * as getNpmPackageVersion from './../utils/get-npm-package-version';
import * as generatePreset from './generate-preset';

vi.mock('child_process', { spy: true });

// Hoisted so the mock factory and the tests share one function without a
// static import: specs outside packages/nx may not import nx/src directly.
const { packageRegistryView, pinnedPnpmVersion } = vi.hoisted(() => ({
  packageRegistryView: vi.fn(),
  // Set by a test to skip the `pnpm --version` probe the helper runs when the
  // generated package.json carries no packageManager pin.
  pinnedPnpmVersion: { value: undefined as string | undefined },
}));
vi.mock('nx/src/utils/package-manager', async (importOriginal) => {
  const original = await importOriginal<{
    getPackageManagerVersion: (...args: unknown[]) => string;
  }>();
  return {
    ...original,
    packageRegistryView,
    getPackageManagerVersion: (...args: unknown[]) =>
      pinnedPnpmVersion.value ?? original.getPackageManagerVersion(...args),
  };
});

const DEFAULT_PACKAGE_VERSION = '1.0.0';

const defaultOptions: Omit<
  NormalizedSchema,
  'name' | 'directory' | 'appName' | 'isCustomPreset'
> = {
  preset: Preset.Apps,
  skipInstall: false,
  linter: 'eslint',
  defaultBase: 'main',
};

describe('new', () => {
  let tree: Tree;
  let tempFs: TempFs;
  let installPackagesTaskSpy: MockInstance;
  let generatePresetSpy: MockInstance;
  let getNpmPackageVersionSpy: MockInstance;

  beforeEach(() => {
    tempFs = new TempFs('new-spec');
    tree = createTree();
    // A real dir for the package manager version check, outside the repo so
    // prettier does not pick up the repo's .editorconfig.
    tree.root = tempFs.tempDir;

    installPackagesTaskSpy = vi
      .spyOn(devkitGenerators, 'installPackagesTask')
      .mockImplementation(() => undefined);

    generatePresetSpy = vi
      .spyOn(generatePreset, 'generatePreset')
      .mockImplementation(async () => undefined);

    getNpmPackageVersionSpy = vi
      .spyOn(getNpmPackageVersion, 'getNpmPackageVersion')
      .mockImplementation(
        (name, version) => version ?? DEFAULT_PACKAGE_VERSION
      );
  });

  afterEach(() => {
    vi.resetAllMocks();
    pinnedPnpmVersion.value = undefined;
    tempFs.cleanup();
  });

  it('should generate an empty nx.json', async () => {
    await (
      await newGenerator(tree, {
        ...defaultOptions,
        name: 'my-workspace',
        directory: 'my-workspace',
        appName: 'app',
      })
    )();
    expect(readJson(tree, 'my-workspace/nx.json')).toMatchSnapshot();
    expect(installPackagesTaskSpy).toHaveBeenCalled();
    expect(generatePresetSpy).toHaveBeenCalled();
  });

  it('should skip install', async () => {
    await (
      await newGenerator(tree, {
        ...defaultOptions,
        name: 'my-workspace',
        directory: 'my-workspace',
        appName: 'app',
        skipInstall: true,
      })
    )();
    expect(readJson(tree, 'my-workspace/nx.json')).toMatchSnapshot();
    expect(installPackagesTaskSpy).not.toHaveBeenCalled();
    expect(generatePresetSpy).toHaveBeenCalled();
  });

  it('uses the native workspace path for the package manager preinstall command', async () => {
    pinnedPnpmVersion.value = '4.19.0';
    const task = await newGenerator(tree, {
      ...defaultOptions,
      name: 'my-workspace',
      directory: 'my-workspace',
      appName: 'app',
      packageManager: 'yarn',
    });
    tree.root = 'D:\\projects';

    vi.spyOn(devkitWorkspace, 'getPackageManagerCommand').mockReturnValue({
      preInstall: 'yarn set version 4.19.0',
    } as ReturnType<typeof devkitWorkspace.getPackageManagerCommand>);
    const execSyncSpy = vi.spyOn(childProcess, 'execSync').mockReturnValue('');

    await task();

    expect(execSyncSpy).toHaveBeenCalledWith(
      'yarn set version 4.19.0',
      expect.objectContaining({ cwd: join('D:\\projects', 'my-workspace') })
    );
  });

  describe('--preset', () => {
    it('should generate necessary npm dependencies for empty preset', async () => {
      vi.spyOn(devkitWorkspace, 'getPackageManagerVersion').mockReturnValue(
        '10.0.0'
      );
      await newGenerator(tree, {
        ...defaultOptions,
        name: 'my-workspace',
        directory: 'my-workspace',
        appName: 'app',
        preset: Preset.Apps,
      });

      expect(readJson(tree, 'my-workspace/package.json')).toMatchSnapshot();
    });

    it('should pin typescript for the apps preset', async () => {
      await newGenerator(tree, {
        ...defaultOptions,
        name: 'my-workspace',
        directory: 'my-workspace',
        appName: 'app',
        preset: Preset.Apps,
      });

      const { devDependencies } = readJson(tree, 'my-workspace/package.json');
      expect(devDependencies.typescript).toBe(typescriptVersion);
    });

    it('should not add typescript for the npm preset', async () => {
      await newGenerator(tree, {
        ...defaultOptions,
        name: 'my-workspace',
        directory: 'my-workspace',
        appName: 'app',
        preset: Preset.NPM,
      });

      const { devDependencies } = readJson(tree, 'my-workspace/package.json');
      expect(devDependencies).not.toHaveProperty('typescript');
    });

    it('should generate necessary npm dependencies for ts preset', async () => {
      await newGenerator(tree, {
        ...defaultOptions,
        name: 'my-workspace',
        directory: 'my-workspace',
        appName: 'app',
        preset: Preset.TS,
      });

      const { devDependencies } = readJson(tree, 'my-workspace/package.json');
      expect(devDependencies).toStrictEqual({
        '@nx/js': nxVersion,
        '@nx/workspace': nxVersion,
        nx: nxVersion,
        typescript: typescriptVersion,
      });
    });

    it('should not add typescript for ts-standalone preset when using js', async () => {
      await newGenerator(tree, {
        ...defaultOptions,
        name: 'my-workspace',
        directory: 'my-workspace',
        appName: 'app',
        preset: Preset.TsStandalone,
        js: true,
      });

      const { devDependencies } = readJson(tree, 'my-workspace/package.json');
      expect(devDependencies).not.toHaveProperty('typescript');
    });

    it('should generate necessary npm dependencies for react preset', async () => {
      await newGenerator(tree, {
        ...defaultOptions,
        name: 'my-workspace',
        directory: 'my-workspace',
        appName: 'app',
        preset: Preset.ReactMonorepo,
        bundler: 'vite',
      });

      const { devDependencies } = readJson(tree, 'my-workspace/package.json');
      expect(devDependencies).toStrictEqual({
        '@nx/react': nxVersion,
        '@nx/vite': nxVersion,
        '@nx/workspace': nxVersion,
        nx: nxVersion,
        typescript: typescriptVersion,
      });
    });

    it('should generate necessary npm dependencies for vue preset', async () => {
      await newGenerator(tree, {
        ...defaultOptions,
        name: 'my-workspace',
        directory: 'my-workspace',
        appName: 'app',
        e2eTestRunner: 'cypress',
        preset: Preset.VueMonorepo,
      });

      const { devDependencies } = readJson(tree, 'my-workspace/package.json');
      expect(devDependencies).toStrictEqual({
        '@nx/vue': nxVersion,
        '@nx/cypress': nxVersion,
        '@nx/vite': nxVersion,
        '@nx/workspace': nxVersion,
        nx: nxVersion,
        typescript: typescriptVersion,
      });
    });

    it('should generate necessary npm dependencies for nuxt preset', async () => {
      await newGenerator(tree, {
        ...defaultOptions,
        name: 'my-workspace',
        directory: 'my-workspace',
        appName: 'app',
        e2eTestRunner: 'cypress',
        preset: Preset.Nuxt,
      });

      const { devDependencies } = readJson(tree, 'my-workspace/package.json');
      expect(devDependencies).toStrictEqual({
        '@nx/nuxt': nxVersion,
        '@nx/cypress': nxVersion,
        '@nx/workspace': nxVersion,
        nx: nxVersion,
        typescript: typescriptVersion,
      });
    });

    it.each([
      ['webpack', {}],
      ['rspack', { '@nx/rspack': nxVersion }],
    ] as const)(
      'should generate bootstrap dependencies for angular preset with %s',
      async (bundler, expectedBundlerDependencies) => {
        await newGenerator(tree, {
          ...defaultOptions,
          name: 'my-workspace',
          directory: 'my-workspace',
          appName: 'app',
          preset: Preset.AngularMonorepo,
          bundler,
        });

        const { devDependencies } = readJson(tree, 'my-workspace/package.json');
        expect(devDependencies).toStrictEqual({
          ...expectedBundlerDependencies,
          '@angular-devkit/core': angularCliVersion,
          '@nx/angular': nxVersion,
          '@nx/workspace': nxVersion,
          nx: nxVersion,
          typescript: typescriptVersion,
        });
      }
    );

    describe('custom presets', () => {
      let originalValue;
      beforeEach(() => {
        originalValue = process.env['NX_E2E_PRESET_VERSION'];
      });

      afterEach(() => {
        if (originalValue) {
          process.env['NX_E2E_PRESET_VERSION'] = originalValue;
        } else {
          delete process.env['NX_E2E_PRESET_VERSION'];
        }
        vi.restoreAllMocks();
      });
      // the process of actual resolving of a version relies on npm and is mocked here,
      // thus "package@2" is expected to be resolved with version "2" instead of "2.0.0"
      const versionAsPath =
        '/Users/username/3rd-party-pkg/dist/packages/3rd-party-pkg-1.12.5.tgz';
      test.each`
        preset                       | presetVersion    | expectedVersion
        ${'3rd-party-package'}       | ${undefined}     | ${DEFAULT_PACKAGE_VERSION}
        ${'3rd-party-package@1.1.2'} | ${undefined}     | ${'1.1.2'}
        ${'3rd-party-package@2'}     | ${undefined}     | ${'2'}
        ${'3rd-party-package'}       | ${'latest'}      | ${'latest'}
        ${'3rd-party-package'}       | ${'1.1.1'}       | ${'1.1.1'}
        ${'3rd-party-package'}       | ${versionAsPath} | ${versionAsPath}
        ${'3rd-party-package@2.3.4'} | ${'1.1.1'}       | ${'1.1.1'}
      `(
        'should add custom preset "$preset" with a correct expectedVersion "$expectedVersion" when presetVersion is "$presetVersion"',
        async ({ presetVersion, preset, expectedVersion }) => {
          if (presetVersion) {
            process.env['NX_E2E_PRESET_VERSION'] = presetVersion;
          }

          await newGenerator(tree, {
            ...defaultOptions,
            name: 'my-workspace',
            directory: 'my-workspace',
            appName: 'app',
            preset,
          });

          const { devDependencies, dependencies } = readJson(
            tree,
            'my-workspace/package.json'
          );
          expect(dependencies).toStrictEqual({
            '3rd-party-package': expectedVersion,
          });
          expect(devDependencies).toStrictEqual({
            '@nx/workspace': nxVersion,
            nx: nxVersion,
          });
        }
      );

      it('should record the build-script decisions a preset declares before the first pnpm install', async () => {
        // No terminal to ask in, so a declared `true` is recorded as blocked.
        process.env.NX_INTERACTIVE = 'false';
        pinnedPnpmVersion.value = '11.22.0';
        packageRegistryView.mockResolvedValue(
          JSON.stringify({ esbuild: false, workerd: true })
        );

        await newGenerator(tree, {
          ...defaultOptions,
          name: 'my-workspace',
          directory: 'my-workspace',
          appName: 'app',
          preset: '3rd-party-package@1.1.2',
          packageManager: 'pnpm',
        });

        expect(packageRegistryView).toHaveBeenCalledWith(
          '3rd-party-package',
          '1.1.2',
          ['pnpm.allowBuilds', '--json']
        );
        expect(
          load(readFile(tree, 'my-workspace/pnpm-workspace.yaml'))
        ).toStrictEqual({
          autoInstallPeers: true,
          allowBuilds: {
            nx: true,
            '3rd-party-package': false,
            esbuild: false,
            workerd: false,
          },
        });
        delete process.env.NX_INTERACTIVE;
        pinnedPnpmVersion.value = undefined;
      });

      it('should not query the registry for a preset when not using pnpm', async () => {
        await newGenerator(tree, {
          ...defaultOptions,
          name: 'my-workspace',
          directory: 'my-workspace',
          appName: 'app',
          preset: '3rd-party-package',
          packageManager: 'npm',
        });

        expect(packageRegistryView).not.toHaveBeenCalled();
      });

      it('should deny the build script of a custom preset on pnpm 11', async () => {
        process.env['NX_E2E_PRESET_VERSION'] = '1.1.1';
        vi.spyOn(devkitWorkspace, 'getPackageManagerVersion').mockReturnValue(
          '11.22.0'
        );

        await newGenerator(tree, {
          ...defaultOptions,
          name: 'my-workspace',
          directory: 'my-workspace',
          appName: 'app',
          preset: '3rd-party-package',
          packageManager: 'pnpm',
        });

        expect(
          load(readFile(tree, 'my-workspace/pnpm-workspace.yaml'))
        ).toStrictEqual({
          autoInstallPeers: true,
          allowBuilds: { nx: true, '3rd-party-package': false },
        });
      });
    });
  });

  it('should not modify any existing files', async () => {
    const packageJson = {
      dependencies: {
        existing: 'latest',
      },
    };
    const eslintConfig = {
      rules: {},
    };
    writeJson(tree, 'package.json', packageJson);
    writeJson(tree, '.eslintrc.json', eslintConfig);

    await newGenerator(tree, {
      ...defaultOptions,
      name: 'my-workspace',
      directory: 'my-workspace',
      appName: 'app',
    });

    expect(readJson(tree, 'package.json')).toEqual(packageJson);
    expect(readJson(tree, '.eslintrc.json')).toEqual(eslintConfig);
  });

  it('should throw an error when the directory is not empty', async () => {
    tree.write('my-workspace/file.txt', '');

    await expect(
      newGenerator(tree, {
        ...defaultOptions,
        name: 'my-workspace',
        directory: 'my-workspace',
        appName: 'app',
      })
    ).rejects.toThrow('is not an empty directory.');
  });

  it('should not throw for a non-empty directory when skipEmptyDirCheck is set', async () => {
    tree.write('my-workspace/README.md', '# repo');

    await expect(
      newGenerator(tree, {
        ...defaultOptions,
        name: 'my-workspace',
        directory: 'my-workspace',
        appName: 'app',
        skipEmptyDirCheck: true,
      })
    ).resolves.toBeDefined();
  });
});

function readFile(tree: Tree, path: string): string {
  const content = tree.read(path, 'utf-8');
  if (content === null) {
    throw new Error(`${path} does not exist`);
  }
  return content;
}
