import * as devkit from '@nx/devkit';
import {
  formatFiles,
  readJson,
  readJsonFile,
  type NxJsonConfiguration,
  type Tree,
} from '@nx/devkit';
import { createTree } from '@nx/devkit/testing';
import Ajv from 'ajv';
import { Preset } from '../utils/presets';
import { generateWorkspaceFiles } from './generate-workspace-files';

const nxSchema = readJsonFile(require.resolve('nx/schemas/nx-schema.json'));

const { connectToNxCloud } = vi.hoisted(() => ({
  connectToNxCloud: vi.fn(async () => 'TEST_NX_CLOUD_TOKEN'),
}));

vi.mock(
  'nx/src/nx-cloud/generators/connect-to-nx-cloud/connect-to-nx-cloud',
  async () => ({
    ...(await vi.importActual<any>(
      'nx/src/nx-cloud/generators/connect-to-nx-cloud/connect-to-nx-cloud'
    )),
    connectToNxCloud,
  })
);
vi.mock('nx/src/nx-cloud/utilities/url-shorten', async () => ({
  ...(await vi.importActual<any>('nx/src/nx-cloud/utilities/url-shorten')),
  createNxCloudOnboardingURL: async (source, token, meta, forceManual) => {
    return `https://test.nx.app/connect?source=${source}&token=${token}`;
  },
}));

describe('@nx/workspace:generateWorkspaceFiles', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTree();
    vi.clearAllMocks();
    // Mock getPackageManagerVersion to avoid needing tree.root = process.cwd()
    // which would cause prettier to load plugins from the real .prettierrc
    vi.spyOn(devkit, 'getPackageManagerVersion').mockReturnValue('10.0.0');
  });

  it('should create files', async () => {
    await generateWorkspaceFiles(tree, {
      name: 'proj',
      directory: 'proj',
      preset: Preset.Apps,
      defaultBase: 'main',
      isCustomPreset: false,
    });
    expect(tree.exists('/proj/README.md')).toBe(true);
    expect(tree.exists('/proj/nx.json')).toBe(true);
  });

  describe('README.md', () => {
    describe.each(['github', 'yes', 'skip'] as const)(
      'Nx Cloud (%s)',
      (nxCloud) => {
        it.each(Object.keys(Preset))(
          'should be created for %s preset',
          async (preset) => {
            let appName;
            if (
              [
                Preset.ReactMonorepo,
                Preset.ReactStandalone,
                Preset.VueMonorepo,
                Preset.VueStandalone,
                Preset.Nuxt,
                Preset.NuxtStandalone,
                Preset.AngularMonorepo,
                Preset.AngularStandalone,
                Preset.Nest,
                Preset.NextJs,
                Preset.WebComponents,
                Preset.Express,
                Preset.NodeStandalone,
                Preset.NextJsStandalone,
                Preset.TsStandalone,
              ].includes(Preset[preset])
            ) {
              appName = 'app1';
            }

            await generateWorkspaceFiles(tree, {
              name: 'proj',
              directory: 'proj',
              preset: Preset[preset],
              defaultBase: 'main',
              appName,
              isCustomPreset: false,
              nxCloud: nxCloud,
              workspaces: true,
            });
            await formatFiles(tree);
            expect(tree.read('proj/README.md', 'utf-8')).toMatchSnapshot();
          }
        );
      }
    );
    it('should be created for custom plugins', async () => {
      await generateWorkspaceFiles(tree, {
        name: 'proj',
        directory: 'proj',
        preset: 'custom-nx-preset',
        defaultBase: 'main',
        isCustomPreset: true,
      });
      expect(tree.read('proj/README.md', 'utf-8')).toMatchSnapshot();
      expect(tree.exists('proj/apps/.gitkeep')).toBeFalsy();
    });
  });

  describe('when Nx Cloud requires a login', () => {
    it('should warn and create the README without an onboarding link', async () => {
      const message = 'Log in to Nx Cloud to create a workspace';
      connectToNxCloud.mockRejectedValueOnce(
        Object.assign(new Error(message), { code: 'NX_CLOUD_LOGIN_REQUIRED' })
      );
      const warn = vi.spyOn(devkit.logger, 'warn').mockImplementation(() => {});

      await generateWorkspaceFiles(tree, {
        name: 'proj',
        directory: 'proj',
        preset: Preset.Apps,
        defaultBase: 'main',
        isCustomPreset: false,
        nxCloud: 'yes',
      });

      expect(warn).toHaveBeenCalledWith(message);
      const readme = tree.read('proj/README.md', 'utf-8');
      expect(readme).toContain('is ready');
      expect(readme).not.toContain('TEST_NX_CLOUD_TOKEN');
      expect(readme).not.toContain('Finish your');
      expect(tree.exists('proj/nx.json')).toBe(true);
    });

    it('should rethrow errors that are not login errors', async () => {
      connectToNxCloud.mockRejectedValueOnce(new Error('boom'));

      await expect(
        generateWorkspaceFiles(tree, {
          name: 'proj',
          directory: 'proj',
          preset: Preset.Apps,
          defaultBase: 'main',
          isCustomPreset: false,
          nxCloud: 'yes',
        })
      ).rejects.toThrow('boom');
    });
  });

  it('should create nx.json', async () => {
    const ajv = new Ajv();
    ajv.addKeyword('deprecationMessage');

    await generateWorkspaceFiles(tree, {
      name: 'proj',
      directory: 'proj',
      preset: Preset.Apps,
      defaultBase: 'main',
      isCustomPreset: false,
    });
    const nxJson = readJson<NxJsonConfiguration>(tree, '/proj/nx.json');
    expect(nxJson).toMatchInlineSnapshot(`
      {
        "$schema": "./node_modules/nx/schemas/nx-schema.json",
        "namedInputs": {
          "default": [
            "{projectRoot}/**/*",
            "sharedGlobals",
          ],
          "production": [
            "default",
          ],
          "sharedGlobals": [],
        },
      }
    `);
    const validateNxJson = ajv.compile(nxSchema);
    expect(validateNxJson(nxJson)).toEqual(true);
  });

  it('should setup named inputs for non-empty presets', async () => {
    await generateWorkspaceFiles(tree, {
      name: 'proj',
      directory: 'proj',
      preset: Preset.ReactMonorepo,
      defaultBase: 'main',
      isCustomPreset: false,
    });
    const nxJson = readJson<NxJsonConfiguration>(tree, '/proj/nx.json');
    expect(nxJson).toMatchInlineSnapshot(`
      {
        "$schema": "./node_modules/nx/schemas/nx-schema.json",
        "namedInputs": {
          "default": [
            "{projectRoot}/**/*",
            "sharedGlobals",
          ],
          "production": [
            "default",
          ],
          "sharedGlobals": [],
        },
      }
    `);
  });

  // Asserted rather than snapshotted: which extension is recommended now
  // depends on `--formatter`, and a snapshot would not say why it changed.
  it.each([
    ['prettier', true, false],
    ['oxfmt', false, true],
    ['none', false, false],
  ])(
    'should recommend the extension matching --formatter (%s)',
    async (formatter, expectPrettier, expectOxc) => {
      await generateWorkspaceFiles(tree, {
        name: 'proj',
        directory: 'proj',
        preset: Preset.Apps,
        defaultBase: 'main',
        isCustomPreset: false,
        formatter,
      } as any);
      const recommendations = readJson<{ recommendations: string[] }>(
        tree,
        'proj/.vscode/extensions.json'
      ).recommendations;

      expect(recommendations).toContain('nrwl.angular-console');
      expect(recommendations.includes('esbenp.prettier-vscode')).toBe(
        expectPrettier
      );
      // `oxc.oxc-vscode` is what runs oxfmt in the editor.
      expect(recommendations.includes('oxc.oxc-vscode')).toBe(expectOxc);
    }
  );

  it('should create a workspace using NPM preset (npm package manager)', async () => {
    tree.write('/proj/package.json', JSON.stringify({}));
    await generateWorkspaceFiles(tree, {
      name: 'proj',
      directory: 'proj',
      preset: Preset.NPM,
      defaultBase: 'main',
      packageManager: 'npm',
      isCustomPreset: false,
    });
    const nx = readJson(tree, '/proj/nx.json');
    expect(nx).toMatchInlineSnapshot(`
      {
        "$schema": "./node_modules/nx/schemas/nx-schema.json",
        "extends": "nx/presets/npm.json",
      }
    `);

    const packageJson = readJson(tree, '/proj/package.json');
    expect(packageJson).toMatchInlineSnapshot(`
      {
        "dependencies": {},
        "devDependencies": {
          "nx": "0.0.1",
        },
        "license": "MIT",
        "name": "@proj/source",
        "packageManager": "npm@10.0.0",
        "private": true,
        "scripts": {},
        "version": "0.0.0",
        "workspaces": [
          "packages/*",
        ],
      }
    `);
  });

  it('should create a workspace using NPM preset (pnpm package manager)', async () => {
    tree.write('/proj/package.json', JSON.stringify({}));
    await generateWorkspaceFiles(tree, {
      name: 'proj',
      directory: 'proj',
      preset: Preset.NPM,
      defaultBase: 'main',
      packageManager: 'pnpm',
      isCustomPreset: false,
    });
    const packageJson = readJson(tree, '/proj/package.json');
    expect(packageJson).toMatchInlineSnapshot(`
      {
        "dependencies": {},
        "devDependencies": {
          "nx": "0.0.1",
        },
        "license": "MIT",
        "name": "@proj/source",
        "packageManager": "pnpm@10.0.0",
        "private": true,
        "scripts": {},
        "version": "0.0.0",
      }
    `);
    const pnpm = tree.read('/proj/pnpm-workspace.yaml').toString();
    expect(pnpm).toContain('packages/*');
  });

  it.each([
    Preset.ReactStandalone,
    Preset.VueStandalone,
    Preset.NuxtStandalone,
    Preset.AngularStandalone,
    Preset.NodeStandalone,
    Preset.NextJsStandalone,
    Preset.TsStandalone,
  ])('should create package scripts for %s preset', async (preset) => {
    await generateWorkspaceFiles(tree, {
      name: 'proj',
      directory: 'proj',
      preset,
      defaultBase: 'main',
      appName: 'demo',
      isCustomPreset: false,
    });

    expect(readJson(tree, 'proj/package.json').scripts).toMatchSnapshot();
  });

  it('should create workspaces from workspaceGlobs (npm)', async () => {
    tree.write('/proj/package.json', JSON.stringify({}));
    await generateWorkspaceFiles(tree, {
      name: 'proj',
      directory: 'proj',
      preset: Preset.NPM,
      defaultBase: 'main',
      packageManager: 'npm',
      isCustomPreset: false,
      workspaceGlobs: ['apps/*', 'packages/*'],
    });

    const packageJson = readJson(tree, '/proj/package.json');
    expect(packageJson).toMatchInlineSnapshot(`
      {
        "dependencies": {},
        "devDependencies": {
          "nx": "0.0.1",
        },
        "license": "MIT",
        "name": "@proj/source",
        "packageManager": "npm@10.0.0",
        "private": true,
        "scripts": {},
        "version": "0.0.0",
        "workspaces": [
          "apps/*",
          "packages/*",
        ],
      }
    `);
  });

  it('should configure the pnpm settings in pnpm-workspace.yaml and not create an .npmrc file for pnpm <7', async () => {
    tree.write('proj/package.json', JSON.stringify({}));
    vi.spyOn(devkit, 'getPackageManagerVersion').mockReturnValue('6.1.0');

    await generateWorkspaceFiles(tree, {
      name: 'proj',
      directory: 'proj',
      preset: Preset.NPM,
      defaultBase: 'main',
      packageManager: 'pnpm',
      isCustomPreset: false,
      workspaceGlobs: ['apps/*', 'packages/*'],
    });

    const packageJson = tree.read('proj/pnpm-workspace.yaml', 'utf-8');
    expect(packageJson).toMatchInlineSnapshot(`
      "packages:
        - "apps/*"
        - "packages/*"
      "
    `);
    expect(tree.exists('proj/.npmrc')).toBeFalsy();
  });

  it('should configure the pnpm settings in pnpm-workspace.yaml and .npmrc for pnpm >7 <10.6.0', async () => {
    tree.write('proj/package.json', JSON.stringify({}));
    vi.spyOn(devkit, 'getPackageManagerVersion').mockReturnValue('9.1.0');

    await generateWorkspaceFiles(tree, {
      name: 'proj',
      directory: 'proj',
      preset: Preset.NPM,
      defaultBase: 'main',
      packageManager: 'pnpm',
      isCustomPreset: false,
      workspaceGlobs: ['apps/*', 'packages/*'],
    });

    const packageJson = tree.read('proj/pnpm-workspace.yaml', 'utf-8');
    expect(packageJson).toMatchInlineSnapshot(`
      "packages:
        - "apps/*"
        - "packages/*"
      "
    `);
    const npmrc = tree.read('proj/.npmrc', 'utf-8');
    expect(npmrc).toMatchInlineSnapshot(`
      "strict-peer-dependencies=false
      auto-install-peers=true
      "
    `);
  });

  it('should configure the pnpm settings in pnpm-workspace.yaml and not create an .npmrc file for pnpm 10.6.0+', async () => {
    tree.write('proj/package.json', JSON.stringify({}));
    vi.spyOn(devkit, 'getPackageManagerVersion').mockReturnValue('10.6.0');

    await generateWorkspaceFiles(tree, {
      name: 'proj',
      directory: 'proj',
      preset: Preset.NPM,
      defaultBase: 'main',
      packageManager: 'pnpm',
      isCustomPreset: false,
      workspaceGlobs: ['apps/*', 'packages/*'],
    });

    const pnpmWorkspace = tree.read('/proj/pnpm-workspace.yaml', 'utf-8');
    expect(pnpmWorkspace).toMatchInlineSnapshot(`
      "packages:
        - "apps/*"
        - "packages/*"

      autoInstallPeers: true
      onlyBuiltDependencies:
        - nx
      "
    `);
    expect(tree.exists('proj/.npmrc')).toBeFalsy();
  });

  it('should record the build scripts the preset dependencies pull in for pnpm 11+', async () => {
    tree.write('proj/package.json', JSON.stringify({}));
    vi.spyOn(devkit, 'getPackageManagerVersion').mockReturnValue('11.0.0');

    await generateWorkspaceFiles(tree, {
      name: 'proj',
      directory: 'proj',
      preset: Preset.AngularMonorepo,
      bundler: 'rspack',
      defaultBase: 'main',
      packageManager: 'pnpm',
      isCustomPreset: false,
    });

    const pnpmWorkspace = tree.read('/proj/pnpm-workspace.yaml', 'utf-8');
    expect(pnpmWorkspace).toMatchInlineSnapshot(`
      "autoInstallPeers: true
      allowBuilds:
        nx: true
        '@parcel/watcher': false
        core-js: false
        esbuild: false
        lmdb: false
        msgpackr-extract: false
      "
    `);
  });

  it('should not record the build scripts of preset dependencies that are not installed', async () => {
    tree.write('proj/package.json', JSON.stringify({}));
    vi.spyOn(devkit, 'getPackageManagerVersion').mockReturnValue('11.0.0');

    await generateWorkspaceFiles(tree, {
      name: 'proj',
      directory: 'proj',
      preset: Preset.AngularMonorepo,
      bundler: 'webpack',
      defaultBase: 'main',
      packageManager: 'pnpm',
      isCustomPreset: false,
    });

    const pnpmWorkspace = tree.read('/proj/pnpm-workspace.yaml', 'utf-8');
    expect(pnpmWorkspace).toMatchInlineSnapshot(`
      "autoInstallPeers: true
      allowBuilds:
        nx: true
      "
    `);
  });

  it('should only list the build scripts to run for pnpm 10.6.0+', async () => {
    tree.write('proj/package.json', JSON.stringify({}));
    vi.spyOn(devkit, 'getPackageManagerVersion').mockReturnValue('10.6.0');

    await generateWorkspaceFiles(tree, {
      name: 'proj',
      directory: 'proj',
      preset: Preset.AngularMonorepo,
      bundler: 'rspack',
      defaultBase: 'main',
      packageManager: 'pnpm',
      isCustomPreset: false,
    });

    const pnpmWorkspace = tree.read('/proj/pnpm-workspace.yaml', 'utf-8');
    expect(pnpmWorkspace).toMatchInlineSnapshot(`
      "autoInstallPeers: true
      onlyBuiltDependencies:
        - nx
      "
    `);
  });

  it('should record the build scripts of a preset that installs @nx/webpack and @nx/jest', async () => {
    tree.write('proj/package.json', JSON.stringify({}));
    vi.spyOn(devkit, 'getPackageManagerVersion').mockReturnValue('11.0.0');

    await generateWorkspaceFiles(tree, {
      name: 'proj',
      directory: 'proj',
      preset: Preset.ReactMonorepo,
      bundler: 'webpack',
      defaultBase: 'main',
      packageManager: 'pnpm',
      isCustomPreset: false,
      workspaces: false,
    });

    const pnpmWorkspace = tree.read('/proj/pnpm-workspace.yaml', 'utf-8');
    expect(pnpmWorkspace).toMatchInlineSnapshot(`
      "autoInstallPeers: true
      allowBuilds:
        nx: true
        '@parcel/watcher': false
        unrs-resolver: false
      "
    `);
  });

  it('should record the build scripts the react-native preset pulls in through @nx/detox', async () => {
    tree.write('proj/package.json', JSON.stringify({}));
    vi.spyOn(devkit, 'getPackageManagerVersion').mockReturnValue('11.0.0');

    await generateWorkspaceFiles(tree, {
      name: 'proj',
      directory: 'proj',
      preset: Preset.ReactNative,
      defaultBase: 'main',
      packageManager: 'pnpm',
      isCustomPreset: false,
      workspaces: false,
    });

    const pnpmWorkspace = tree.read('/proj/pnpm-workspace.yaml', 'utf-8');
    expect(pnpmWorkspace).toMatchInlineSnapshot(`
      "autoInstallPeers: true
      allowBuilds:
        nx: true
        '@parcel/watcher': false
        unrs-resolver: false
      "
    `);
  });

  it('should record the build scripts the expo preset pulls in through @nx/detox', async () => {
    tree.write('proj/package.json', JSON.stringify({}));
    vi.spyOn(devkit, 'getPackageManagerVersion').mockReturnValue('11.0.0');

    await generateWorkspaceFiles(tree, {
      name: 'proj',
      directory: 'proj',
      preset: Preset.Expo,
      defaultBase: 'main',
      packageManager: 'pnpm',
      isCustomPreset: false,
      workspaces: false,
    });

    const pnpmWorkspace = tree.read('/proj/pnpm-workspace.yaml', 'utf-8');
    expect(pnpmWorkspace).toMatchInlineSnapshot(`
      "autoInstallPeers: true
      allowBuilds:
        nx: true
        '@parcel/watcher': false
        unrs-resolver: false
      "
    `);
  });

  it('should configure the pnpm settings in pnpm-workspace.yaml with allowBuilds for pnpm 11+', async () => {
    tree.write('proj/package.json', JSON.stringify({}));
    vi.spyOn(devkit, 'getPackageManagerVersion').mockReturnValue('11.0.0');

    await generateWorkspaceFiles(tree, {
      name: 'proj',
      directory: 'proj',
      preset: Preset.NPM,
      defaultBase: 'main',
      packageManager: 'pnpm',
      isCustomPreset: false,
      workspaceGlobs: ['apps/*', 'packages/*'],
    });

    const pnpmWorkspace = tree.read('/proj/pnpm-workspace.yaml', 'utf-8');
    expect(pnpmWorkspace).toMatchInlineSnapshot(`
      "packages:
        - "apps/*"
        - "packages/*"

      autoInstallPeers: true
      allowBuilds:
        nx: true
      "
    `);
    expect(tree.exists('proj/.npmrc')).toBeFalsy();
  });
});
