import {
  addProjectConfiguration,
  logger,
  readJson,
  type Tree,
  writeJson,
} from '@nx/devkit';
import { flushChanges, FsTree } from '@nx/devkit/internal';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { execSync } from 'child_process';
import { configurationGenerator } from '../../generators/configuration/configuration';
import { convertToVitestAddonGenerator } from '../../generators/convert-to-vitest-addon/convert-to-vitest-addon';
import { migrate11Generator } from '../../generators/migrate-11/migrate-11';
import migrateToStorybook11 from './migrate-to-storybook-11';

let tempFs: TempFs;
// Modules read `workspaceRoot` on import, before a test creates its workspace.
const workspace = vi.hoisted(() => ({ root: process.cwd() }));

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execSync: vi.fn(),
}));

vi.mock('@nx/devkit', async () => ({
  ...(await vi.importActual<any>('@nx/devkit')),
  detectPackageManager: vi.fn(() => 'npm'),
  get workspaceRoot() {
    return workspace.root;
  },
}));

const storybook10PackageJson = JSON.stringify({
  name: '@proj/source',
  devDependencies: {
    '@nx/storybook': '24.1.0',
    storybook: '^10.6.2',
  },
});

const storybook11PackageJson = JSON.stringify({
  name: '@proj/source',
  devDependencies: {
    '@nx/storybook': '24.1.0',
    storybook: '^11.0.2',
  },
});

const storybookMainFile = 'export default {};\n';

const viteMainFile = `const config = {
  stories: ['../src/**/*.stories.tsx'],
  addons: [],
  framework: { name: '@storybook/react-vite', options: {} },
};

export default config;
`;

const testRunnerPackageJson = JSON.stringify({
  name: '@proj/source',
  devDependencies: {
    '@nx/storybook': '24.1.0',
    '@storybook/test-runner': '^0.24.0',
    storybook: '^10.6.2',
    vitest: '^4.1.0',
  },
});

const projectEslintConfig = `import baseConfig from '../../eslint.config.mjs';

export default [...baseConfig];
`;

const projectEslintConfigWithStorybook = `import storybook from 'eslint-plugin-storybook';
import baseConfig from '../../eslint.config.mjs';

export default [...baseConfig, ...storybook.configs['flat/recommended']];
`;

// The main config Nx's configuration generator writes for a Vite project.
async function generateMainConfig(js: boolean): Promise<string> {
  const tree = createTreeWithEmptyWorkspace();
  writeJson(tree, 'package.json', JSON.parse(storybook10PackageJson));
  addProjectConfiguration(tree, 'app1', { root: 'apps/app1' });
  writeJson(tree, 'apps/app1/tsconfig.json', {});
  await configurationGenerator(tree, {
    project: 'app1',
    uiFramework: '@storybook/react-vite',
    interactionTests: false,
    js,
    tsConfiguration: !js,
    skipFormat: true,
  });
  return tree.read(`apps/app1/.storybook/main.${js ? 'js' : 'ts'}`, 'utf-8')!;
}

describe('migrate-to-storybook-11 migration', () => {
  let tree: Tree;

  // Stands in for `storybook upgrade`, which writes to disk.
  function mockStorybookUpgrade(files: Record<string, string> = {}) {
    vi.mocked(execSync).mockImplementationOnce(() => {
      tempFs.createFilesSync({
        'package.json': storybook11PackageJson,
        ...files,
      });
      return Buffer.from('');
    });
  }

  beforeEach(() => {
    tempFs = new TempFs('migrate-to-storybook-11');
    workspace.root = tempFs.tempDir;
    tree = new FsTree(tempFs.tempDir, false);
    vi.mocked(execSync).mockReset();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    tempFs.cleanup();
  });

  it('should run the Storybook 11 upgrade and remove only the preview URL options Nx or the Angular builders own', async () => {
    const previewUrl = 'http://localhost:4400/iframe.html';
    const inferredTarget = {
      options: { port: 4400, 'preview-url': previewUrl },
      configurations: { ci: { 'preview-url': previewUrl } },
    };
    const unchangedTargets = {
      'build-storybook': {
        command: 'storybook build',
        options: { 'preview-url': previewUrl },
      },
      'storybook-dev': {
        command: `storybook dev --preview-url ${previewUrl}`,
        options: { args: ['--preview-url', previewUrl] },
      },
      'storybook-parts': {
        executor: 'nx:run-commands',
        options: { command: ['storybook dev', `--preview-url=${previewUrl}`] },
      },
    };
    const app1PackageJson = JSON.stringify({
      name: 'app1',
      scripts: { storybook: `storybook dev --preview-url ${previewUrl}` },
    });
    tempFs.createFilesSync({
      'package.json': storybook10PackageJson,
      'nx.json': JSON.stringify({
        plugins: [
          {
            plugin: '@nx/storybook/plugin',
            options: { serveStorybookTargetName: 'sb' },
            exclude: ['apps/excluded/**/*'],
          },
        ],
        targetDefaults: {
          sb: [
            {
              filter: { plugin: '@nx/storybook/plugin' },
              options: { 'preview-url': previewUrl },
            },
          ],
          'build-storybook': [{ options: { 'preview-url': previewUrl } }],
          storybook: { options: { previewUrl } },
          '@storybook/angular:start-storybook': { options: { previewUrl } },
        },
      }),
      'apps/app1/project.json': JSON.stringify({
        name: 'app1',
        root: 'apps/app1',
        targets: { sb: inferredTarget, ...unchangedTargets },
      }),
      'apps/app1/package.json': app1PackageJson,
      'apps/app1/.storybook/main.ts': storybookMainFile,
      'apps/excluded/project.json': JSON.stringify({
        name: 'excluded',
        root: 'apps/excluded',
        targets: { sb: inferredTarget },
      }),
      'apps/excluded/.storybook/main.ts': storybookMainFile,
      'tools/gallery/package.json': JSON.stringify({
        name: '@proj/gallery',
        scripts: { storybook: `storybook dev --preview-url ${previewUrl}` },
      }),
      'tools/gallery/.storybook/main.ts': storybookMainFile,
      'apps/ng-app/project.json': JSON.stringify({
        name: 'ng-app',
        root: 'apps/ng-app',
        targets: {
          storybook: {
            executor: '@storybook/angular:start-storybook',
            options: { port: 4400, previewUrl },
          },
        },
      }),
    });
    mockStorybookUpgrade();

    const result = await migrateToStorybook11(tree);

    expect(execSync).toHaveBeenCalledWith(
      'npx storybook@11 upgrade --yes',
      expect.anything()
    );
    expect(result.nextSteps).toEqual([
      'Storybook 11 fails on the --preview-url flag and the "previewUrl" option, which Nx did not remove from the "app1:storybook-dev" target, the "app1:storybook-parts" target, the "storybook" script in apps/app1/package.json, the "storybook" script in tools/gallery/package.json, the "app1:build-storybook" target, the "excluded:sb" target, targetDefaults["build-storybook"] in nx.json, targetDefaults["storybook"] in nx.json. Remove them from the ones that run Storybook. Check CI configuration and scripts outside package.json too.',
    ]);
    expect(readJson(tree, 'apps/app1/project.json').targets).toEqual({
      sb: { options: { port: 4400 }, configurations: { ci: {} } },
      ...unchangedTargets,
    });
    expect(tree.read('apps/app1/package.json', 'utf-8')).toBe(app1PackageJson);
    expect(readJson(tree, 'apps/excluded/project.json').targets.sb).toEqual(
      inferredTarget
    );
    expect(
      readJson(tree, 'apps/ng-app/project.json').targets.storybook.options
    ).toEqual({ port: 4400 });
    expect(readJson(tree, 'nx.json').targetDefaults).toEqual({
      sb: [{ filter: { plugin: '@nx/storybook/plugin' }, options: {} }],
      'build-storybook': [{ options: { 'preview-url': previewUrl } }],
      storybook: { options: { previewUrl } },
      '@storybook/angular:start-storybook': { options: {} },
    });
  });

  it('should turn off storybook/no-uninstalled-addons where the upgrade added eslint-plugin-storybook', async () => {
    const existingStorybookConfig = `${projectEslintConfigWithStorybook}// configured before the upgrade
`;
    const configWithRule = `import storybook from 'eslint-plugin-storybook';

export default [
  ...storybook.configs['flat/recommended'],
  {
    files: ['**/.storybook/main.ts'],
    rules: { 'storybook/no-uninstalled-addons': 'error' },
  },
];
`;
    tempFs.createFilesSync({
      'package.json': storybook10PackageJson,
      'nx.json': '{}',
      'eslint.config.mjs': 'export default [];\n',
      'apps/eslint.config.mjs': 'export default [];\n',
      'apps/app1/project.json': JSON.stringify({ name: 'app1' }),
      'apps/app1/.storybook/main.ts': storybookMainFile,
      'apps/app1/eslint.config.mjs': projectEslintConfig,
      'apps/app2/project.json': JSON.stringify({ name: 'app2' }),
      'apps/app2/.storybook/main.ts': storybookMainFile,
      'apps/app2/eslint.config.mjs': existingStorybookConfig,
      'apps/app3/project.json': JSON.stringify({ name: 'app3' }),
      'apps/app3/.storybook/main.ts': storybookMainFile,
      'apps/app3/eslint.config.mjs': projectEslintConfig,
      'apps/app4/project.json': JSON.stringify({ name: 'app4' }),
      'apps/app4/.storybook/main.ts': storybookMainFile,
      'apps/app4/eslint.config.mjs': projectEslintConfig,
    });
    mockStorybookUpgrade({
      'apps/eslint.config.mjs': `import storybook from 'eslint-plugin-storybook';

export default [...storybook.configs['flat/recommended']];
`,
      'apps/app1/eslint.config.mjs': projectEslintConfigWithStorybook,
      'apps/app3/eslint.config.mjs': `import storybook from 'eslint-plugin-storybook';
import { defineConfig } from 'eslint/config';

export default defineConfig([...storybook.configs['flat/recommended']]);
`,
      'apps/app4/eslint.config.mjs': configWithRule,
    });

    const result = await migrateToStorybook11(tree);

    expect(tree.read('apps/app1/eslint.config.mjs', 'utf-8'))
      .toMatchInlineSnapshot(`
      "import storybook from 'eslint-plugin-storybook';
      import baseConfig from '../../eslint.config.mjs';

      export default [...baseConfig, ...storybook.configs['flat/recommended'], {
          files: [
              "**/.storybook/main.@(js|cjs|mjs|ts)"
          ],
          rules: {
              "storybook/no-uninstalled-addons": "off"
          }
      }];
      "
    `);
    // Storybook edits the first config above the project, which can sit
    // between the project and the workspace root.
    expect(tree.read('apps/eslint.config.mjs', 'utf-8')).toContain(
      '"storybook/no-uninstalled-addons": "off"'
    );
    expect(tree.read('apps/app2/eslint.config.mjs', 'utf-8')).toBe(
      existingStorybookConfig
    );
    expect(tree.read('apps/app4/eslint.config.mjs', 'utf-8')).toBe(
      configWithRule
    );
    expect(result.nextSteps).toEqual([
      expect.stringContaining(
        'Storybook added eslint-plugin-storybook to apps/app3/eslint.config.mjs.'
      ),
    ]);
    expect(result.agentContext).toEqual(result.nextSteps);
  });

  it.each([
    {
      file: '.eslintrc.json',
      configWithRule: JSON.stringify({
        extends: ['plugin:storybook/recommended'],
        rules: { 'storybook/no-uninstalled-addons': 'error' },
      }),
    },
    {
      file: 'eslint.config.mjs',
      configWithRule: `import storybook from 'eslint-plugin-storybook';

export default [
  ...storybook.configs['flat/recommended'],
  { rules: { 'storybook/no-uninstalled-addons': 'error' } },
];
`,
    },
  ])(
    'should keep a storybook/no-uninstalled-addons setting outside an override in $file',
    async ({ file, configWithRule }) => {
      const emptyConfig =
        file === '.eslintrc.json' ? '{}' : 'export default [];\n';
      tempFs.createFilesSync({
        'package.json': storybook10PackageJson,
        'nx.json': '{}',
        [file]: emptyConfig,
        'apps/app1/project.json': JSON.stringify({ name: 'app1' }),
        'apps/app1/.storybook/main.ts': storybookMainFile,
        [`apps/app1/${file}`]: emptyConfig,
      });
      mockStorybookUpgrade({ [`apps/app1/${file}`]: configWithRule });

      const result = await migrateToStorybook11(tree);

      expect(tree.read(`apps/app1/${file}`, 'utf-8')).toBe(configWithRule);
      expect(result.nextSteps).toBeUndefined();
    }
  );

  function createTestRunnerWorkspace(files: Record<string, string> = {}) {
    tempFs.createFilesSync({
      'package.json': testRunnerPackageJson,
      'nx.json': '{}',
      'apps/app1/project.json': JSON.stringify({
        name: 'app1',
        targets: {
          'test-storybook': {
            executor: 'nx:run-commands',
            options: {
              command:
                'test-storybook -c apps/app1/.storybook --url=http://localhost:4400',
            },
          },
          'test-storybook-ci': { command: 'CI=true test-storybook' },
        },
      }),
      'apps/app1/package.json': JSON.stringify({
        name: 'app1',
        devDependencies: { '@storybook/test-runner': '^0.24.0' },
      }),
      'apps/app1/.storybook/main.ts': viteMainFile,
      ...files,
    });
  }

  it('should replace the test runner with the Vitest addon, then upgrade', async () => {
    createTestRunnerWorkspace();
    vi.mocked(execSync)
      .mockImplementationOnce(() => Buffer.from(''))
      .mockImplementationOnce(() => {
        const packageJson = readJson(tree, 'package.json');
        packageJson.devDependencies.storybook = '^11.0.2';
        tempFs.writeFile('package.json', JSON.stringify(packageJson));
        return Buffer.from('');
      });

    const result = await migrateToStorybook11(tree);

    expect(vi.mocked(execSync).mock.calls.map(([command]) => command)).toEqual([
      'npm install',
      'npx storybook@11 upgrade --yes',
    ]);
    // Read through the migration's tree, which Nx flushes after the migration.
    const { devDependencies } = readJson(tree, 'package.json');
    expect(devDependencies.storybook).toBe('^11.0.2');
    expect(devDependencies['@storybook/test-runner']).toBeUndefined();
    expect(devDependencies['@storybook/addon-vitest']).toBe('^10.6.2');
    expect(readJson(tree, 'apps/app1/package.json').devDependencies).toEqual(
      {}
    );
    expect(tree.read('apps/app1/.storybook/main.ts', 'utf-8')).toContain(
      "addons: ['@storybook/addon-vitest']"
    );
    expect(
      readJson(tree, 'apps/app1/project.json').targets['test-storybook']
    ).toEqual({
      command:
        'vitest run --config vitest.storybook.config.mts --passWithNoTests',
      options: { cwd: 'apps/app1' },
    });
    expect(result.nextSteps).toEqual([
      'These still mention "test-storybook": the "app1:test-storybook-ci" target. The test runner is removed, so the ones that run it fail until you update them, for example to run the project\'s "test-storybook" target. Check CI configuration and scripts outside package.json too.',
      'Run "npx playwright install chromium" to download the browser the Storybook interaction tests run in.',
    ]);
  });

  it("should name the scripts that still run the test runner in the manifests it was removed from that getProjects doesn't list", async () => {
    createTestRunnerWorkspace({
      'nx.json': JSON.stringify({ plugins: ['@nx/storybook/plugin'] }),
      'apps/package.json': JSON.stringify({
        scripts: { 'check-apps': 'test-storybook' },
        devDependencies: { '@storybook/test-runner': '^0.24.0' },
      }),
      'tools/gallery/package.json': JSON.stringify({
        name: '@proj/gallery',
        scripts: { 'check-gallery': 'test-storybook' },
        devDependencies: { '@storybook/test-runner': '^0.24.0' },
      }),
      'tools/gallery/.storybook/main.ts': viteMainFile,
    });
    vi.mocked(execSync)
      .mockImplementationOnce(() => Buffer.from(''))
      .mockImplementationOnce(() => {
        const packageJson = readJson(tree, 'package.json');
        packageJson.devDependencies.storybook = '^11.0.2';
        tempFs.writeFile('package.json', JSON.stringify(packageJson));
        return Buffer.from('');
      });

    const result = await migrateToStorybook11(tree);

    expect(readJson(tree, 'apps/package.json').devDependencies).toEqual({});
    expect(
      readJson(tree, 'tools/gallery/package.json').devDependencies
    ).toEqual({});
    expect(result.nextSteps?.[0]).toContain(
      'the "check-apps" script in apps/package.json'
    );
    expect(result.nextSteps?.[0]).toContain(
      'the "check-gallery" script in tools/gallery/package.json'
    );
  });

  it.each([
    {
      scenario: 'a Storybook project cannot use the Vitest addon',
      setUp: () =>
        createTestRunnerWorkspace({
          'apps/app2/project.json': JSON.stringify({ name: 'app2' }),
          'apps/app2/.storybook/main.ts': viteMainFile.replace(
            '@storybook/react-vite',
            '@storybook/react-webpack5'
          ),
        }),
      reason:
        '- app2: @storybook/addon-vitest needs a Vite-based framework, and the project uses "@storybook/react-webpack5".',
    },
    {
      // Nx core skips a package.json outside the package manager workspaces,
      // and the Storybook plugin infers the project from its config.
      scenario:
        'a project only the Storybook plugin infers cannot use the Vitest addon',
      setUp: () =>
        createTestRunnerWorkspace({
          'nx.json': JSON.stringify({ plugins: ['@nx/storybook/plugin'] }),
          'tools/ui/package.json': JSON.stringify({ name: '@proj/ui' }),
          'tools/ui/.storybook/main.ts': viteMainFile.replace(
            '@storybook/react-vite',
            '@storybook/react-webpack5'
          ),
        }),
      reason:
        '- @proj/ui: @storybook/addon-vitest needs a Vite-based framework, and the project uses "@storybook/react-webpack5".',
    },
    {
      scenario: "a project's Storybook config is in .nxignore",
      setUp: () =>
        createTestRunnerWorkspace({
          '.nxignore': 'apps/app2/.storybook/main.ts\n',
          'apps/app2/project.json': JSON.stringify({ name: 'app2' }),
          'apps/app2/.storybook/main.ts': viteMainFile.replace(
            '@storybook/react-vite',
            '@storybook/react-webpack5'
          ),
        }),
      reason:
        '- app2: @storybook/addon-vitest needs a Vite-based framework, and the project uses "@storybook/react-webpack5".',
    },
    {
      scenario: 'another object refers to a config variable',
      setUp: () =>
        createTestRunnerWorkspace({
          'apps/app2/project.json': JSON.stringify({ name: 'app2' }),
          'apps/app2/.storybook/main.ts': viteMainFile.replace(
            'export default config;',
            'export const shared = { config };\nexport default config;'
          ),
        }),
      reason:
        '- app2: Nx can\'t tell whether "apps/app2/.storybook/main.ts" registers @storybook/addon-vitest.',
    },
    {
      scenario:
        "Storybook's upgrade would wrap the addon with a custom getAbsolutePath",
      setUp: () =>
        createTestRunnerWorkspace({
          'apps/app2/project.json': JSON.stringify({ name: 'app2' }),
          'apps/app2/.storybook/main.ts': `${viteMainFile}
function getAbsolutePath(value: string): any {
  return value;
}
`,
        }),
      reason:
        '- app2: Nx can\'t tell whether "apps/app2/.storybook/main.ts" registers @storybook/addon-vitest.',
    },
    {
      scenario: 'no project has a Storybook config',
      setUp: () =>
        tempFs.createFilesSync({
          'package.json': testRunnerPackageJson,
          'nx.json': '{}',
          'apps/app1/.storybook/main.ts': viteMainFile,
        }),
      reason:
        'No project has a Storybook config in its ".storybook" directory, so Nx can\'t convert its interaction tests to @storybook/addon-vitest. Remove @storybook/test-runner from package.json,',
    },
  ])(
    'should stay on Storybook 10 and change nothing when $scenario',
    async ({ setUp, reason }) => {
      setUp();

      const result = await migrateToStorybook11(tree);

      expect(execSync).not.toHaveBeenCalled();
      expect(result.nextSteps).toHaveLength(1);
      expect(result.nextSteps?.[0]).toContain(
        'Storybook 11 removed the test runner, so Storybook stays on version 10.'
      );
      expect(result.nextSteps?.[0]).toContain(reason);
      expect(tree.read('package.json', 'utf-8')).toBe(testRunnerPackageJson);
      expect(tree.exists('apps/app1/vitest.storybook.config.mts')).toBe(false);
    }
  );

  it('should leave unsupported packages for the Storybook upgrade to report', async () => {
    createTestRunnerWorkspace({
      'node_modules/react/package.json': JSON.stringify({ version: '17.0.2' }),
    });

    await migrateToStorybook11(tree);

    expect(vi.mocked(execSync).mock.calls.map(([command]) => command)).toEqual([
      'npm install',
      'npx storybook@11 upgrade --yes',
    ]);
  });

  it('should ignore a Storybook config in a directory no plugin makes a project of', async () => {
    createTestRunnerWorkspace({
      'tools/ui/package.json': JSON.stringify({ name: '@proj/ui' }),
      'tools/ui/.storybook/main.ts': viteMainFile.replace(
        '@storybook/react-vite',
        '@storybook/react-webpack5'
      ),
    });

    await migrateToStorybook11(tree);

    expect(vi.mocked(execSync).mock.calls.map(([command]) => command)).toEqual([
      'npm install',
      'npx storybook@11 upgrade --yes',
    ]);
  });

  it.each([{ js: false }, { js: true }])(
    'should treat a project the converter already converted as converted (js: $js)',
    async ({ js }) => {
      const mainConfigPath = `apps/app1/.storybook/main.${js ? 'js' : 'ts'}`;
      createTestRunnerWorkspace();
      tempFs.removeFileSync('apps/app1/.storybook/main.ts');
      tempFs.createFileSync(mainConfigPath, await generateMainConfig(js));
      const converterTree = new FsTree(tempFs.tempDir, false);
      await convertToVitestAddonGenerator(converterTree, { skipFormat: true });
      flushChanges(tempFs.tempDir, converterTree.listChanges());
      const convertedMainConfig = tree.read(mainConfigPath, 'utf-8');
      expect(convertedMainConfig).toContain(
        "addons: ['@storybook/addon-vitest']"
      );
      mockStorybookUpgrade();

      await migrateToStorybook11(tree);

      expect(
        vi.mocked(execSync).mock.calls.map(([command]) => command)
      ).toEqual(['npm install', 'npx storybook@11 upgrade --yes']);
      expect(tree.read(mainConfigPath, 'utf-8')).toBe(convertedMainConfig);
      expect(readJson(tree, 'apps/app1/package.json').devDependencies).toEqual(
        {}
      );
    }
  );

  it.each([
    {
      storybook: '^8.6.19',
      major: 8,
      generators:
        '"nx g @nx/storybook:migrate-9", then "nx g @nx/storybook:migrate-10"',
    },
    {
      storybook: '^9.1.21',
      major: 9,
      generators: '"nx g @nx/storybook:migrate-10"',
    },
  ])(
    'should change nothing and point at the earlier generators on Storybook $major',
    async ({ storybook, major, generators }) => {
      const packageJson = JSON.parse(testRunnerPackageJson);
      packageJson.devDependencies.storybook = storybook;
      createTestRunnerWorkspace({
        'package.json': JSON.stringify(packageJson),
      });
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

      await migrate11Generator(tree, { autoAcceptAllPrompts: true });

      expect(execSync).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(
        `Storybook 11's upgrade needs Storybook 10, and the workspace has Storybook ${major}. Run ${generators}, then run "nx g @nx/storybook:migrate-11" again.`
      );
      expect(readJson(tree, 'package.json')).toEqual(packageJson);
    }
  );

  it.each([
    {
      scenario: 'the install fails',
      install: () => {
        throw new Error('install failed');
      },
      nextStep:
        '"npm install" failed after Nx replaced @storybook/test-runner with @storybook/addon-vitest, so Storybook stays on version 10.',
    },
    {
      scenario: 'another package keeps the test runner installed',
      install: () => {
        tempFs.createFileSync(
          'node_modules/@storybook/test-runner/package.json',
          '{}'
        );
        return Buffer.from('');
      },
      nextStep:
        'Storybook stays on version 10, because @storybook/test-runner is still installed in "node_modules/@storybook/test-runner"',
    },
  ])(
    'should not upgrade when $scenario after the test runner is replaced',
    async ({ install, nextStep }) => {
      createTestRunnerWorkspace();
      vi.mocked(execSync).mockImplementationOnce(install);

      const result = await migrateToStorybook11(tree);

      expect(execSync).toHaveBeenCalledTimes(1);
      expect(result.nextSteps?.[0]).toContain(nextStep);
      expect(
        readJson(tree, 'package.json').devDependencies['@storybook/test-runner']
      ).toBeUndefined();
    }
  );

  it.each([
    {
      NX_DRY_RUN: 'true',
      packageJson: storybook10PackageJson,
      warning:
        'This is a dry run, so Nx did not run "npx storybook@11 upgrade" or the fixes that depend on its result.',
    },
    {
      NX_DRY_RUN: 'true',
      packageJson: testRunnerPackageJson,
      warning:
        'This is a dry run, so Nx did not replace @storybook/test-runner with @storybook/addon-vitest, run "npx storybook@11 upgrade" or the fixes that depend on its result.',
    },
    { NX_DRY_RUN: 'false', packageJson: storybook10PackageJson },
  ])(
    'should change files only outside a dry run (NX_DRY_RUN=$NX_DRY_RUN)',
    async ({ NX_DRY_RUN, packageJson, warning }) => {
      vi.stubEnv('NX_DRY_RUN', NX_DRY_RUN);
      tempFs.createFilesSync({
        'package.json': packageJson,
        'nx.json': '{}',
        'apps/app1/project.json': JSON.stringify({ name: 'app1' }),
        'apps/app1/.storybook/main.ts': viteMainFile,
      });
      mockStorybookUpgrade();
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});

      await migrate11Generator(tree, { autoAcceptAllPrompts: true });

      if (warning) {
        expect(execSync).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(warning);
        expect(tree.read('package.json', 'utf-8')).toBe(packageJson);
        expect(tree.read('apps/app1/.storybook/main.ts', 'utf-8')).toBe(
          viteMainFile
        );
      } else {
        expect(execSync).toHaveBeenCalled();
        expect(warn).not.toHaveBeenCalled();
      }
    }
  );

  it('should not upgrade while the test runner is installed but no longer declared', async () => {
    tempFs.createFilesSync({
      'package.json': storybook10PackageJson,
      'nx.json': '{}',
      'apps/app1/project.json': JSON.stringify({ name: 'app1' }),
      'apps/app1/.storybook/main.ts': viteMainFile,
      'node_modules/@storybook/test-runner/package.json': '{}',
    });

    const result = await migrateToStorybook11(tree);

    expect(execSync).not.toHaveBeenCalled();
    expect(result.nextSteps).toEqual([
      expect.stringContaining(
        'Storybook stays on version 10, because @storybook/test-runner is still installed in "node_modules/@storybook/test-runner"'
      ),
    ]);
  });

  it('should not run the upgrade when no project has a Storybook configuration', async () => {
    tempFs.createFilesSync({
      'package.json': storybook10PackageJson,
      'nx.json': '{}',
      'apps/app1/project.json': JSON.stringify({ name: 'app1' }),
    });

    const result = await migrateToStorybook11(tree);

    expect(execSync).not.toHaveBeenCalled();
    expect(result).toEqual({});
  });

  it.each([
    {
      scenario: 'blocks it',
      filesWritten: {} as Record<string, string>,
      storybookOptions: { 'preview-url': 'http://localhost:4400' },
      nextStep:
        'Storybook did not upgrade to version 11. Fix the problems it reported, then run "nx g @nx/storybook:migrate-11".',
    },
    {
      scenario: 'fails after updating the packages',
      filesWritten: { 'package.json': storybook11PackageJson },
      storybookOptions: {},
      nextStep:
        'The Storybook 11 upgrade finished with errors. Review its output and fix what it reports.',
    },
  ])(
    'should report the failure when Storybook $scenario',
    async ({ filesWritten, storybookOptions, nextStep }) => {
      tempFs.createFilesSync({
        'package.json': storybook10PackageJson,
        'nx.json': JSON.stringify({ plugins: ['@nx/storybook/plugin'] }),
        'apps/app1/project.json': JSON.stringify({
          name: 'app1',
          targets: {
            storybook: { options: { 'preview-url': 'http://localhost:4400' } },
          },
        }),
        'apps/app1/.storybook/main.ts': storybookMainFile,
      });
      vi.mocked(execSync).mockImplementationOnce(() => {
        tempFs.createFilesSync(filesWritten);
        throw new Error('Storybook upgrade failed');
      });

      const result = await migrateToStorybook11(tree);

      expect(
        readJson(tree, 'apps/app1/project.json').targets.storybook.options
      ).toEqual(storybookOptions);
      expect(result.nextSteps).toEqual([nextStep]);
    }
  );
});
