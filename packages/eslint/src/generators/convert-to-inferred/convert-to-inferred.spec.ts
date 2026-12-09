import {
  addProjectConfiguration as _addProjectConfiguration,
  readNxJson,
  readProjectConfiguration,
  updateNxJson,
  writeJson,
  type Tree,
  updateProjectConfiguration,
} from '@nx/devkit/generators';
import { joinPathFragments, logger } from '@nx/devkit/utils';
import {
  type ExpandedPluginConfiguration,
  type ProjectConfiguration,
} from '@nx/devkit/workspace';
import { type ProjectGraph } from '@nx/devkit/project-graph';
import { TempFs } from '@nx/devkit/internal-testing-utils';
import { createTreeWithEmptyWorkspace } from '@nx/devkit/testing';
import { join } from 'node:path';
import { convertToInferred } from './convert-to-inferred';
import { getRelativeProjectJsonSchemaPath } from '@nx/devkit/internals/generators';

let fs: TempFs;

let projectGraph: ProjectGraph;
// Covers the eslintrc path, which ESLint 10 removed.
vi.mock('eslint', async () => vi.importActual('eslint-v9'));

vi.mock('@nx/devkit/project-graph', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/project-graph')),
  createProjectGraphAsync: vi.fn().mockImplementation(async () => {
    return projectGraph;
  }),
}));
vi.mock('@nx/devkit/generators', async () => ({
  ...(await vi.importActual<any>('@nx/devkit/generators')),
  updateProjectConfiguration: vi
    .fn()
    .mockImplementation((tree, projectName, projectConfiguration) => {
      function handleEmptyTargets(
        projectName: string,
        projectConfiguration: ProjectConfiguration
      ): void {
        if (
          projectConfiguration.targets &&
          !Object.keys(projectConfiguration.targets).length
        ) {
          // Re-order `targets` to appear after the `// target` comment.
          delete projectConfiguration.targets;
          projectConfiguration['// targets'] =
            `to see all targets run: nx show project ${projectName} --web`;
          projectConfiguration.targets = {};
        } else {
          delete projectConfiguration['// targets'];
        }
      }

      const projectConfigFile = joinPathFragments(
        projectConfiguration.root,
        'project.json'
      );

      if (!tree.exists(projectConfigFile)) {
        throw new Error(
          `Cannot update Project ${projectName} at ${projectConfiguration.root}. It either doesn't exist yet, or may not use project.json for configuration. Use \`addProjectConfiguration()\` instead if you want to create a new project.`
        );
      }
      handleEmptyTargets(projectName, projectConfiguration);
      writeJson(tree, projectConfigFile, {
        name: projectConfiguration.name ?? projectName,
        $schema: getRelativeProjectJsonSchemaPath(tree, projectConfiguration),
        ...projectConfiguration,
        root: undefined,
      });
      projectGraph.nodes[projectName].data = projectConfiguration;
    }),
}));

function addProjectConfiguration(
  tree: Tree,
  name: string,
  project: ProjectConfiguration
) {
  _addProjectConfiguration(tree, name, project);
  projectGraph.nodes[name] = {
    name: name,
    type: project.projectType === 'application' ? 'app' : 'lib',
    data: {
      projectType: project.projectType,
      root: project.root,
      targets: project.targets,
    },
  };
}

interface CreateEslintLintProjectOptions {
  appName: string;
  appRoot: string;
  targetName: string;
  legacyExecutor?: boolean;
  eslintConfigDir?: string;
  flatConfig?: boolean;
}

const defaultCreateEslintLintProjectOptions: CreateEslintLintProjectOptions = {
  appName: 'myapp',
  appRoot: 'myapp',
  targetName: 'lint',
  legacyExecutor: false,
};

function createTestProject(
  tree: Tree,
  opts: Partial<CreateEslintLintProjectOptions> = defaultCreateEslintLintProjectOptions
) {
  let projectOpts = { ...defaultCreateEslintLintProjectOptions, ...opts };
  projectOpts.eslintConfigDir ??= projectOpts.appRoot;
  const project: ProjectConfiguration = {
    name: projectOpts.appName,
    root: projectOpts.appRoot,
    projectType: 'application',
    targets: {
      [projectOpts.targetName]: {
        executor: projectOpts.legacyExecutor
          ? '@nrwl/linter:eslint'
          : '@nx/eslint:lint',
        options: {
          eslintConfig: `${projectOpts.appRoot}/${
            projectOpts.flatConfig ? 'eslint.config.cjs' : '.eslintrc.json'
          }`,
        },
      },
    },
  };

  tree.write(`${projectOpts.appRoot}/src/foo.ts`, `export const myValue = 2;`);
  fs.createFileSync(
    `${projectOpts.appRoot}/src/foo.ts`,
    `export const myValue = 2;`
  );

  if (projectOpts.flatConfig) {
    tree.write(
      `${projectOpts.appRoot}/eslint.config.cjs`,
      `module.exports = [];`
    );
    fs.createFileSync(
      `${projectOpts.appRoot}/eslint.config.cjs`,
      `module.exports = [];`
    );
    addProjectConfiguration(tree, project.name, project);
    fs.createFileSync(
      `${projectOpts.appRoot}/project.json`,
      JSON.stringify(project)
    );
    return project;
  }

  const eslintConfigContents = {
    rules: {},
    overrides: [
      {
        files: ['*.ts', '*.tsx', '*.js', '*.jsx'],
        rules: {},
      },
      {
        files: ['./project.json'],
        parser: 'jsonc-eslint-parser',
        rules: {
          '@nx/nx-plugin-checks': 'error',
        },
      },
      {
        files: ['./package.json'],
        parser: 'jsonc-eslint-parser',
        rules: {
          '@nx/dependency-checks': [
            'error',
            {
              buildTargets: ['build-base'],
              ignoredDependencies: [
                'nx',
                '@nx/jest',
                'typescript',
                'eslint',
                '@angular-devkit/core',
                '@typescript-eslint/eslint-plugin',
              ],
            },
          ],
        },
      },
    ],
    ignorePatterns: ['!**/*'],
  };
  const eslintConfigContentsAsString = JSON.stringify(eslintConfigContents);

  tree.write(
    `${projectOpts.appRoot}/.eslintrc.json`,
    eslintConfigContentsAsString
  );
  fs.createFileSync(
    `${projectOpts.appRoot}/.eslintrc.json`,
    eslintConfigContentsAsString
  );

  vi.doMock(
    join(fs.tempDir, `${projectOpts.appRoot}/.eslintrc.json`),
    () => ({
      default: {
        extends: '../../.eslintrc',
        rules: {},
        overrides: [
          {
            files: ['*.ts', '*.tsx', '*.js', '*.jsx'],
            rules: {},
          },
          {
            files: ['**/*.ts'],
            excludedFiles: ['./src/migrations/**'],
            rules: {
              'no-restricted-imports': ['error', '@nx/workspace'],
            },
          },
          {
            files: [
              './package.json',
              './generators.json',
              './executors.json',
              './migrations.json',
            ],
            parser: 'jsonc-eslint-parser',
            rules: {
              '@nx/nx-plugin-checks': 'error',
            },
          },
          {
            files: ['./package.json'],
            parser: 'jsonc-eslint-parser',
            rules: {
              '@nx/dependency-checks': [
                'error',
                {
                  buildTargets: ['build-base'],
                  ignoredDependencies: [
                    'nx',
                    '@nx/jest',
                    'typescript',
                    'eslint',
                    '@angular-devkit/core',
                    '@typescript-eslint/eslint-plugin',
                  ],
                },
              ],
            },
          },
        ],
        ignorePatterns: ['!**/*'],
      },
    }),
    {
      virtual: true,
    }
  );

  addProjectConfiguration(tree, project.name, project);
  fs.createFileSync(
    `${projectOpts.appRoot}/project.json`,
    JSON.stringify(project)
  );
  return project;
}

describe('Eslint - Convert Executors To Plugin', () => {
  let tree: Tree;

  beforeEach(() => {
    fs = new TempFs('eslint');
    tree = createTreeWithEmptyWorkspace();
    tree.root = fs.tempDir;

    projectGraph = {
      nodes: {},
      dependencies: {},
      externalNodes: {},
    };

    tree.write(
      'package.json',
      JSON.stringify({ name: 'workspace', version: '0.0.1' })
    );
    fs.createFileSync(
      'package.json',
      JSON.stringify({ name: 'workspace', version: '0.0.1' })
    );
  });

  afterEach(() => {
    fs.reset();
  });

  describe('--project', () => {
    it('should not migrate a target with an invalid eslint config filename', async () => {
      const project = createTestProject(tree);
      project.targets.lint.options.eslintConfig = '.invalid-eslint-config.json';
      updateProjectConfiguration(tree, project.name, project);

      await expect(
        convertToInferred(tree, { project: project.name, skipFormat: true })
      ).rejects.toThrowErrorMatchingInlineSnapshot(
        `[Error: The lint target on project "myapp" cannot be migrated. The "eslintConfig" option value (.invalid-eslint-config.json) is not a default config file known by ESLint.]`
      );
    });

    it('should not migrate a target with a eslint config not located in the project root or a parent directory', async () => {
      const project = createTestProject(tree);
      project.targets.lint.options.eslintConfig = `${project.root}/nested/.eslintrc.json`;
      updateProjectConfiguration(tree, project.name, project);

      await expect(
        convertToInferred(tree, { project: project.name, skipFormat: true })
      ).rejects.toThrowErrorMatchingInlineSnapshot(
        `[Error: The lint target on project "myapp" cannot be migrated. The "eslintConfig" option value (myapp/nested/.eslintrc.json) must point to a file in the project root or a parent directory.]`
      );
    });

    it('should setup a new Eslint plugin and only migrate one specific project', async () => {
      // ARRANGE
      createTestProject(tree, {
        appRoot: 'existing',
        appName: 'existing',
        targetName: 'lint',
      });
      const project = createTestProject(tree, {
        targetName: 'eslint',
      });
      createTestProject(tree, {
        appRoot: 'second',
        appName: 'second',
        targetName: 'eslint',
      });
      createTestProject(tree, {
        appRoot: 'third',
        appName: 'third',
        targetName: 'linter',
      });
      const nxJson = readNxJson(tree);
      nxJson.plugins ??= [];
      nxJson.plugins.push({
        plugin: '@nx/eslint/plugin',
        options: {
          targetName: 'lint',
        },
      });
      updateNxJson(tree, nxJson);

      // ACT
      await convertToInferred(tree, { project: 'myapp', skipFormat: true });

      // ASSERT
      // project.json modifications
      const updatedProject = readProjectConfiguration(tree, project.name);
      const targetKeys = Object.keys(updatedProject.targets);
      ['lint'].forEach((key) => expect(targetKeys).not.toContain(key));

      // nx.json modifications
      const nxJsonPlugins = readNxJson(tree).plugins;
      const addedTestEslintPlugin = nxJsonPlugins.find((plugin) => {
        if (
          typeof plugin !== 'string' &&
          plugin.plugin === '@nx/eslint/plugin' &&
          plugin.include?.length === 1
        ) {
          return true;
        }
      });
      expect(addedTestEslintPlugin).toBeTruthy();
      expect(
        (addedTestEslintPlugin as ExpandedPluginConfiguration).include
      ).toEqual(['myapp/**/*']);
    });

    it('should setup a new Eslint plugin and only migrate the root project', async () => {
      const project = createTestProject(tree, {
        appRoot: '.',
        appName: 'app1',
      });
      createTestProject(tree, { appRoot: 'app2', appName: 'app2' });

      await convertToInferred(tree, { project: 'app1', skipFormat: true });

      // project.json modifications
      const updatedProject = readProjectConfiguration(tree, project.name);
      expect(updatedProject.targets?.lint).toBeUndefined();
      // nx.json modifications
      const nxJsonPlugins = readNxJson(tree).plugins;
      const eslintPluginRegistrations = nxJsonPlugins.filter(
        (plugin): plugin is ExpandedPluginConfiguration =>
          typeof plugin !== 'string' && plugin.plugin === '@nx/eslint/plugin'
      );
      expect(eslintPluginRegistrations.length).toBe(1);
      expect(eslintPluginRegistrations[0].include).toStrictEqual(['*']);
    });

    it('should add project to existing plugins includes', async () => {
      // ARRANGE
      createTestProject(tree, {
        appRoot: 'existing',
        appName: 'existing',
        targetName: 'lint',
      });
      createTestProject(tree, {
        targetName: 'lint',
      });
      createTestProject(tree, {
        appRoot: 'second',
        appName: 'second',
        targetName: 'lint',
      });
      createTestProject(tree, {
        appRoot: 'third',
        appName: 'third',
        targetName: 'lint',
      });
      const nxJson = readNxJson(tree);
      nxJson.plugins ??= [];
      nxJson.plugins.push({
        plugin: '@nx/eslint/plugin',
        include: ['existing/**/*'],
        options: {
          targetName: 'lint',
          cwd: 'workspaceRoot',
        },
      });
      updateNxJson(tree, nxJson);

      // ACT
      await convertToInferred(tree, { project: 'myapp', skipFormat: true });

      // ASSERT

      // nx.json modifications
      const nxJsonPlugins = readNxJson(tree).plugins;
      const addedTestEslintPlugin = nxJsonPlugins.find((plugin) => {
        if (
          typeof plugin !== 'string' &&
          plugin.plugin === '@nx/eslint/plugin' &&
          plugin.include?.length === 2
        ) {
          return true;
        }
      });
      expect(addedTestEslintPlugin).toBeTruthy();
      expect(
        (addedTestEslintPlugin as ExpandedPluginConfiguration).include
      ).toEqual(['existing/**/*', 'myapp/**/*']);
    });

    it('should remove include when all projects are included', async () => {
      vi.doMock(
        '.eslintrc.base.json',
        () => ({
          ignorePatterns: ['**/*'],
        }),
        { virtual: true }
      );
      fs.createFileSync(
        '.eslintrc.base.json',
        JSON.stringify({ ignorePatterns: ['**/*'] })
      );
      tree.write(
        '.eslintrc.base.json',
        JSON.stringify({ ignorePatterns: ['**/*'] })
      );
      // ARRANGE
      createTestProject(tree, {
        appRoot: 'existing',
        appName: 'existing',
        targetName: 'lint',
      });
      createTestProject(tree, {
        targetName: 'lint',
      });
      createTestProject(tree, {
        appRoot: 'second',
        appName: 'second',
        targetName: 'lint',
      });
      createTestProject(tree, {
        appRoot: 'third',
        appName: 'third',
        targetName: 'lint',
      });
      const nxJson = readNxJson(tree);
      nxJson.plugins ??= [];
      nxJson.plugins.push({
        plugin: '@nx/eslint/plugin',
        include: ['existing/**/*', 'second/**/*', 'third/**/*'],
        options: {
          targetName: 'lint',
          cwd: 'workspaceRoot',
        },
      });
      updateNxJson(tree, nxJson);

      // ACT
      await convertToInferred(tree, { project: 'myapp', skipFormat: true });

      // ASSERT
      // nx.json modifications
      const nxJsonPlugins = readNxJson(tree).plugins;
      const addedTestEslintPlugin = nxJsonPlugins.find((plugin) => {
        if (
          typeof plugin !== 'string' &&
          plugin.plugin === '@nx/eslint/plugin' &&
          !plugin.include
        ) {
          return true;
        }
      });
      expect(addedTestEslintPlugin).toBeTruthy();
      expect(
        (addedTestEslintPlugin as ExpandedPluginConfiguration).include
      ).not.toBeDefined();
    });

    it('should remove include when all projects are included and there is a root project', async () => {
      createTestProject(tree, { appRoot: '.', appName: 'app1' });
      createTestProject(tree, { appRoot: 'app2', appName: 'app2' });
      const nxJson = readNxJson(tree);
      nxJson.plugins ??= [];
      nxJson.plugins.push({
        plugin: '@nx/eslint/plugin',
        include: ['app2/**/*'],
        options: {
          targetName: 'lint',
        },
      });
      updateNxJson(tree, nxJson);

      await convertToInferred(tree, { project: 'app1', skipFormat: true });

      // nx.json modifications
      const nxJsonPlugins = readNxJson(tree).plugins;
      const eslintPluginRegistrations = nxJsonPlugins.filter(
        (plugin): plugin is ExpandedPluginConfiguration =>
          typeof plugin !== 'string' && plugin.plugin === '@nx/eslint/plugin'
      );
      expect(eslintPluginRegistrations.length).toBe(1);
      expect(eslintPluginRegistrations[0].include).toBeUndefined();
    });

    it('should remove include when it is a single root project', async () => {
      createTestProject(tree, { appRoot: '.', appName: 'app1' });

      await convertToInferred(tree, { project: 'app1', skipFormat: true });

      // nx.json modifications
      const nxJsonPlugins = readNxJson(tree).plugins;
      const eslintPluginRegistrations = nxJsonPlugins.filter(
        (plugin): plugin is ExpandedPluginConfiguration =>
          typeof plugin !== 'string' && plugin.plugin === '@nx/eslint/plugin'
      );
      expect(eslintPluginRegistrations.length).toBe(1);
      expect(eslintPluginRegistrations[0].include).toBeUndefined();
    });

    it('should not exclude a nested project when converting it after its parent', async () => {
      createTestProject(tree, { appRoot: 'libs', appName: 'libs' });
      createTestProject(tree, { appRoot: 'libs/proto', appName: 'proto' });

      await convertToInferred(tree, { project: 'libs', skipFormat: true });
      await convertToInferred(tree, { project: 'proto', skipFormat: true });

      const registrations = readNxJson(tree).plugins.filter(
        (plugin): plugin is ExpandedPluginConfiguration =>
          typeof plugin !== 'string' && plugin.plugin === '@nx/eslint/plugin'
      );
      expect(registrations).toHaveLength(1);
      expect(registrations[0].exclude).toBeUndefined();
      expect(
        readProjectConfiguration(tree, 'proto').targets?.lint
      ).toBeUndefined();
    });

    it('should remove inputs when they are inferred', async () => {
      const project = createTestProject(tree);
      project.targets.lint.options.cacheLocation = 'cache-dir';
      updateProjectConfiguration(tree, project.name, project);
      createTestProject(tree, { appRoot: 'second', appName: 'second' });
      const nxJson = readNxJson(tree);
      nxJson.targetDefaults ??= {};
      nxJson.targetDefaults['@nx/eslint:lint'] = {
        inputs: ['default', '^default', '{projectRoot}/.eslintrc.json'],
      };
      updateNxJson(tree, nxJson);

      await convertToInferred(tree, {
        project: project.name,
        skipFormat: true,
      });

      // project.json modifications
      const updatedProject = readProjectConfiguration(tree, project.name);
      expect(updatedProject.targets.lint.inputs).toBeUndefined();
    });

    it('should remove unescaped inputs the plugin infers for a root with glob characters', async () => {
      const project = createTestProject(tree, {
        appRoot: 'apps/(group)',
        appName: 'grouped',
      });
      project.targets.lint.options.cacheLocation = 'cache-dir';
      project.targets.lint.inputs = [
        'default',
        '^default',
        '{projectRoot}/.eslintrc.json',
        '{workspaceRoot}/apps/(group)/.eslintrc.json',
      ];
      updateProjectConfiguration(tree, project.name, project);

      await convertToInferred(tree, {
        project: project.name,
        skipFormat: true,
      });

      const updatedProject = readProjectConfiguration(tree, project.name);
      expect(updatedProject.targets.lint.inputs).toBeUndefined();
    });

    it('should add external dependencies input from inferred task', async () => {
      const project = createTestProject(tree);
      createTestProject(tree, { appRoot: 'second', appName: 'second' });
      const nxJson = readNxJson(tree);
      nxJson.targetDefaults ??= {};
      nxJson.targetDefaults['@nx/eslint:lint'] = {
        inputs: [
          'default',
          '{projectRoot}/.eslintrc.json',
          '{projectRoot}/.eslintignore',
          '{projectRoot}/eslint.config.cjs',
        ],
      };
      updateNxJson(tree, nxJson);

      await convertToInferred(tree, {
        project: project.name,
        skipFormat: true,
      });

      // project.json modifications
      const updatedProject = readProjectConfiguration(tree, project.name);
      expect(updatedProject.targets.lint.inputs).toStrictEqual([
        'default',
        '{projectRoot}/.eslintrc.json',
        '{projectRoot}/.eslintignore',
        '{projectRoot}/eslint.config.cjs',
        { externalDependencies: ['eslint'] },
      ]);
    });

    it('should merge external dependencies input from inferred task', async () => {
      const project = createTestProject(tree);
      createTestProject(tree, { appRoot: 'second', appName: 'second' });
      const nxJson = readNxJson(tree);
      nxJson.targetDefaults ??= {};
      nxJson.targetDefaults['@nx/eslint:lint'] = {
        inputs: [
          'default',
          '{projectRoot}/.eslintrc.json',
          '{projectRoot}/.eslintignore',
          '{projectRoot}/eslint.config.cjs',
          { externalDependencies: ['eslint-plugin-react'] },
        ],
      };
      updateNxJson(tree, nxJson);

      await convertToInferred(tree, {
        project: project.name,
        skipFormat: true,
      });

      // project.json modifications
      const updatedProject = readProjectConfiguration(tree, project.name);
      expect(updatedProject.targets.lint.inputs).toStrictEqual([
        'default',
        '{projectRoot}/.eslintrc.json',
        '{projectRoot}/.eslintignore',
        '{projectRoot}/eslint.config.cjs',
        { externalDependencies: ['eslint-plugin-react', 'eslint'] },
      ]);
    });

    it('should not duplicate already existing external dependencies input', async () => {
      const project = createTestProject(tree);
      createTestProject(tree, { appRoot: 'second', appName: 'second' });
      const nxJson = readNxJson(tree);
      nxJson.targetDefaults ??= {};
      nxJson.targetDefaults['@nx/eslint:lint'] = {
        inputs: [
          'default',
          '{projectRoot}/.eslintrc.json',
          '{projectRoot}/.eslintignore',
          '{projectRoot}/eslint.config.cjs',
          { externalDependencies: ['eslint', 'eslint-plugin-react'] },
        ],
      };
      updateNxJson(tree, nxJson);

      await convertToInferred(tree, {
        project: project.name,
        skipFormat: true,
      });

      // project.json modifications
      const updatedProject = readProjectConfiguration(tree, project.name);
      expect(updatedProject.targets.lint.inputs).toStrictEqual([
        'default',
        '{projectRoot}/.eslintrc.json',
        '{projectRoot}/.eslintignore',
        '{projectRoot}/eslint.config.cjs',
        { externalDependencies: ['eslint', 'eslint-plugin-react'] },
      ]);
    });

    it.each`
      lintFilePatterns      | flatConfig | expectedArgs
      ${['app1/src']}       | ${false}   | ${['app1/src']}
      ${['./app1/src']}     | ${false}   | ${['app1/src']}
      ${['app1/**/*.ts']}   | ${false}   | ${['app1/**/*.ts']}
      ${['./app1/**/*.ts']} | ${false}   | ${['app1/**/*.ts']}
      ${['app1/src']}       | ${true}    | ${['app1/src']}
      ${['./app1/src']}     | ${true}    | ${['app1/src']}
      ${['app1/**/*.ts']}   | ${true}    | ${['app1/**/*.ts']}
      ${['./app1/**/*.ts']} | ${true}    | ${['app1/**/*.ts']}
    `(
      'should convert non-inferred lintFilePatterns ($lintFilePatterns) to $expectedArgs in "args" for a nested project with flatConfig: $flatConfig',
      async ({ lintFilePatterns, flatConfig, expectedArgs }) => {
        const project = createTestProject(tree, {
          appName: 'app1',
          appRoot: 'app1',
          flatConfig,
        });
        project.targets.lint.options.lintFilePatterns = lintFilePatterns;
        updateProjectConfiguration(tree, project.name, project);
        createTestProject(tree, {
          appRoot: 'second',
          appName: 'second',
          flatConfig,
        });

        await convertToInferred(tree, {
          project: project.name,
          skipFormat: true,
        });

        // project.json modifications
        const updatedProject = readProjectConfiguration(tree, project.name);
        expect(updatedProject.targets.lint.options.args).toStrictEqual(
          expectedArgs
        );
      }
    );

    it('should convert non-inferred lintFilePatterns to expectedArgs in "args" for a nested project', async () => {
      const project = createTestProject(tree, {
        appName: 'app1',
        appRoot: 'app1',
      });
      project.targets.lint.options.lintFilePatterns = ['./app1/src'];
      updateProjectConfiguration(tree, project.name, project);
      createTestProject(tree, {
        appRoot: 'second',
        appName: 'second',
      });

      await convertToInferred(tree, {
        project: project.name,
        skipFormat: true,
      });

      // project.json modifications
      const updatedProject = readProjectConfiguration(tree, project.name);
      expect(updatedProject.targets.lint.options.args).toStrictEqual([
        'app1/src',
      ]);
    });

    it('should remove "." lintFilePatterns for a nested project', async () => {
      const project = createTestProject(tree);
      project.targets.lint.options.lintFilePatterns = [project.root];
      updateProjectConfiguration(tree, project.name, project);
      createTestProject(tree, {
        appRoot: 'second',
        appName: 'second',
      });

      await convertToInferred(tree, {
        project: project.name,
        skipFormat: true,
      });

      // project.json modifications
      const updatedProject = readProjectConfiguration(tree, project.name);
      expect(updatedProject.targets?.lint).toBeUndefined();
    });

    it.each`
      lintFilePatterns
      ${['.']}
      ${['./src']}
      ${['src']}
      ${['./lib']}
      ${['lib']}
      ${['./src', './lib']}
      ${['src', 'lib']}
    `(
      'should remove "$lintFilePatterns" lintFilePatterns for a root project',
      async ({ lintFilePatterns }) => {
        const project = createTestProject(tree, {
          appRoot: '.',
          appName: 'app1',
        });
        project.targets.lint.options.lintFilePatterns = lintFilePatterns;
        updateProjectConfiguration(tree, project.name, project);
        createTestProject(tree, {
          appRoot: 'second',
          appName: 'second',
        });

        await convertToInferred(tree, {
          project: project.name,
          skipFormat: true,
        });

        // project.json modifications
        const updatedProject = readProjectConfiguration(tree, project.name);
        expect(updatedProject.targets?.lint).toBeUndefined();
      }
    );
  });

  describe('--all', () => {
    it('should not take over a lint target another plugin provides to a non-migrated project', async () => {
      createTestProject(tree, { appRoot: 'libs', appName: 'libs' });
      const proto = createTestProject(tree, {
        appRoot: 'libs/proto',
        appName: 'proto',
      });
      updateProjectConfiguration(tree, 'proto', { ...proto, targets: {} });
      projectGraph.nodes.proto.data.targets = {
        lint: {
          executor: 'nx:run-commands',
          options: { command: './gradlew :libs:proto:lint' },
        },
      };

      await convertToInferred(tree, { skipFormat: true });

      const registrations = readNxJson(tree).plugins.filter(
        (plugin): plugin is ExpandedPluginConfiguration =>
          typeof plugin !== 'string' && plugin.plugin === '@nx/eslint/plugin'
      );
      expect(registrations).toHaveLength(1);
      expect(registrations[0].exclude).toEqual(['libs/proto/**/*']);
    });

    it('should successfully migrate a project using Eslint executors to plugin', async () => {
      createTestProject(tree);

      // ACT
      await convertToInferred(tree, { skipFormat: true });

      // ASSERT

      // nx.json modifications
      const nxJsonPlugins = readNxJson(tree).plugins;
      const hasEslintPlugin = nxJsonPlugins.find((plugin) =>
        typeof plugin === 'string'
          ? plugin === '@nx/eslint/plugin'
          : plugin.plugin === '@nx/eslint/plugin'
      );
      expect(hasEslintPlugin).toBeTruthy();
      if (typeof hasEslintPlugin !== 'string') {
        [['targetName', 'lint']].forEach(([targetOptionName, targetName]) => {
          expect(hasEslintPlugin.options[targetOptionName]).toEqual(targetName);
        });
      }
    });

    it('should setup Eslint plugin to match projects', async () => {
      // ARRANGE
      createTestProject(tree, {
        targetName: 'eslint',
      });

      // ACT
      await convertToInferred(tree, { skipFormat: true });

      // ASSERT

      // nx.json modifications
      const nxJsonPlugins = readNxJson(tree).plugins;
      const hasEslintPlugin = nxJsonPlugins.find((plugin) =>
        typeof plugin === 'string'
          ? plugin === '@nx/eslint/plugin'
          : plugin.plugin === '@nx/eslint/plugin'
      );
      expect(hasEslintPlugin).toBeTruthy();
      if (typeof hasEslintPlugin !== 'string') {
        [['targetName', 'eslint']].forEach(([targetOptionName, targetName]) => {
          expect(hasEslintPlugin.options[targetOptionName]).toEqual(targetName);
        });
      }
    });

    it('should handle targets using legacy executor', async () => {
      // ARRANGE
      createTestProject(tree, {
        targetName: 'eslint',
        legacyExecutor: true,
      });

      // ACT
      await convertToInferred(tree, { skipFormat: true });

      // ASSERT

      // nx.json modifications
      const nxJsonPlugins = readNxJson(tree).plugins;
      const hasEslintPlugin = nxJsonPlugins.find((plugin) =>
        typeof plugin === 'string'
          ? plugin === '@nx/eslint/plugin'
          : plugin.plugin === '@nx/eslint/plugin'
      );
      expect(hasEslintPlugin).toBeTruthy();
      if (typeof hasEslintPlugin !== 'string') {
        [['targetName', 'eslint']].forEach(([targetOptionName, targetName]) => {
          expect(hasEslintPlugin.options[targetOptionName]).toEqual(targetName);
        });
      }
    });

    it('should setup a new Eslint plugin to match only projects migrated', async () => {
      // ARRANGE
      createTestProject(tree, {
        appRoot: 'existing',
        appName: 'existing',
        targetName: 'lint',
      });
      createTestProject(tree, {
        targetName: 'eslint',
      });
      createTestProject(tree, {
        appRoot: 'second',
        appName: 'second',
        targetName: 'eslint',
      });
      createTestProject(tree, {
        appRoot: 'third',
        appName: 'third',
        targetName: 'linter',
      });
      const nxJson = readNxJson(tree);
      nxJson.plugins ??= [];
      nxJson.plugins.push({
        plugin: '@nx/eslint/plugin',
        options: {
          targetName: 'lint',
        },
      });
      updateNxJson(tree, nxJson);

      // ACT
      await convertToInferred(tree, { skipFormat: true });

      // ASSERT
      // nx.json modifications: the existing registration runs from the
      // project root, so the converted "existing" project gets its own
      expect(readNxJson(tree).plugins).toStrictEqual([
        { plugin: '@nx/eslint/plugin', options: { targetName: 'lint' } },
        {
          plugin: '@nx/eslint/plugin',
          options: { targetName: 'lint', cwd: 'workspaceRoot' },
          include: ['existing/**/*'],
        },
        {
          plugin: '@nx/eslint/plugin',
          options: { targetName: 'eslint', cwd: 'workspaceRoot' },
          include: ['myapp/**/*', 'second/**/*'],
        },
        {
          plugin: '@nx/eslint/plugin',
          options: { targetName: 'linter', cwd: 'workspaceRoot' },
          include: ['third/**/*'],
        },
      ]);
    });

    it('should leave cwd unset for a root project', async () => {
      createTestProject(tree, { appRoot: '.', appName: 'app1' });
      createTestProject(tree, { appRoot: 'app2', appName: 'app2' });

      await convertToInferred(tree, { skipFormat: true });

      expect(readNxJson(tree).plugins).toStrictEqual([
        {
          plugin: '@nx/eslint/plugin',
          options: { targetName: 'lint', cwd: 'workspaceRoot' },
          include: ['app2/**/*'],
        },
        {
          plugin: '@nx/eslint/plugin',
          options: { targetName: 'lint' },
          include: ['*'],
        },
      ]);
    });

    it('should run ESLint from the workspace root for a project with its own flat config', async () => {
      const rootConfig = `module.exports = [{ files: ['**/*.ts'] }];`;
      tree.write('eslint.config.cjs', rootConfig);
      fs.createFileSync('eslint.config.cjs', rootConfig);
      const own = createTestProject(tree, {
        appName: 'own',
        appRoot: 'libs/own',
        flatConfig: true,
      });
      own.targets.lint.options.outputFile = 'reports/own.json';
      updateProjectConfiguration(tree, own.name, own);
      const rootOnly: ProjectConfiguration = {
        name: 'root-only',
        root: 'libs/root-only',
        targets: {
          lint: {
            executor: '@nx/eslint:lint',
            options: { outputFile: 'reports/root-only.json' },
          },
        },
      };
      tree.write('libs/root-only/src/foo.ts', `export const myValue = 2;`);
      fs.createFileSync(
        'libs/root-only/src/foo.ts',
        `export const myValue = 2;`
      );
      addProjectConfiguration(tree, rootOnly.name, rootOnly);
      fs.createFileSync(
        'libs/root-only/project.json',
        JSON.stringify(rootOnly)
      );

      await convertToInferred(tree, { skipFormat: true });

      expect(readNxJson(tree).plugins).toStrictEqual([
        {
          plugin: '@nx/eslint/plugin',
          options: { targetName: 'lint', cwd: 'workspaceRoot' },
        },
      ]);
      expect(
        readProjectConfiguration(tree, 'own').targets.lint.options
      ).toStrictEqual({ 'output-file': './reports/own.json' });
      expect(
        readProjectConfiguration(tree, 'root-only').targets.lint.options
      ).toStrictEqual({ 'output-file': './reports/root-only.json' });
    });

    it('should keep Eslint options in project.json', async () => {
      // ARRANGE
      const project = createTestProject(tree);
      project.targets.lint.options.cacheLocation = 'cache-dir';
      updateProjectConfiguration(tree, project.name, project);

      // ACT
      await convertToInferred(tree, { skipFormat: true });

      // ASSERT
      // project.json modifications
      const updatedProject = readProjectConfiguration(tree, project.name);
      expect(updatedProject.targets.lint).toMatchInlineSnapshot(`
        {
          "options": {
            "cache-location": "./cache-dir/myapp",
          },
        }
      `);

      // nx.json modifications
      const nxJsonPlugins = readNxJson(tree).plugins;
      const hasEslintPlugin = nxJsonPlugins.find((plugin) =>
        typeof plugin === 'string'
          ? plugin === '@nx/eslint/plugin'
          : plugin.plugin === '@nx/eslint/plugin'
      );
      expect(hasEslintPlugin).toBeTruthy();
      if (typeof hasEslintPlugin !== 'string') {
        [['targetName', 'lint']].forEach(([targetOptionName, targetName]) => {
          expect(hasEslintPlugin.options[targetOptionName]).toEqual(targetName);
        });
      }
    });

    it('should keep one ESLint cache per project under cacheLocation', async () => {
      const app1 = createTestProject(tree, {
        appName: 'app1',
        appRoot: 'apps/app1',
      });
      app1.targets.lint.options.cacheLocation = 'tmp/eslint';
      updateProjectConfiguration(tree, app1.name, app1);
      const app2 = createTestProject(tree, {
        appName: 'app2',
        appRoot: 'apps/app2',
      });
      app2.targets.lint.options.cacheLocation = 'tmp/eslint';
      updateProjectConfiguration(tree, app2.name, app2);

      await convertToInferred(tree, { skipFormat: true });

      expect(
        readProjectConfiguration(tree, 'app1').targets.lint.options
      ).toEqual({ 'cache-location': './tmp/eslint/app1' });
      expect(
        readProjectConfiguration(tree, 'app2').targets.lint.options
      ).toEqual({ 'cache-location': './tmp/eslint/app2' });
    });

    it('centralizes shared lint config without changing the effective target (equivalence)', async () => {
      // Two projects share a non-inferred option, so it must be hoisted once
      // into targetDefaults and still resolve identically for each project.
      const app1 = createTestProject(tree, {
        appName: 'app1',
        appRoot: 'app1',
      });
      app1.targets.lint.options.quiet = true;
      updateProjectConfiguration(tree, app1.name, app1);
      const app2 = createTestProject(tree, {
        appName: 'app2',
        appRoot: 'app2',
      });
      app2.targets.lint.options.quiet = true;
      updateProjectConfiguration(tree, app2.name, app2);

      await convertToInferred(tree, { skipFormat: true });

      // present exactly once, centrally, scoped to the eslint plugin's targets
      const targetDefault = readNxJson(tree).targetDefaults?.lint;
      expect(Array.isArray(targetDefault)).toBe(true);
      const hoisted = (targetDefault as any[]).find(
        (entry) => entry?.filter?.plugin === '@nx/eslint/plugin'
      );
      expect(hoisted?.options?.quiet).toBe(true);
      for (const name of ['app1', 'app2']) {
        const projectTarget =
          readProjectConfiguration(tree, name).targets?.lint ?? {};
        // centralized once, not duplicated in the per-project file. That the
        // hoisted plugin-scoped default actually RESOLVES onto the inferred
        // target (through Nx's real targetDefaults pipeline, including the
        // resolveSourcePlugin gate) is verified in the engine spec's
        // "through the REAL Nx resolution pipeline" tests; a JS-spread merge
        // here could not observe that gate.
        expect(projectTarget.options?.quiet).toBeUndefined();
      }
    });

    it('centralizes shared lint configurations without dropping named configuration behavior', async () => {
      const app1 = createTestProject(tree, {
        appName: 'app1',
        appRoot: 'app1',
      });
      app1.targets.lint.configurations = {
        ci: {
          quiet: true,
        },
      };
      updateProjectConfiguration(tree, app1.name, app1);
      const app2 = createTestProject(tree, {
        appName: 'app2',
        appRoot: 'app2',
      });
      app2.targets.lint.configurations = {
        ci: {
          quiet: true,
        },
      };
      updateProjectConfiguration(tree, app2.name, app2);

      await convertToInferred(tree, { skipFormat: true });

      const targetDefault = readNxJson(tree).targetDefaults?.lint;
      expect(Array.isArray(targetDefault)).toBe(true);
      const hoisted = (targetDefault as any[]).find(
        (entry) => entry?.filter?.plugin === '@nx/eslint/plugin'
      );
      expect(hoisted?.configurations?.ci).toEqual({
        quiet: true,
      });
      // centralized once, not duplicated per project (effective resolution is
      // covered by the engine spec's real-pipeline tests).
      for (const name of ['app1', 'app2']) {
        const projectTarget =
          readProjectConfiguration(tree, name).targets?.lint ?? {};
        expect(projectTarget.configurations?.ci).toBeUndefined();
      }
    });

    it('should keep an executor-keyed outputFile default relative to the workspace root', async () => {
      const nxJson = readNxJson(tree);
      nxJson.targetDefaults ??= {};
      nxJson.targetDefaults['@nx/eslint:lint'] = {
        configurations: {
          ci: {
            format: 'json',
            outputFile:
              '{workspaceRoot}/reports/lint/{projectRoot}/eslint.json',
          },
        },
      };
      updateNxJson(tree, nxJson);
      const project = createTestProject(tree, {
        appName: 'core',
        appRoot: 'libs/core',
        flatConfig: true,
      });

      await convertToInferred(tree, { skipFormat: true });

      const updatedProject = readProjectConfiguration(tree, project.name);
      expect(updatedProject.targets.lint.configurations.ci).toStrictEqual({
        format: 'json',
        'output-file': './reports/lint/libs/core/eslint.json',
      });
    });

    it.each`
      key                  | targetDefault                                                                                                                                      | expectedOutputFile
      ${'lint'}            | ${{ options: { cwd: '.', command: 'eslint {projectRoot}' } }}                                                                                      | ${'./reports/lint/libs/core/eslint.json'}
      ${'lint'}            | ${[{ filter: { plugin: '@nx/eslint/plugin' }, options: { cwd: '{workspaceRoot}' } }]}                                                              | ${'./reports/lint/libs/core/eslint.json'}
      ${'lint'}            | ${[{ filter: { plugin: '@nx/eslint/plugin' }, options: { cwd: '{projectRoot}' } }]}                                                                | ${'../../reports/lint/libs/core/eslint.json'}
      ${'nx:run-commands'} | ${{ options: { cwd: 'tools' } }}                                                                                                                   | ${'../reports/lint/libs/core/eslint.json'}
      ${'lint'}            | ${{ options: { command: 'eslint src' } }}                                                                                                          | ${'./reports/lint/libs/core/eslint.json'}
      ${'lint'}            | ${{ executor: 'nx:run-commands', options: { command: 'eslint src' } }}                                                                             | ${'./reports/lint/libs/core/eslint.json'}
      ${'lint'}            | ${[{ options: { cwd: 'tools' } }, { executor: 'nx:run-commands', options: { command: 'eslint libs/core --config libs/core/eslint.config.cjs' } }]} | ${'../reports/lint/libs/core/eslint.json'}
    `(
      'should rebase outputFile onto the cwd Nx runs the target in with the $key target default $targetDefault',
      async ({ key, targetDefault, expectedOutputFile }) => {
        const nxJson = readNxJson(tree);
        nxJson.targetDefaults = { [key]: targetDefault };
        updateNxJson(tree, nxJson);
        const project = createTestProject(tree, {
          appName: 'core',
          appRoot: 'libs/core',
          flatConfig: true,
        });
        project.targets.lint.options.outputFile =
          '{workspaceRoot}/reports/lint/{projectRoot}/eslint.json';
        updateProjectConfiguration(tree, project.name, project);

        await convertToInferred(tree, { skipFormat: true });

        const updatedProject = readProjectConfiguration(tree, project.name);
        expect(updatedProject.targets.lint.options).toStrictEqual({
          'output-file': expectedOutputFile,
        });
      }
    );

    it('should rebase inherited outputFile onto the cwd of a configuration', async () => {
      const nxJson = readNxJson(tree);
      nxJson.targetDefaults = {
        lint: { configurations: { project: { cwd: '{projectRoot}' } } },
      };
      updateNxJson(tree, nxJson);
      const project = createTestProject(tree, {
        appName: 'core',
        appRoot: 'libs/core',
        flatConfig: true,
      });
      project.targets.lint.options.outputFile = 'reports/x.json';
      updateProjectConfiguration(tree, project.name, project);

      await convertToInferred(tree, { skipFormat: true });

      const updatedProject = readProjectConfiguration(tree, project.name);
      expect(updatedProject.targets.lint.options).toStrictEqual({
        'output-file': './reports/x.json',
      });
      expect(updatedProject.targets.lint.configurations).toStrictEqual({
        project: { 'output-file': '../../reports/x.json' },
      });
    });

    it('should keep a configuration value from target defaults over an inherited path', async () => {
      const nxJson = readNxJson(tree);
      nxJson.targetDefaults = {
        lint: {
          configurations: { ci: { cwd: '{projectRoot}', format: 'json' } },
        },
      };
      updateNxJson(tree, nxJson);
      const project = createTestProject(tree, {
        appName: 'core',
        appRoot: 'libs/core',
        flatConfig: true,
      });
      project.targets.lint.options.format = './tools/formatter.cjs';
      updateProjectConfiguration(tree, project.name, project);

      await convertToInferred(tree, { skipFormat: true });

      const updatedProject = readProjectConfiguration(tree, project.name);
      expect(updatedProject.targets.lint.options).toStrictEqual({
        format: './tools/formatter.cjs',
      });
      expect(updatedProject.targets.lint.configurations).toBeUndefined();
      expect(readNxJson(tree).targetDefaults.lint).toStrictEqual({
        configurations: { ci: { cwd: '{projectRoot}', format: 'json' } },
      });
    });

    it('should keep an empty outputFile in a configuration disabling the inherited report', async () => {
      const project = createTestProject(tree, {
        appName: 'core',
        appRoot: 'libs/core',
      });
      project.targets.lint.options.outputFile = 'reports/x.json';
      project.targets.lint.configurations = { dev: { outputFile: '' } };
      updateProjectConfiguration(tree, project.name, project);

      await convertToInferred(tree, { skipFormat: true });

      const updatedProject = readProjectConfiguration(tree, project.name);
      expect(updatedProject.targets.lint.configurations).toStrictEqual({
        dev: { 'output-file': null },
      });
    });

    describe.each([false, true])('with flatConfig: %s', (flatConfig) => {
      it.each`
        option                        | value                             | expectedOptions
        ${'outputFile'}               | ${'./reports/x.json'}             | ${{ 'output-file': './reports/x.json' }}
        ${'outputFile'}               | ${'reports/x.json'}               | ${{ 'output-file': './reports/x.json' }}
        ${'outputFile'}               | ${'{projectRoot}/../report.json'} | ${{ 'output-file': './libs/report.json' }}
        ${'outputFile'}               | ${'/abs/x.json'}                  | ${{ 'output-file': './abs/x.json' }}
        ${'outputFile'}               | ${'../reports/x.json'}            | ${{ 'output-file': '../reports/x.json' }}
        ${'outputFile'}               | ${''}                             | ${{ 'output-file': null }}
        ${'ignorePath'}               | ${'.eslintignore'}                | ${{ 'ignore-path': '.eslintignore' }}
        ${'ignorePath'}               | ${'/abs/.eslintignore'}           | ${{ 'ignore-path': '/abs/.eslintignore' }}
        ${'resolvePluginsRelativeTo'} | ${'tools'}                        | ${{ 'resolve-plugins-relative-to': './tools' }}
        ${'printConfig'}              | ${'{projectRoot}/src/foo.ts'}     | ${{ 'print-config': './libs/core/src/foo.ts' }}
        ${'rulesdir'}                 | ${['tools/eslint-rules']}         | ${{ rulesdir: ['./tools/eslint-rules'] }}
        ${'format'}                   | ${'./tools/formatter.js'}         | ${{ format: './tools/formatter.js' }}
        ${'format'}                   | ${'{projectRoot}/.formatter.js'}  | ${{ format: './libs/core/.formatter.js' }}
        ${'format'}                   | ${'json'}                         | ${{ format: 'json' }}
        ${'format'}                   | ${'@scope/eslint-formatter-x'}    | ${{ format: '@scope/eslint-formatter-x' }}
      `(
        'should keep the location the executor resolved for $option: $value from the workspace root',
        async ({ option, value, expectedOptions }) => {
          const project = createTestProject(tree, {
            appName: 'core',
            appRoot: 'libs/core',
            flatConfig,
          });
          project.targets.lint.options[option] = value;
          updateProjectConfiguration(tree, project.name, project);

          await convertToInferred(tree, { skipFormat: true });

          const updatedProject = readProjectConfiguration(tree, project.name);
          expect(updatedProject.targets?.lint?.options).toStrictEqual(
            expectedOptions
          );
        }
      );
    });

    it.each`
      option             | value         | expectedOptions
      ${'maxWarnings'}   | ${0}          | ${{ 'max-warnings': 0 }}
      ${'maxWarnings'}   | ${-1}         | ${{ 'max-warnings': -1 }}
      ${'fix'}           | ${true}       | ${{ fix: true }}
      ${'fix'}           | ${false}      | ${{ fix: null }}
      ${'cache'}         | ${false}      | ${{ cache: null }}
      ${'quiet'}         | ${false}      | ${{ quiet: null }}
      ${'noEslintrc'}    | ${false}      | ${{ 'no-eslintrc': null }}
      ${'cacheLocation'} | ${''}         | ${{ 'cache-location': null }}
      ${'cacheStrategy'} | ${''}         | ${{ 'cache-strategy': null }}
      ${'cacheStrategy'} | ${'metadata'} | ${{ 'cache-strategy': 'metadata' }}
    `(
      'should convert $option: $value to its ESLint CLI flag',
      async ({ option, value, expectedOptions }) => {
        const project = createTestProject(tree, {
          appName: 'core',
          appRoot: 'libs/core',
        });
        project.targets.lint.options[option] = value;
        updateProjectConfiguration(tree, project.name, project);

        await convertToInferred(tree, { skipFormat: true });

        const updatedProject = readProjectConfiguration(tree, project.name);
        expect(updatedProject.targets?.lint?.options).toStrictEqual(
          expectedOptions
        );
      }
    );

    it('should convert falsy options in a configuration and unset the disabled ones', async () => {
      const project = createTestProject(tree, {
        appName: 'core',
        appRoot: 'libs/core',
      });
      project.targets.lint.options.fix = true;
      project.targets.lint.options.cache = true;
      project.targets.lint.configurations = {
        ci: { maxWarnings: 0, fix: false, cache: false, cacheLocation: '' },
      };
      updateProjectConfiguration(tree, project.name, project);

      await convertToInferred(tree, { skipFormat: true });

      const updatedProject = readProjectConfiguration(tree, project.name);
      expect(updatedProject.targets.lint.options).toStrictEqual({
        fix: true,
        cache: true,
      });
      expect(updatedProject.targets.lint.configurations).toStrictEqual({
        ci: {
          'max-warnings': 0,
          fix: null,
          cache: null,
          'cache-location': null,
        },
      });
    });

    it('should keep a project opting out of options a target default enables', async () => {
      const project = createTestProject(tree, {
        appName: 'core',
        appRoot: 'libs/core',
      });
      project.targets.lint.options.fix = false;
      project.targets.lint.options.cache = false;
      project.targets.lint.options.quiet = false;
      updateProjectConfiguration(tree, project.name, project);
      const nxJson = readNxJson(tree);
      nxJson.targetDefaults ??= {};
      nxJson.targetDefaults.lint = {
        options: { fix: true, cache: true, quiet: true },
      };
      updateNxJson(tree, nxJson);

      await convertToInferred(tree, { skipFormat: true });

      const defaultOptions = (readNxJson(tree).targetDefaults.lint as any)
        .options;
      const projectOptions = readProjectConfiguration(tree, project.name)
        .targets?.lint?.options;
      expect({ ...defaultOptions, ...projectOptions }).toMatchObject({
        fix: null,
        cache: null,
        quiet: null,
      });
    });

    it.each`
      outputs                                                 | expectedOutputs
      ${['{options.outputFile}']}                             | ${undefined}
      ${['{projectRoot}/other', '{options.outputFile}']}      | ${['{projectRoot}/other', '{options.cwd ?? .}/{options.o ?? options.output-file}']}
      ${['{workspaceRoot}/reports', '!{options.outputFile}']} | ${['{workspaceRoot}/reports', '!{options.cwd ?? .}/{options.o ?? options.output-file}']}
      ${['{options.outputFile}.meta']}                        | ${['{options.cwd ?? .}/{options.o ?? options.output-file}.meta']}
      ${undefined}                                            | ${undefined}
      ${[]}                                                   | ${[]}
    `(
      'should rewrite only a declared report output: $outputs',
      async ({ outputs, expectedOutputs }) => {
        const project = createTestProject(tree, {
          appName: 'core',
          appRoot: 'libs/core',
        });
        project.targets.lint.options.outputFile = 'reports/x.json';
        project.targets.lint.outputs = outputs;
        updateProjectConfiguration(tree, project.name, project);

        await convertToInferred(tree, { skipFormat: true });

        const updatedProject = readProjectConfiguration(tree, project.name);
        expect(updatedProject.targets.lint.outputs).toStrictEqual(
          expectedOutputs
        );
      }
    );

    it.each`
      options                                | configurations                                 | outputs                    | expectedOutputs
      ${{ outputFile: '../reports/x.json' }} | ${undefined}                                   | ${undefined}               | ${[]}
      ${{ outputFile: 'reports/x.json' }}    | ${{ ci: { outputFile: '../reports/x.json' } }} | ${['{projectRoot}/other']} | ${['{projectRoot}/other']}
    `(
      'should leave a report outside the workspace out of the outputs: $options $configurations',
      async ({ options, configurations, outputs, expectedOutputs }) => {
        const project = createTestProject(tree, {
          appName: 'core',
          appRoot: 'libs/core',
        });
        Object.assign(project.targets.lint.options, options);
        project.targets.lint.configurations = configurations;
        project.targets.lint.outputs = outputs;
        updateProjectConfiguration(tree, project.name, project);

        await convertToInferred(tree, { skipFormat: true });

        const updatedProject = readProjectConfiguration(tree, project.name);
        expect(updatedProject.targets.lint.outputs).toStrictEqual(
          expectedOutputs
        );
      }
    );

    it('should add Eslint options found in targetDefaults for the executor to the project.json', async () => {
      // ARRANGE
      const nxJson = readNxJson(tree);
      nxJson.targetDefaults ??= {};
      nxJson.targetDefaults['@nx/eslint:lint'] = {
        options: {
          maxWarnings: 10,
        },
      };
      updateNxJson(tree, nxJson);
      const project = createTestProject(tree);

      // ACT
      await convertToInferred(tree, { skipFormat: true });

      // ASSERT
      // project.json modifications
      const updatedProject = readProjectConfiguration(tree, project.name);
      expect(updatedProject.targets.lint).toMatchInlineSnapshot(`
        {
          "options": {
            "max-warnings": 10,
          },
        }
      `);

      // nx.json modifications
      const nxJsonPlugins = readNxJson(tree).plugins;
      const hasEslintPlugin = nxJsonPlugins.find((plugin) =>
        typeof plugin === 'string'
          ? plugin === '@nx/eslint/plugin'
          : plugin.plugin === '@nx/eslint/plugin'
      );
      expect(hasEslintPlugin).toBeTruthy();
      if (typeof hasEslintPlugin !== 'string') {
        [['targetName', 'lint']].forEach(([targetOptionName, targetName]) => {
          expect(hasEslintPlugin.options[targetOptionName]).toEqual(targetName);
        });
      }
    });

    it.each`
      options                                                       | expectedTarget
      ${{}}                                                         | ${undefined}
      ${{ command: 'echo not-eslint' }}                             | ${undefined}
      ${{ cwd: 'tools', args: ['--fix'], env: { CI: '1' } }}        | ${undefined}
      ${{ cacheLocation: 'cache-dir' }}                             | ${{ options: { 'cache-location': './cache-dir/myapp' } }}
      ${{ cacheLocation: 'cache-dir', command: 'echo not-eslint' }} | ${{ options: { 'cache-location': './cache-dir/myapp' } }}
    `(
      'should keep only the options the executor defined out of $options',
      async ({ options, expectedTarget }) => {
        const project = createTestProject(tree);
        Object.assign(project.targets.lint.options, options);
        updateProjectConfiguration(tree, project.name, project);

        await convertToInferred(tree, { skipFormat: true });

        const updatedProject = readProjectConfiguration(tree, project.name);
        expect(updatedProject.targets.lint).toStrictEqual(expectedTarget);
      }
    );

    it('should drop options the executor did not define from configurations', async () => {
      const project = createTestProject(tree);
      project.targets.lint.configurations = {
        ci: { command: 'echo not-eslint', maxWarnings: 5 },
      };
      updateProjectConfiguration(tree, project.name, project);

      await convertToInferred(tree, { skipFormat: true });

      const updatedProject = readProjectConfiguration(tree, project.name);
      expect(updatedProject.targets.lint.configurations).toStrictEqual({
        ci: { 'max-warnings': 5 },
      });
    });

    it.each`
      options                                             | warnings
      ${{}}                                               | ${[]}
      ${{ command: 'echo not-eslint' }}                   | ${['Removed "command" from the "lint" target of project "myapp". The "@nx/eslint:lint" executor did not define that option, so keeping it would change what the converted target runs.']}
      ${{ command: 'echo not-eslint', cwd: 'elsewhere' }} | ${['Removed "command", "cwd" from the "lint" target of project "myapp". The "@nx/eslint:lint" executor did not define those options, so keeping them would change what the converted target runs.']}
    `(
      'should warn about the options it dropped from $options',
      async ({ options, warnings }) => {
        const project = createTestProject(tree);
        Object.assign(project.targets.lint.options, options);
        updateProjectConfiguration(tree, project.name, project);
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        warn.mockClear();

        await convertToInferred(tree, { skipFormat: true });

        expect(warn.mock.calls.map(([message]) => message)).toEqual(warnings);
      }
    );
  });
});
