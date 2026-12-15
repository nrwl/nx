import {
  type NxJsonConfiguration,
  PackageManager,
  readJson,
  readNxJson,
  Tree,
  updateJson,
  updateNxJson,
  writeJson,
} from '@nx/devkit';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { ciWorkflowGenerator } from './ci-workflow';
import { deduceDefaultBase } from '../../utilities/default-base';
import { vol } from 'memfs';

const { workspaceRoot: nxWorkspaceRoot } =
  await vi.importActual<typeof import('@nx/devkit')>('@nx/devkit');

vi.mock('child_process', async () => {
  const cp = await vi.importActual<any>('child_process');
  return {
    ...cp,
    execSync: (...args) => {
      if (args[0] === 'yarn --version') {
        return '1.22.10';
      } else {
        return cp.execSync(...args);
      }
    },
  };
});

vi.mock('@nx/devkit', async () => ({
  ...(await vi.importActual<any>('@nx/devkit')),
  workspaceRoot: '/root',
}));

vi.mock('fs', async () => {
  const memFs = (await vi.importActual<any>('memfs')).fs;
  const actualFs = await vi.importActual<any>('fs');
  return {
    ...actualFs,
    existsSync: (p) =>
      p.endsWith('yarn.lock') ||
      p.endsWith('pnpm-lock.yaml') ||
      p.endsWith('bun.lockb') ||
      p.endsWith('bun.lock')
        ? memFs.existsSync(p)
        : actualFs.existsSync(p),
  };
});

describe('CI Workflow generator', () => {
  let tree: Tree;

  beforeEach(() => {
    tree = createTreeWithEmptyWorkspace({ layout: 'apps-libs' });
  });

  afterEach(() => {
    vol.reset();
  });

  describe.each([
    ['connected to nxCloud', true],
    ['not connected to nxCloud', false],
  ] as const)(`%s`, (_, connectedToCloud) => {
    let nxCloudAccessToken: string;

    beforeEach(() => {
      if (connectedToCloud) {
        const nxJson = readNxJson(tree);
        nxJson.nxCloudAccessToken = 'test';
        updateNxJson(tree, nxJson);
      } else {
        nxCloudAccessToken = process.env.NX_CLOUD_ACCESS_TOKEN;
        delete process.env.NX_CLOUD_ACCESS_TOKEN;
      }
    });

    afterEach(() => {
      if (connectedToCloud) {
        const nxJson = readNxJson(tree);
        delete nxJson.nxCloudAccessToken;
        updateNxJson(tree, nxJson);
      } else if (nxCloudAccessToken) {
        process.env.NX_CLOUD_ACCESS_TOKEN = nxCloudAccessToken;
      } else {
        delete process.env.NX_CLOUD_ACCESS_TOKEN;
      }
    });

    ['npm', 'yarn', 'pnpm', 'bun'].forEach((packageManager: PackageManager) => {
      describe(`with ${packageManager}`, () => {
        beforeEach(() => {
          let fileSys;
          if (packageManager === 'bun') {
            fileSys = { 'bun.lock': '' };
          } else if (packageManager === 'yarn') {
            fileSys = { 'yarn.lock': '' };
          } else if (packageManager === 'pnpm') {
            fileSys = { 'pnpm-lock.yaml': '' };
          } else {
            fileSys = { 'package-lock.json': '' };
          }
          vol.fromJSON(fileSys, nxWorkspaceRoot);
        });

        it('should generate github CI config', async () => {
          await ciWorkflowGenerator(tree, { ci: 'github', name: 'CI' });

          expect(
            tree.read('.github/workflows/ci.yml', 'utf-8')
          ).toMatchSnapshot();
        });

        it('should generate github CI config when packageManager is defined in package.json', async () => {
          updateJson(tree, 'package.json', (json) => ({
            ...json,
            packageManager: `${packageManager}@latest`,
          }));

          await ciWorkflowGenerator(tree, { ci: 'github', name: 'CI' });

          expect(
            tree.read('.github/workflows/ci.yml', 'utf-8')
          ).toMatchSnapshot();
        });

        it('should generate circleci CI config', async () => {
          await ciWorkflowGenerator(tree, { ci: 'circleci', name: 'CI' });

          expect(tree.read('.circleci/config.yml', 'utf-8')).toMatchSnapshot();
        });

        it(`should generate circleci CI config when packageManager is set to ${packageManager} in package.json`, async () => {
          updateJson(tree, 'package.json', (json) => ({
            ...json,
            packageManager: `${packageManager}@latest`,
          }));

          await ciWorkflowGenerator(tree, { ci: 'circleci', name: 'CI' });

          expect(tree.read('.circleci/config.yml', 'utf-8')).toMatchSnapshot();
        });

        it('should generate azure CI config', async () => {
          await ciWorkflowGenerator(tree, { ci: 'azure', name: 'CI' });

          expect(tree.read('azure-pipelines.yml', 'utf-8')).toMatchSnapshot();
        });

        it('should generate azure CI config when packageManager is set to ${packageManager} in package.json', async () => {
          updateJson(tree, 'package.json', (json) => ({
            ...json,
            packageManager: `${packageManager}@latest`,
          }));

          await ciWorkflowGenerator(tree, { ci: 'azure', name: 'CI' });

          expect(tree.read('azure-pipelines.yml', 'utf-8')).toMatchSnapshot();
        });

        it('should generate github CI config with custom name', async () => {
          await ciWorkflowGenerator(tree, {
            ci: 'github',
            name: 'My custom-workflow',
          });

          expect(
            tree.read('.github/workflows/my-custom-workflow.yml', 'utf-8')
          ).toMatchSnapshot();
        });

        it('should generate bitbucket pipelines config', async () => {
          await ciWorkflowGenerator(tree, {
            ci: 'bitbucket-pipelines',
            name: 'CI',
          });

          expect(
            tree.read('bitbucket-pipelines.yml', 'utf-8')
          ).toMatchSnapshot();
        });

        it('should generate bitbucket pipelines config when packageManager is set to ${packageManager} in package.json', async () => {
          updateJson(tree, 'package.json', (json) => ({
            ...json,
            packageManager: `${packageManager}@latest`,
          }));

          await ciWorkflowGenerator(tree, {
            ci: 'bitbucket-pipelines',
            name: 'CI',
          });

          expect(
            tree.read('bitbucket-pipelines.yml', 'utf-8')
          ).toMatchSnapshot();
        });

        it('should prefix nx.json affected defaultBase with origin/ if ci is bitbucket-pipelines', async () => {
          const nxJson = readJson(tree, 'nx.json');
          nxJson.affected.defaultBase = 'my-branch';
          writeJson(tree, 'nx.json', nxJson);

          await ciWorkflowGenerator(tree, {
            ci: 'bitbucket-pipelines',
            name: 'CI',
          });

          expect(readJson(tree, 'nx.json').affected.defaultBase).toEqual(
            'origin/my-branch'
          );
        });

        it('should prefix nx.json base with origin/ if ci is bitbucket-pipelines', async () => {
          const nxJson = readNxJson(tree);
          nxJson.defaultBase = 'my-branch';
          writeJson(tree, 'nx.json', nxJson);

          await ciWorkflowGenerator(tree, {
            ci: 'bitbucket-pipelines',
            name: 'CI',
          });

          expect(readNxJson(tree).defaultBase).toEqual('origin/my-branch');
        });

        it('should add an origin/ defaultBase when the affected block sets no defaultBase', async () => {
          const nxJson = readNxJson(tree);
          delete nxJson.defaultBase;
          nxJson.affected = { legacy: true };
          writeJson(tree, 'nx.json', nxJson);

          await ciWorkflowGenerator(tree, {
            ci: 'bitbucket-pipelines',
            name: 'CI',
          });

          expect(readNxJson(tree).defaultBase).toEqual(
            `origin/${deduceDefaultBase()}`
          );
          expect(readNxJson(tree).affected).toEqual({ legacy: true });
        });

        it('should generate gitlab config', async () => {
          await ciWorkflowGenerator(tree, { ci: 'gitlab', name: 'CI' });

          expect(tree.read('.gitlab-ci.yml', 'utf-8')).toMatchSnapshot();
        });
      });
    });

    describe('optional e2e', () => {
      beforeEach(() => {
        updateJson(tree, 'package.json', (json) => {
          json.devDependencies = {
            ...json.devDependencies,
            '@nx/cypress': 'latest',
          };
          return json;
        });
      });

      it('should add e2e to github CI config', async () => {
        await ciWorkflowGenerator(tree, { ci: 'github', name: 'CI' });

        expect(
          tree.read('.github/workflows/ci.yml', 'utf-8')
        ).toMatchSnapshot();
      });

      it('should add e2e to circleci CI config', async () => {
        await ciWorkflowGenerator(tree, { ci: 'circleci', name: 'CI' });

        expect(tree.read('.circleci/config.yml', 'utf-8')).toMatchSnapshot();
      });

      it('should add e2e to azure CI config', async () => {
        await ciWorkflowGenerator(tree, { ci: 'azure', name: 'CI' });

        expect(tree.read('azure-pipelines.yml', 'utf-8')).toMatchSnapshot();
      });

      it('should add e2e to github CI config with custom name', async () => {
        await ciWorkflowGenerator(tree, {
          ci: 'github',
          name: 'My custom-workflow',
        });

        expect(
          tree.read('.github/workflows/my-custom-workflow.yml', 'utf-8')
        ).toMatchSnapshot();
      });

      it('should add e2e to bitbucket pipelines config', async () => {
        await ciWorkflowGenerator(tree, {
          ci: 'bitbucket-pipelines',
          name: 'CI',
        });

        expect(tree.read('bitbucket-pipelines.yml', 'utf-8')).toMatchSnapshot();
      });
    });
  });

  describe('playwright install step', () => {
    const installStep = 'playwright install --with-deps';

    function setUpPlaywright(
      plugins: NxJsonConfiguration['plugins'],
      installedVersion: string | null = '1.60.0'
    ) {
      updateJson(tree, 'package.json', (json) => {
        json.devDependencies = {
          ...json.devDependencies,
          '@nx/playwright': 'latest',
          '@playwright/test': '^1.37.0',
        };
        return json;
      });
      updateNxJson(tree, { ...readNxJson(tree), plugins });
      if (installedVersion) {
        writeJson(tree, 'node_modules/@playwright/test/package.json', {
          version: installedVersion,
        });
      }
    }

    it.each([
      ['azure', 'azure-pipelines.yml'],
      ['bitbucket-pipelines', 'bitbucket-pipelines.yml'],
      ['circleci', '.circleci/config.yml'],
      ['github', '.github/workflows/ci.yml'],
      ['gitlab', '.gitlab-ci.yml'],
    ] as const)(
      'should be in the %s config only when the plugin does not infer the install',
      async (ci, file) => {
        setUpPlaywright([]);
        await ciWorkflowGenerator(tree, { ci, name: 'CI' });
        const withStep = tree.read(file, 'utf-8');

        setUpPlaywright(['@nx/playwright/plugin']);
        await ciWorkflowGenerator(tree, { ci, name: 'CI' });

        expect(tree.read(file, 'utf-8')).toEqual(
          withStep
            .split('\n')
            .filter((line) => !line.includes(installStep))
            .join('\n')
        );
        expect(withStep).toContain(installStep);
        expect(withStep.match(new RegExp(installStep, 'g'))).toHaveLength(
          ci === 'bitbucket-pipelines' ? 2 : 1
        );
      }
    );

    it.each<[string, NxJsonConfiguration['plugins'], (string | null)?]>([
      [
        'one registration turns the install off',
        [
          { plugin: '@nx/playwright/plugin', include: ['apps/a-e2e/**'] },
          {
            plugin: '@nx/playwright/plugin',
            exclude: ['apps/a-e2e/**'],
            options: { installBrowsers: false },
          },
        ],
      ],
      [
        'one registration skips the system packages',
        [
          { plugin: '@nx/playwright/plugin', include: ['apps/a-e2e/**'] },
          {
            plugin: '@nx/playwright/plugin',
            exclude: ['apps/a-e2e/**'],
            options: { installBrowsers: { withDeps: false } },
          },
        ],
      ],
      [
        'the plugin has no browsers to install',
        [
          {
            plugin: '@nx/playwright/plugin',
            options: { installBrowsers: { browsers: [] } },
          },
        ],
      ],
      [
        'the installed Playwright cannot tell which system packages are missing',
        ['@nx/playwright/plugin'],
        '1.59.1',
      ],
      [
        'the installed Playwright version is unknown',
        ['@nx/playwright/plugin'],
        null,
      ],
    ])('should stay when %s', async (_, plugins, installedVersion) => {
      setUpPlaywright(plugins, installedVersion);

      await ciWorkflowGenerator(tree, { ci: 'github', name: 'CI' });

      expect(tree.read('.github/workflows/ci.yml', 'utf-8')).toContain(
        installStep
      );
    });
  });

  describe('cypress install step', () => {
    const installStep = 'cypress install';

    function setUpCypress(plugins: NxJsonConfiguration['plugins']) {
      updateJson(tree, 'package.json', (json) => {
        json.devDependencies = {
          ...json.devDependencies,
          '@nx/cypress': 'latest',
        };
        return json;
      });
      updateNxJson(tree, { ...readNxJson(tree), plugins });
    }

    it.each([
      [
        'github',
        '.github/workflows/ci.yml',
        `      - run: npm ci\n        env:\n          CYPRESS_INSTALL_BINARY: '0'\n`,
      ],
      [
        'azure',
        'azure-pipelines.yml',
        `      - script: npm ci\n        env:\n          CYPRESS_INSTALL_BINARY: '0'\n`,
      ],
      [
        'circleci',
        '.circleci/config.yml',
        `      - run:\n          command: npm ci\n          environment:\n            CYPRESS_INSTALL_BINARY: '0'\n`,
      ],
      ['gitlab', '.gitlab-ci.yml', `    - CYPRESS_INSTALL_BINARY=0 npm ci\n`],
      [
        'bitbucket-pipelines',
        'bitbucket-pipelines.yml',
        `            - CYPRESS_INSTALL_BINARY=0 npm ci\n`,
      ],
    ] as const)(
      'should replace the %s cypress install step with the variable on the install step',
      async (ci, file, expected) => {
        setUpCypress([
          {
            plugin: '@nx/cypress/plugin',
            options: { installBinary: { targetName: 'x' } },
          },
        ]);

        await ciWorkflowGenerator(tree, { ci, name: 'CI' });

        const content = tree.read(file, 'utf-8');
        expect(content).not.toContain(installStep);
        expect(content).toContain(expected);
        expect(content.match(/CYPRESS_INSTALL_BINARY/g)).toHaveLength(
          ci === 'bitbucket-pipelines' ? 2 : 1
        );
      }
    );

    it('should keep the step when one registration turns the install off', async () => {
      setUpCypress([
        { plugin: '@nx/cypress/plugin', include: ['apps/a-e2e/**'] },
        {
          plugin: '@nx/cypress/plugin',
          exclude: ['apps/a-e2e/**'],
          options: { installBinary: false },
        },
      ]);

      await ciWorkflowGenerator(tree, { ci: 'github', name: 'CI' });

      const content = tree.read('.github/workflows/ci.yml', 'utf-8');
      expect(content).toContain(installStep);
      expect(content).not.toContain('CYPRESS_INSTALL_BINARY');
    });
  });

  it('should run the bitbucket pipelines branch step on the git default branch', async () => {
    const gitConfigEnv = {
      GIT_CONFIG_COUNT: '1',
      GIT_CONFIG_KEY_0: 'init.defaultBranch',
      GIT_CONFIG_VALUE_0: 'master',
    };
    Object.assign(process.env, gitConfigEnv);
    try {
      await ciWorkflowGenerator(tree, {
        ci: 'bitbucket-pipelines',
        name: 'CI',
      });
    } finally {
      for (const key of Object.keys(gitConfigEnv)) {
        delete process.env[key];
      }
    }

    const pipelines = tree.read('bitbucket-pipelines.yml', 'utf-8');
    expect(pipelines).toContain('  branches:\n    master:\n');
    expect(pipelines).not.toContain('    main:\n');
  });

  it('should add workflow files to namedInputs.sharedGlobals', async () => {
    await ciWorkflowGenerator(tree, { ci: 'azure', name: 'CI' });
    await ciWorkflowGenerator(tree, { ci: 'bitbucket-pipelines', name: 'CI' });
    await ciWorkflowGenerator(tree, { ci: 'circleci', name: 'CI' });
    await ciWorkflowGenerator(tree, { ci: 'github', name: 'CI' });
    await ciWorkflowGenerator(tree, { ci: 'gitlab', name: 'CI' });

    expect(readJson(tree, 'nx.json').namedInputs.sharedGlobals).toEqual([
      '{workspaceRoot}/azure-pipelines.yml',
      '{workspaceRoot}/bitbucket-pipelines.yml',
      '{workspaceRoot}/.circleci/config.yml',
      '{workspaceRoot}/.github/workflows/ci.yml',
      '{workspaceRoot}/.gitlab-ci.yml',
    ]);
  });

  it('should add workflow files to namedInputs.sharedGlobals and update default', async () => {
    await ciWorkflowGenerator(tree, { ci: 'github', name: 'CI' });

    const nxJson = readJson(tree, 'nx.json');
    expect(nxJson.namedInputs.sharedGlobals).toEqual([
      '{workspaceRoot}/.github/workflows/ci.yml',
    ]);
    expect(nxJson.namedInputs.default).toEqual(['sharedGlobals']);
  });

  it('should append sharedGlobals to existing default namedInput', async () => {
    // Set up initial nx.json with existing default namedInput
    const initialNxJson = readJson(tree, 'nx.json');
    initialNxJson.namedInputs = {
      default: ['existing'],
    };
    writeJson(tree, 'nx.json', initialNxJson);

    await ciWorkflowGenerator(tree, { ci: 'github', name: 'CI' });

    const updatedNxJson = readJson(tree, 'nx.json');
    expect(updatedNxJson.namedInputs.sharedGlobals).toEqual([
      '{workspaceRoot}/.github/workflows/ci.yml',
    ]);
    expect(updatedNxJson.namedInputs.default).toEqual([
      'existing',
      'sharedGlobals',
    ]);
  });

  describe('.nx/pipelines/ci.yaml', () => {
    it('should generate a ci.yaml with build as the default stop-after target', async () => {
      await ciWorkflowGenerator(tree, { ci: 'github', name: 'CI' });

      expect(tree.exists('.nx/ci-config.yaml')).toBe(false);

      expect(tree.read('.nx/pipelines/ci.yaml', 'utf-8'))
        .toMatchInlineSnapshot(`
        "# Nx Cloud reads this file to configure your CI pipeline.
        # Uncomment the "nx-cloud start-workers" line in your CI workflow to distribute tasks across workers.
        # Learn how to configure this file at https://nx.dev/docs/reference/nx-cloud/ci-config
        worker-templates:
          default:
            workers: 3 linux-medium-js
            stop-after:
              - build
        "
      `);
    });

    it('should use e2e-ci as the stop-after target when e2e is present', async () => {
      updateJson(tree, 'package.json', (json) => {
        json.devDependencies = {
          ...json.devDependencies,
          '@nx/cypress': 'latest',
        };
        return json;
      });

      await ciWorkflowGenerator(tree, { ci: 'github', name: 'CI' });

      expect(tree.read('.nx/pipelines/ci.yaml', 'utf-8'))
        .toMatchInlineSnapshot(`
        "# Nx Cloud reads this file to configure your CI pipeline.
        # Uncomment the "nx-cloud start-workers" line in your CI workflow to distribute tasks across workers.
        # Learn how to configure this file at https://nx.dev/docs/reference/nx-cloud/ci-config
        worker-templates:
          default:
            workers: 3 linux-medium-js
            stop-after:
              - e2e-ci
        "
      `);
    });

    it('should generate the same ci.yaml regardless of the CI provider', async () => {
      await ciWorkflowGenerator(tree, { ci: 'gitlab', name: 'CI' });

      expect(tree.read('.nx/pipelines/ci.yaml', 'utf-8'))
        .toMatchInlineSnapshot(`
        "# Nx Cloud reads this file to configure your CI pipeline.
        # Uncomment the "nx-cloud start-workers" line in your CI workflow to distribute tasks across workers.
        # Learn how to configure this file at https://nx.dev/docs/reference/nx-cloud/ci-config
        worker-templates:
          default:
            workers: 3 linux-medium-js
            stop-after:
              - build
        "
      `);
    });
  });

  describe('nx-cloud', () => {
    it('should generate a Nx Cloud CI pipeline without a provider workflow', async () => {
      await ciWorkflowGenerator(tree, { ci: 'nx-cloud', name: 'CI' });

      expect(tree.exists('.github/workflows/ci.yml')).toBe(false);
      expect(tree.read('.nx/pipelines/ci.yaml', 'utf-8'))
        .toMatchInlineSnapshot(`
          "# yaml-language-server: $schema=https://cloud.nx.app/nx-cloud/static/schemas/workflow.schema.json
          # Nx Cloud CI runs this pipeline. It is in private beta, see https://nx.dev/docs/features/ci-features#run-ci-on-nx-cloud
          # Learn how to configure this file at https://nx.dev/docs/reference/nx-cloud/ci-config
          name: CI

          on:
            pull-requests:
              event: PR
            main-pushes:
              event: PUSH
              branches: [main]

          worker-templates:
            default:
              workers: 3 linux-medium-js
              stop-after:
                - build

          jobs:
            main:
              runs-on: linux-medium-js
              workers: default
              steps:
                - run: npx nx affected -t lint test build
          "
        `);
      expect(readJson(tree, 'nx.json').namedInputs.sharedGlobals).toEqual([
        '{workspaceRoot}/.nx/pipelines/ci.yaml',
      ]);
    });

    it('should run e2e-ci when e2e is present', async () => {
      updateJson(tree, 'package.json', (json) => {
        json.devDependencies = {
          ...json.devDependencies,
          '@nx/playwright': 'latest',
        };
        return json;
      });

      await ciWorkflowGenerator(tree, { ci: 'nx-cloud', name: 'CI' });

      expect(tree.read('.nx/pipelines/ci.yaml', 'utf-8'))
        .toMatchInlineSnapshot(`
          "# yaml-language-server: $schema=https://cloud.nx.app/nx-cloud/static/schemas/workflow.schema.json
          # Nx Cloud CI runs this pipeline. It is in private beta, see https://nx.dev/docs/features/ci-features#run-ci-on-nx-cloud
          # Learn how to configure this file at https://nx.dev/docs/reference/nx-cloud/ci-config
          name: CI

          on:
            pull-requests:
              event: PR
            main-pushes:
              event: PUSH
              branches: [main]

          worker-templates:
            default:
              workers: 3 linux-medium-js
              stop-after:
                - e2e-ci

          jobs:
            main:
              runs-on: linux-medium-js
              workers: default
              steps:
                - run: npx nx affected -t lint test build e2e-ci
          "
        `);
    });

    it('should use nx run-many when useRunMany is true', async () => {
      await ciWorkflowGenerator(tree, {
        ci: 'nx-cloud',
        name: 'CI',
        useRunMany: true,
      });

      const content = tree.read('.nx/pipelines/ci.yaml', 'utf-8');
      expect(content).toContain('- run: npx nx run-many -t lint test build');
      expect(content).not.toContain('nx affected');
    });
  });

  describe('TS solution setup', () => {
    let nxCloudAccessToken: string;

    beforeEach(() => {
      tree = createTreeWithEmptyWorkspace();
      updateJson(tree, 'package.json', (json) => {
        json.workspaces = ['packages/*'];
        return json;
      });
      writeJson(tree, 'tsconfig.base.json', {
        compilerOptions: {
          composite: true,
          declaration: true,
        },
      });
      writeJson(tree, 'tsconfig.json', {
        extends: './tsconfig.base.json',
        files: [],
        references: [],
      });

      nxCloudAccessToken = process.env.NX_CLOUD_ACCESS_TOKEN;
      delete process.env.NX_CLOUD_ACCESS_TOKEN;
    });

    afterEach(() => {
      if (nxCloudAccessToken) {
        process.env.NX_CLOUD_ACCESS_TOKEN = nxCloudAccessToken;
      } else {
        delete process.env.NX_CLOUD_ACCESS_TOKEN;
      }
    });

    it('should generate github config with typecheck task', async () => {
      await ciWorkflowGenerator(tree, { ci: 'github', name: 'CI' });

      const workflow = tree.read('.github/workflows/ci.yml', 'utf-8');
      expect(workflow).toContain(
        '# Configure workers and task distribution in .nx/pipelines/ci.yaml'
      );
      expect(workflow).toMatchInlineSnapshot(`
        "name: CI

        on:
          push:
            branches:
              - main
          pull_request:

        permissions:
          actions: read
          contents: read

        jobs:
          main:
            runs-on: ubuntu-latest
            steps:
              - uses: actions/checkout@v7
                with:
                  filter: tree:0
                  fetch-depth: 0

              # This enables task distribution via Nx Cloud
              # Run this command as early as possible, before dependencies are installed
              # Configure workers and task distribution in .nx/pipelines/ci.yaml
              # Learn more at https://nx.dev/docs/reference/nx-cloud/ci-commands#nx-cloud-start-workers
              # Connect your workspace by running "nx connect" and uncomment this line to enable task distribution
              # - run: npx nx-cloud start-workers

              # Cache node_modules
              - uses: actions/setup-node@v6
                with:
                  node-version: 24
                  cache: 'npm'

              - run: npm ci
              - uses: nrwl/nx-set-shas@v5

              # Prepend any command with "nx record --" to record its logs to Nx Cloud
              # - run: npx nx record -- echo Hello World
              - run: npx nx affected -t lint test build typecheck
        "
      `);
    });

    it('should generate nx-cloud config with typecheck task', async () => {
      await ciWorkflowGenerator(tree, { ci: 'nx-cloud', name: 'CI' });

      expect(tree.read('.nx/pipelines/ci.yaml', 'utf-8')).toContain(
        '- run: npx nx affected -t lint test build typecheck'
      );
    });

    it('should generate circleci config with typecheck task', async () => {
      await ciWorkflowGenerator(tree, { ci: 'circleci', name: 'CI' });

      expect(tree.read('.circleci/config.yml', 'utf-8')).toMatchInlineSnapshot(`
        "version: 2.1

        orbs:
          nx: nrwl/nx@1.7.0

        jobs:
          main:
            docker:
              - image: cimg/node:lts-browsers
            steps:
              - checkout

              # This enables task distribution via Nx Cloud
              # Run this command as early as possible, before dependencies are installed
              # Configure workers and task distribution in .nx/pipelines/ci.yaml
              # Learn more at https://nx.dev/docs/reference/nx-cloud/ci-commands#nx-cloud-start-workers
              # Connect your workspace by running "nx connect" and uncomment this line to enable task distribution
              # - run: npx nx-cloud start-workers

              - run: npm ci
              - nx/set-shas:
                  main-branch-name: 'main'

              # Prepend any command with "nx record --" to record its logs to Nx Cloud
              # - run: npx nx record -- echo Hello World
              - run:
                  command: npx nx affected -t lint test build typecheck

        workflows:
          version: 2

          ci:
            jobs:
              - main
        "
      `);
    });

    it('should generate azure config with typecheck task', async () => {
      await ciWorkflowGenerator(tree, { ci: 'azure', name: 'CI' });

      expect(tree.read('azure-pipelines.yml', 'utf-8')).toMatchInlineSnapshot(`
        "name: CI

        trigger:
          - main
        pr:
          - main

        variables:
          CI: 'true'
          \${{ if eq(variables['Build.Reason'], 'PullRequest') }}:
            NX_BRANCH: $(System.PullRequest.PullRequestNumber)
            TARGET_BRANCH: $[replace(variables['System.PullRequest.TargetBranch'],'refs/heads/','origin/')]
            BASE_SHA: $(git merge-base $(TARGET_BRANCH) HEAD)
          \${{ if ne(variables['Build.Reason'], 'PullRequest') }}:
            NX_BRANCH: $(Build.SourceBranchName)
            BASE_SHA: $(git rev-parse HEAD~1)
          HEAD_SHA: $(git rev-parse HEAD)

        jobs:
          - job: main
            pool:
              vmImage: 'ubuntu-latest'
            steps:
              - checkout: self
                fetchDepth: '0'
                fetchFilter: tree:0
              # Set Azure Devops CLI default settings
              - bash: az devops configure --defaults organization=$(System.TeamFoundationCollectionUri) project=$(System.TeamProject)
                displayName: 'Set default Azure DevOps organization and project'
              # Get last successfull commit from Azure Devops CLI
              - bash: |
                  LAST_SHA=$(az pipelines build list --branch $(Build.SourceBranchName) --definition-ids $(System.DefinitionId) --result succeeded --top 1 --query "[0].triggerInfo.\\"ci.sourceSha\\"")
                  if [ -z "$LAST_SHA" ]
                  then
                    echo "Last successful commit not found. Using fallback 'HEAD~1': $BASE_SHA"
                  else
                    echo "Last successful commit SHA: $LAST_SHA"
                    echo "##vso[task.setvariable variable=BASE_SHA]$LAST_SHA"
                  fi
                displayName: 'Get last successful commit SHA'
                condition: ne(variables['Build.Reason'], 'PullRequest')
                env:
                  AZURE_DEVOPS_EXT_PAT: $(System.AccessToken)

              # This enables task distribution via Nx Cloud
              # Run this command as early as possible, before dependencies are installed
              # Configure workers and task distribution in .nx/pipelines/ci.yaml
              # Learn more at https://nx.dev/docs/reference/nx-cloud/ci-commands#nx-cloud-start-workers
              # Connect your workspace by running "nx connect" and uncomment this line to enable task distribution
              # - script: npx nx-cloud start-workers

              - script: npm ci
              - script: git branch --track main origin/main
                condition: eq(variables['Build.Reason'], 'PullRequest')

              # Prepend any command with "nx record --" to record its logs to Nx Cloud
              # - script: npx nx record -- echo Hello World
              - script: npx nx affected --base=$(BASE_SHA) --head=$(HEAD_SHA) -t lint test build typecheck
        "
      `);
    });

    it('should generate bitbucket config with typecheck task', async () => {
      await ciWorkflowGenerator(tree, {
        ci: 'bitbucket-pipelines',
        name: 'CI',
      });

      expect(tree.read('bitbucket-pipelines.yml', 'utf-8'))
        .toMatchInlineSnapshot(`
          "image: node:24

          clone:
            depth: full

          pipelines:
            pull-requests:
              '**':
                - step:
                    name: 'Build and test affected apps on Pull Requests'
                    script:
                      - export NX_BRANCH=$BITBUCKET_PR_ID

                      # This enables task distribution via Nx Cloud
                      # Run this command as early as possible, before dependencies are installed
                      # Configure workers and task distribution in .nx/pipelines/ci.yaml
                      # Learn more at https://nx.dev/docs/reference/nx-cloud/ci-commands#nx-cloud-start-workers
                      # Connect your workspace by running "nx connect" and uncomment this line to enable task distribution
                      # - npx nx-cloud start-workers

                      - npm ci

                      # Prepend any command with "nx record --" to record its logs to Nx Cloud
                      # npx nx record -- echo Hello World
                      - npx nx affected --base=origin/main -t lint test build typecheck

            branches:
              main:
                - step:
                    name: 'Build and test affected apps on "main" branch changes'
                    script:
                      - export NX_BRANCH=$BITBUCKET_BRANCH
                      # This enables task distribution via Nx Cloud
                      # Run this command as early as possible, before dependencies are installed
                      # Configure workers and task distribution in .nx/pipelines/ci.yaml
                      # Learn more at https://nx.dev/docs/reference/nx-cloud/ci-commands#nx-cloud-start-workers
                      # Connect your workspace by running "nx connect" and uncomment this
                      # - npx nx-cloud start-workers

                      - npm ci

                      # Prepend any command with "nx record --" to record its logs to Nx Cloud
                      # - npx nx record -- echo Hello World
                      - npx nx affected -t lint test build typecheck --base=HEAD~1
          "
        `);
    });

    it('should generate gitlab config with typecheck task', async () => {
      await ciWorkflowGenerator(tree, { ci: 'gitlab', name: 'CI' });

      expect(tree.read('.gitlab-ci.yml', 'utf-8')).toMatchInlineSnapshot(`
        "image: node:24
        variables:
          CI: 'true'
          GIT_DEPTH: 0

        # Main job
        CI:
          interruptible: true
          only:
            - main
            - merge_requests
          script:
            # This enables task distribution via Nx Cloud
            # Run this command as early as possible, before dependencies are installed
            # Configure workers and task distribution in .nx/pipelines/ci.yaml
            # Learn more at https://nx.dev/docs/reference/nx-cloud/ci-commands#nx-cloud-start-workers
            # Connect your workspace by running "nx connect" and uncomment this line to enable task distribution
            # - npx nx-cloud start-workers

            - npm ci
            - export NX_HEAD=$CI_COMMIT_SHA
            - export NX_BASE=\${CI_MERGE_REQUEST_DIFF_BASE_SHA:-$(git rev-parse HEAD~1 2>/dev/null || git rev-parse HEAD)}

            # Prepend any command with "nx record --" to record its logs to Nx Cloud
            # - npx nx record -- echo Hello World
            - npx nx affected -t lint test build typecheck
        "
      `);
    });
  });

  describe('useRunMany flag', () => {
    it('should use nx affected when useRunMany is false', async () => {
      await ciWorkflowGenerator(tree, {
        ci: 'github',
        name: 'CI',
        useRunMany: false,
      });

      const content = tree.read('.github/workflows/ci.yml', 'utf-8');
      expect(content).toContain('nx affected -t lint test build');
      expect(content).not.toContain('nx run-many');
    });

    it('should use nx run-many when useRunMany is true', async () => {
      await ciWorkflowGenerator(tree, {
        ci: 'github',
        name: 'CI',
        useRunMany: true,
      });

      const content = tree.read('.github/workflows/ci.yml', 'utf-8');
      expect(content).toContain('nx run-many -t lint test build');
      expect(content).not.toContain('nx affected');
    });

    it('should default to nx affected when useRunMany is not specified', async () => {
      await ciWorkflowGenerator(tree, {
        ci: 'github',
        name: 'CI',
      });

      const content = tree.read('.github/workflows/ci.yml', 'utf-8');
      expect(content).toContain('nx affected -t lint test build');
      expect(content).not.toContain('nx run-many');
    });
  });
});
