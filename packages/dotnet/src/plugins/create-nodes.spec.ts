import { ProjectConfiguration, TargetConfiguration, logger } from '@nx/devkit';
import { mergeTargetConfigurations } from '@nx/devkit/internal';
import { minimatch } from 'minimatch';
import { vi } from 'vitest';
import * as analyzerClient from '../analyzer/analyzer-client';
import {
  createNodes,
  DotNetPluginOptions,
  mergeUserTargetConfigurations,
} from './create-nodes';

vi.mock('../analyzer/analyzer-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../analyzer/analyzer-client')>()),
  analyzeProjects: vi.fn(),
}));

describe('@nx/dotnet - createNodes', () => {
  describe('project tags', () => {
    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each([undefined, { build: { targetName: 'compile' } }])(
      'should preserve analyzer tags with options %j',
      async (options) => {
        vi.spyOn(analyzerClient, 'analyzeProjects').mockResolvedValue({
          nodesByFile: {
            'apps/my-app/MyApp.csproj': {
              name: 'my-app',
              root: 'apps/my-app',
              tags: ['owner:devflow', 'scope:client'],
              targets: {
                build: {
                  executor: 'nx:run-commands',
                  options: { command: 'dotnet build' },
                },
              },
            },
            'libs/untagged/Untagged.csproj': {
              name: 'untagged',
              root: 'libs/untagged',
              targets: {},
            },
          },
          referencesByRoot: {},
        });

        const results = await createNodes[1](
          ['apps/my-app/MyApp.csproj', 'libs/untagged/Untagged.csproj'],
          options,
          {
            workspaceRoot: '/workspace',
            nxJsonConfiguration: {},
          }
        );

        expect(results[0]).toEqual([
          'apps/my-app/MyApp.csproj',
          {
            projects: {
              'apps/my-app': {
                name: 'my-app',
                root: 'apps/my-app',
                tags: ['owner:devflow', 'scope:client'],
                targets: {
                  [options ? 'compile' : 'build']: {
                    executor: 'nx:run-commands',
                    options: { command: 'dotnet build' },
                  },
                },
              },
            },
          },
        ]);
        expect(results[1]).toEqual([
          'libs/untagged/Untagged.csproj',
          {
            projects: {
              'libs/untagged': {
                name: 'untagged',
                root: 'libs/untagged',
                targets: {},
              },
            },
          },
        ]);
      }
    );
  });

  describe('analyzer metadata', () => {
    it.each([undefined, { build: { cache: false } }])(
      'should preserve named target groups and member order with options %j',
      async (options) => {
        const node: ProjectConfiguration = {
          root: 'apps/my-app',
          name: 'my-app',
          targets: {
            build: { command: 'dotnet build' },
            'build:release': {
              command: 'dotnet build --configuration Release',
            },
            test: { command: 'dotnet test' },
            'test--second': { command: 'dotnet test --filter Second' },
            'test--first': { command: 'dotnet test --filter First' },
          },
          metadata: {
            technologies: ['dotnet', 'C#'],
            targetGroups: {
              Build: ['build', 'build:release'],
              Test: ['test', 'test--second', 'test--first'],
            },
          },
        };
        vi.mocked(analyzerClient.analyzeProjects).mockResolvedValue({
          nodesByFile: { 'apps/my-app/MyApp.csproj': node },
          referencesByRoot: {},
        });

        const results = await createNodes[1](
          ['apps/my-app/MyApp.csproj'],
          options,
          { workspaceRoot: '/workspace', nxJsonConfiguration: {} }
        );
        const project = results[0][1].projects['apps/my-app'];

        expect(project.metadata).toEqual(node.metadata);
        expect(Object.keys(project.targets)).toEqual(Object.keys(node.targets));
        expect(project.targets.build).toEqual({
          command: 'dotnet build',
          ...(options?.build ?? {}),
        });
      }
    );

    it('should leave projects without target groups unchanged', async () => {
      const node: ProjectConfiguration = {
        root: 'apps/my-app',
        name: 'my-app',
        targets: { build: { command: 'dotnet build' } },
        metadata: { technologies: ['dotnet', 'C#'] },
      };
      vi.mocked(analyzerClient.analyzeProjects).mockResolvedValue({
        nodesByFile: { 'apps/my-app/MyApp.csproj': node },
        referencesByRoot: {},
      });

      const results = await createNodes[1](
        ['apps/my-app/MyApp.csproj'],
        undefined,
        { workspaceRoot: '/workspace', nxJsonConfiguration: {} }
      );

      expect(results[0][1].projects['apps/my-app']).toEqual(node);
      expect(results[0][1].projects['apps/my-app'].metadata).not.toHaveProperty(
        'targetGroups'
      );
    });
    it('drops a variant whose referenced framework build no other project provides', async () => {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      const variant = (target: string) => ({
        command: 'dotnet build {args.nxArgs}',
        dependsOn: [{ projects: ['lib'], target }],
        metadata: { variantOf: 'build' },
      });
      vi.mocked(analyzerClient.analyzeProjects).mockResolvedValue({
        nodesByFile: {
          'lib/Lib.csproj': {
            root: 'lib',
            name: 'lib',
            targets: {
              'build:net8.0': {
                command: 'dotnet build {args.nxArgs}',
                dependsOn: [],
                metadata: { variantOf: 'build' },
              },
            },
          },
          'app/App.csproj': {
            root: 'app',
            name: 'app',
            targets: {
              'build:net8.0': variant('build:net8.0'),
              'build:net9.0': variant('build:net9.0'),
            },
          },
        },
        referencesByRoot: {},
      });

      const results = await createNodes[1](
        ['lib/Lib.csproj', 'app/App.csproj'],
        undefined,
        { workspaceRoot: '/workspace', nxJsonConfiguration: {} }
      );

      expect(Object.keys(results[1][1].projects['app'].targets)).toEqual([
        'build:net8.0',
      ]);
      warn.mockRestore();
    });

    it('keeps the single command an aggregate carries out of the project graph', async () => {
      const metadata = { description: 'Publish every target framework' };
      vi.mocked(analyzerClient.analyzeProjects).mockResolvedValue({
        nodesByFile: {
          'app/App.csproj': {
            root: 'app',
            name: 'app',
            targets: {
              'publish:net8.0': {
                command: 'dotnet publish {args.nxArgs}',
                metadata: { variantOf: 'publish' },
              },
              publish: {
                executor: 'nx:noop',
                dependsOn: ['publish:net8.0'],
                metadata: {
                  ...metadata,
                  singleCommand: { command: 'dotnet publish' },
                },
              },
            },
          },
        },
        referencesByRoot: {},
      });

      const results = await createNodes[1](['app/App.csproj'], undefined, {
        workspaceRoot: '/workspace',
        nxJsonConfiguration: {},
      });

      expect(results[0][1].projects['app'].targets.publish.metadata).toEqual(
        metadata
      );
    });
  });

  describe('mergeUserTargetConfigurations', () => {
    it.each([
      { command: 'node custom-build.js', options: { args: ['--custom'] } },
      { executor: '@custom/build:run', options: { args: ['--custom'] } },
      { options: { command: 'node custom-build.js', args: ['--custom'] } },
    ])(
      'preserves ordinary custom commands without injecting dotnet arguments: %j',
      (build) => {
        const generated: TargetConfiguration = {
          command: 'dotnet build',
          options: { args: ['--no-restore', '--no-dependencies'] },
        };
        const result = mergeUserTargetConfigurations(
          {
            root: 'single-tfm',
            targets: { build: generated },
          },
          { build }
        );
        expect(result.targets!.build).toEqual(
          mergeTargetConfigurations(build, generated)
        );
      }
    );

    it.each([
      { command: 'node custom-build.js', options: { args: ['--custom'] } },
      { executor: '@custom/build:run', options: { args: ['--custom'] } },
      { options: { args: ['--framework', 'net8.0'], cwd: 'custom' } },
      {
        configurations: {
          production: { args: ['--configuration', 'Production'] },
        },
        defaultConfiguration: 'production',
      },
      { outputs: ['{projectRoot}/custom-output'] },
    ])(
      'preserves the shipped merge contract under explicit opt-out: %j',
      (build) => {
        const generated: TargetConfiguration = {
          command: 'dotnet build',
          options: { args: ['--no-restore', '--no-dependencies'] },
          configurations: { release: { args: ['--configuration', 'Release'] } },
        };
        const result = mergeUserTargetConfigurations(
          {
            root: 'app',
            targets: { build: generated },
          },
          { tfmVariants: false, build }
        );
        expect(result.targets!.build).toEqual(
          mergeTargetConfigurations(build, generated)
        );
      }
    );

    it('should return node unchanged when no options provided', () => {
      const node: ProjectConfiguration = {
        root: 'apps/my-app',
        name: 'my-app',
        targets: {
          build: {
            executor: 'nx:run-commands',
            options: {
              command: 'dotnet build',
            },
          },
        },
      };

      const result = mergeUserTargetConfigurations(node, {});
      expect(result).toEqual(node);
    });

    it('should return node unchanged when no targets exist', () => {
      const node: ProjectConfiguration = {
        root: 'apps/my-app',
        name: 'my-app',
      };

      const result = mergeUserTargetConfigurations(node, {
        build: { targetName: 'compile' },
      });
      expect(result).toEqual(node);
    });

    it('should merge user options into generated target', () => {
      const node: ProjectConfiguration = {
        root: 'apps/my-app',
        name: 'my-app',
        targets: {
          build: {
            executor: 'nx:run-commands',
            options: {
              command: 'dotnet build',
              cwd: 'apps/my-app',
            },
          },
        },
      };

      const options: DotNetPluginOptions = {
        build: {
          options: {
            additionalOption: 'value',
          },
        },
      };

      const result = mergeUserTargetConfigurations(node, options);

      expect(result.targets?.build).toEqual({
        executor: 'nx:run-commands',
        options: {
          command: 'dotnet build',
          cwd: 'apps/my-app',
          additionalOption: 'value',
        },
      });
    });

    it('should merge user configurations into generated target', () => {
      const node: ProjectConfiguration = {
        root: 'apps/my-app',
        name: 'my-app',
        targets: {
          build: {
            executor: 'nx:run-commands',
            options: {
              command: 'dotnet build',
            },
            configurations: {
              debug: {
                configuration: 'Debug',
              },
              release: {
                configuration: 'Release',
              },
            },
          },
        },
      };

      const options: DotNetPluginOptions = {
        build: {
          configurations: {
            production: {
              optimization: true,
            },
          },
        },
      };

      const result = mergeUserTargetConfigurations(node, options);

      expect(result.targets?.build?.configurations).toEqual({
        debug: {
          configuration: 'Debug',
        },
        release: {
          configuration: 'Release',
        },
        production: {
          optimization: true,
        },
      });
    });

    it('should rename target when targetName is specified', () => {
      const node: ProjectConfiguration = {
        root: 'apps/my-app',
        name: 'my-app',
        targets: {
          build: {
            executor: 'nx:run-commands',
            options: {
              command: 'dotnet build',
            },
          },
        },
      };

      const options: DotNetPluginOptions = {
        build: {
          targetName: 'compile',
          options: {
            additionalOption: 'value',
          },
        },
      };

      const result = mergeUserTargetConfigurations(node, options);

      expect(result.targets?.compile).toBeDefined();
      expect(result.targets?.build).toBeUndefined();
      expect(result.targets?.compile?.options).toEqual({
        command: 'dotnet build',
        additionalOption: 'value',
      });
    });

    it('should handle multiple target configurations', () => {
      const node: ProjectConfiguration = {
        root: 'apps/my-app',
        name: 'my-app',
        targets: {
          build: {
            executor: 'nx:run-commands',
            options: {
              command: 'dotnet build',
            },
          },
          test: {
            executor: 'nx:run-commands',
            options: {
              command: 'dotnet test',
            },
          },
        },
      };

      const options: DotNetPluginOptions = {
        build: {
          targetName: 'compile',
        },
        test: {
          targetName: 'unit-test',
          options: {
            logger: 'console',
          },
        },
      };

      const result = mergeUserTargetConfigurations(node, options);

      expect(result.targets?.compile).toBeDefined();
      expect(result.targets?.build).toBeUndefined();
      expect(result.targets?.['unit-test']).toBeDefined();
      expect(result.targets?.test).toBeUndefined();
      expect(result.targets?.['unit-test']?.options).toEqual({
        command: 'dotnet test',
        logger: 'console',
      });
    });

    it('should add dependsOn to target', () => {
      const node: ProjectConfiguration = {
        root: 'apps/my-app',
        name: 'my-app',
        targets: {
          test: {
            executor: 'nx:run-commands',
            options: {
              command: 'dotnet test',
            },
          },
        },
      };

      const options: DotNetPluginOptions = {
        test: {
          dependsOn: ['build'],
        },
      };

      const result = mergeUserTargetConfigurations(node, options);

      expect(result.targets?.test?.dependsOn).toEqual(['build']);
    });

    it('should handle cache configuration', () => {
      const node: ProjectConfiguration = {
        root: 'apps/my-app',
        name: 'my-app',
        targets: {
          build: {
            executor: 'nx:run-commands',
            options: {
              command: 'dotnet build',
            },
          },
        },
      };

      const options: DotNetPluginOptions = {
        build: {
          cache: true,
          inputs: ['{projectRoot}/**/*.cs', '^production'],
          outputs: ['{projectRoot}/bin'],
        },
      };

      const result = mergeUserTargetConfigurations(node, options);

      expect(result.targets?.build?.cache).toBe(true);
      expect(result.targets?.build?.inputs).toEqual([
        '{projectRoot}/**/*.cs',
        '^production',
      ]);
      expect(result.targets?.build?.outputs).toEqual(['{projectRoot}/bin']);
    });

    it('should rename target even when no other config is provided', () => {
      const node: ProjectConfiguration = {
        root: 'apps/my-app',
        name: 'my-app',
        targets: {
          build: {
            executor: 'nx:run-commands',
            options: {
              command: 'dotnet build',
            },
          },
        },
      };

      const options: DotNetPluginOptions = {
        build: {
          targetName: 'compile',
          // No other config, but should still rename
        },
      };

      const result = mergeUserTargetConfigurations(node, options);

      // Target should be renamed even with no other config
      expect(result.targets?.compile).toBeDefined();
      expect(result.targets?.build).toBeUndefined();
      expect(result.targets?.compile).toEqual({
        executor: 'nx:run-commands',
        options: {
          command: 'dotnet build',
        },
      });
    });

    it('should handle all target types', () => {
      const node: ProjectConfiguration = {
        root: 'apps/my-app',
        name: 'my-app',
        targets: {
          build: {
            executor: 'nx:run-commands',
            options: { command: 'dotnet build' },
          },
          test: {
            executor: 'nx:run-commands',
            options: { command: 'dotnet test' },
          },
          clean: {
            executor: 'nx:run-commands',
            options: { command: 'dotnet clean' },
          },
          restore: {
            executor: 'nx:run-commands',
            options: { command: 'dotnet restore' },
          },
          publish: {
            executor: 'nx:run-commands',
            options: { command: 'dotnet publish' },
          },
          pack: {
            executor: 'nx:run-commands',
            options: { command: 'dotnet pack' },
          },
        },
      };

      const options: DotNetPluginOptions = {
        build: { options: { b: 1 } },
        test: { options: { t: 2 } },
        clean: { options: { c: 3 } },
        restore: { options: { r: 4 } },
        publish: { options: { p: 5 } },
        pack: { options: { pk: 6 } },
      };

      const result = mergeUserTargetConfigurations(node, options);

      expect(result.targets?.build?.options).toEqual({
        command: 'dotnet build',
        b: 1,
      });
      expect(result.targets?.test?.options).toEqual({
        command: 'dotnet test',
        t: 2,
      });
      expect(result.targets?.clean?.options).toEqual({
        command: 'dotnet clean',
        c: 3,
      });
      expect(result.targets?.restore?.options).toEqual({
        command: 'dotnet restore',
        r: 4,
      });
      expect(result.targets?.publish?.options).toEqual({
        command: 'dotnet publish',
        p: 5,
      });
      expect(result.targets?.pack?.options).toEqual({
        command: 'dotnet pack',
        pk: 6,
      });
    });

    it('should override existing options when user provides same option', () => {
      const node: ProjectConfiguration = {
        root: 'apps/my-app',
        name: 'my-app',
        targets: {
          build: {
            executor: 'nx:run-commands',
            options: {
              command: 'dotnet build',
              cwd: 'apps/my-app',
            },
          },
        },
      };

      const options: DotNetPluginOptions = {
        build: {
          options: {
            cwd: 'different/path',
          },
        },
      };

      const result = mergeUserTargetConfigurations(node, options);

      expect(result.targets?.build?.options?.cwd).toBe('different/path');
    });

    it('should handle complex nested configurations', () => {
      const node: ProjectConfiguration = {
        root: 'libs/my-lib',
        name: 'my-lib',
        targets: {
          build: {
            executor: 'nx:run-commands',
            options: {
              command: 'dotnet build',
            },
            configurations: {
              debug: {
                configuration: 'Debug',
              },
            },
          },
        },
      };

      const options: DotNetPluginOptions = {
        build: {
          targetName: 'compile',
          options: {
            verbose: true,
          },
          configurations: {
            release: {
              configuration: 'Release',
              optimization: true,
            },
          },
          cache: true,
          inputs: ['default', '^production'],
          outputs: ['{projectRoot}/bin/{configuration}'],
          dependsOn: ['^build'],
        },
      };

      const result = mergeUserTargetConfigurations(node, options);

      expect(result.targets?.compile).toBeDefined();
      expect(result.targets?.build).toBeUndefined();
      expect(result.targets?.compile).toMatchObject({
        executor: 'nx:run-commands',
        options: {
          command: 'dotnet build',
          verbose: true,
        },
        configurations: {
          debug: {
            configuration: 'Debug',
          },
          release: {
            configuration: 'Release',
            optimization: true,
          },
        },
        cache: true,
        inputs: ['default', '^production'],
        outputs: ['{projectRoot}/bin/{configuration}'],
        dependsOn: ['^build'],
      });
    });

    it('should remove disabled targets from configuration', () => {
      const node: ProjectConfiguration = {
        root: 'apps/my-app',
        name: 'my-app',
        targets: {
          build: {
            executor: 'nx:run-commands',
            options: {
              command: 'dotnet build',
            },
          },
          test: {
            executor: 'nx:run-commands',
            options: {
              command: 'dotnet test',
            },
          },
          clean: {
            executor: 'nx:run-commands',
            options: {
              command: 'dotnet clean',
            },
          },
        },
      };

      const options: DotNetPluginOptions = {
        test: false,
        clean: false,
      };

      const result = mergeUserTargetConfigurations(node, options);

      expect(result.targets?.build).toBeDefined();
      expect(result.targets?.test).toBeUndefined();
      expect(result.targets?.clean).toBeUndefined();
    });
  });

  describe('restore target', () => {
    // restore isn't cached and isn't part of the task chain, so running it
    // through Nx buys nothing over `dotnet restore`. It is opt-in.
    const nodeWithRestore = (): ProjectConfiguration => ({
      root: 'apps/my-app',
      name: 'my-app',
      targets: {
        build: {
          executor: 'nx:run-commands',
          options: { command: 'dotnet build' },
        },
        restore: {
          executor: 'nx:run-commands',
          options: { command: 'dotnet restore' },
        },
        watch: {
          executor: 'nx:run-commands',
          dependsOn: ['restore'],
          options: { command: 'dotnet watch' },
        },
      },
    });

    it('should remove the restore target when it is not configured', () => {
      const result = mergeUserTargetConfigurations(nodeWithRestore(), {});

      expect(result.targets?.restore).toBeUndefined();
      expect(result.targets?.build).toBeDefined();
    });

    it('should remove the restore target when the plugin has no options at all', () => {
      const result = mergeUserTargetConfigurations(
        nodeWithRestore(),
        undefined
      );

      expect(result.targets?.restore).toBeUndefined();
    });

    it('should drop the removed restore target from other targets dependsOn', () => {
      const result = mergeUserTargetConfigurations(nodeWithRestore(), {});

      expect(result.targets?.watch?.dependsOn).toEqual([]);
    });

    it('should keep the restore target when opted in with true', () => {
      const result = mergeUserTargetConfigurations(nodeWithRestore(), {
        restore: true,
      });

      expect(result.targets?.restore).toBeDefined();
      expect(result.targets?.watch?.dependsOn).toEqual(['restore']);
    });

    it('should keep the restore target when opted in with a configuration object', () => {
      const result = mergeUserTargetConfigurations(nodeWithRestore(), {
        restore: { options: { args: ['--interactive'] } },
      });

      expect(result.targets?.restore?.options).toEqual({
        command: 'dotnet restore',
        args: ['--interactive'],
      });
    });

    it('should still remove the restore target when explicitly disabled', () => {
      const result = mergeUserTargetConfigurations(nodeWithRestore(), {
        restore: false,
      });

      expect(result.targets?.restore).toBeUndefined();
    });

    it('should keep every other target enabled by default', () => {
      const result = mergeUserTargetConfigurations(nodeWithRestore(), {});

      expect(result.targets?.build).toBeDefined();
      expect(result.targets?.watch).toBeDefined();
    });
  });

  describe('target name extraction', () => {
    it('should extract default target names when not specified', () => {
      const options: DotNetPluginOptions = {
        build: {},
        test: {},
      };

      const buildTargetName =
        (options.build && options.build.targetName) || 'build';
      const testTargetName =
        (options.test && options.test.targetName) || 'test';

      expect(buildTargetName).toBe('build');
      expect(testTargetName).toBe('test');
    });

    it('should extract custom target names when specified', () => {
      const options: DotNetPluginOptions = {
        build: { targetName: 'compile' },
        test: { targetName: 'unit-test' },
      };

      const buildTargetName =
        (options.build && options.build.targetName) || 'build';
      const testTargetName =
        (options.test && options.test.targetName) || 'test';

      expect(buildTargetName).toBe('compile');
      expect(testTargetName).toBe('unit-test');
    });

    it('should handle mixed default and custom names', () => {
      const options: DotNetPluginOptions = {
        build: { targetName: 'compile' },
        test: {},
        clean: { targetName: 'cleanup' },
      };

      const buildTargetName =
        (options.build && options.build.targetName) || 'build';
      const testTargetName =
        (options.test && options.test.targetName) || 'test';
      const cleanTargetName =
        (options.clean && options.clean.targetName) || 'clean';

      expect(buildTargetName).toBe('compile');
      expect(testTargetName).toBe('test');
      expect(cleanTargetName).toBe('cleanup');
    });
  });

  describe('config file glob', () => {
    const [glob] = createNodes;
    const matches = (path: string) => minimatch(path, glob);

    it.each([
      'apps/api/Api.csproj',
      'libs/core/Core.fsproj',
      'Directory.Build.props',
      'apps/Directory.Packages.props',
      'Directory.Build.rsp',
      'build/Common.Build.props',
      'eng/Versions.targets',
      'global.json',
      'nuget.config',
      'NuGet.Config',
      '.editorconfig',
      'apps/api/.editorconfig',
    ])('should match %s', (path) => {
      expect(matches(path)).toBe(true);
    });

    it.each([
      'package.json',
      'apps/api/appsettings.json',
      'apps/api/Program.cs',
      'libs/core/Library.fs',
      'apps/legacy/Module.vb',
      'apps/api/Resources.resx',
    ])('should not match %s', (path) => {
      expect(matches(path)).toBe(false);
    });
  });

  describe('atomized test targets', () => {
    /** A project as the analyzer returns it once test splitting is on. */
    const atomizedNode = (): ProjectConfiguration => ({
      root: 'apps/it',
      name: 'it',
      targets: {
        build: { command: 'dotnet build' },
        test: { command: 'dotnet test' },
        'test-ci': {
          executor: 'nx:noop',
          metadata: { nonAtomizedTarget: 'test' },
        },
        'test-ci--Acme.LoginTests': { command: 'dotnet test' },
        'test-ci--Acme.CheckoutTests': { command: 'dotnet test' },
      },
      metadata: {
        targetGroups: {
          'TEST (CI)': [
            'test-ci',
            'test-ci--Acme.LoginTests',
            'test-ci--Acme.CheckoutTests',
          ],
        },
      },
    });

    it('should not merge ci options onto the test target', () => {
      // These configure how the analyzer generates targets; they are not target
      // configuration and would be junk properties on the emitted target.
      const result = mergeUserTargetConfigurations(atomizedNode(), {
        test: {
          ciTargetName: 'test-ci',
          ciGroupName: 'TEST (CI)',
          ciSplitBy: 'method',
        },
      });

      expect(result.targets['test']).toEqual({ command: 'dotnet test' });
      expect(result.targets['test']).not.toHaveProperty('ciTargetName');
      expect(result.targets['test']).not.toHaveProperty('ciGroupName');
      expect(result.targets['test']).not.toHaveProperty('ciSplitBy');
    });

    it('should still merge real target configuration alongside ci options', () => {
      const result = mergeUserTargetConfigurations(atomizedNode(), {
        test: { ciTargetName: 'test-ci', inputs: ['default'] },
      });

      expect(result.targets['test'].inputs).toEqual(['default']);
      expect(result.targets['test']).not.toHaveProperty('ciTargetName');
    });

    it('should leave atomized targets alone when the test target is enabled', () => {
      const result = mergeUserTargetConfigurations(atomizedNode(), {
        test: { ciTargetName: 'test-ci' },
      });

      expect(Object.keys(result.targets).sort()).toEqual([
        'build',
        'test',
        'test-ci',
        'test-ci--Acme.CheckoutTests',
        'test-ci--Acme.LoginTests',
      ]);
    });

    it('should remove atomized targets when the test target is disabled', () => {
      // Otherwise the parent and its leaves survive pointing at a target that
      // no longer exists.
      const result = mergeUserTargetConfigurations(atomizedNode(), {
        test: false,
      });

      expect(Object.keys(result.targets)).toEqual(['build']);
    });

    it('should drop the now-empty target group when the test target is disabled', () => {
      const result = mergeUserTargetConfigurations(atomizedNode(), {
        test: false,
      });

      expect(result.metadata?.targetGroups).toEqual({});
    });

    it('should not disturb unrelated target groups when disabling', () => {
      const node = atomizedNode();
      node.targets['lint'] = { command: 'dotnet format' };
      node.metadata!.targetGroups!['LINT'] = ['lint'];

      const result = mergeUserTargetConfigurations(node, { test: false });

      expect(result.metadata?.targetGroups).toEqual({ LINT: ['lint'] });
      expect(result.targets).toHaveProperty('lint');
    });

    it('should leave a project without atomized targets untouched', () => {
      const node: ProjectConfiguration = {
        root: 'libs/core',
        name: 'core',
        targets: { build: { command: 'dotnet build' }, test: {} },
      };

      const result = mergeUserTargetConfigurations(node, { test: false });

      expect(Object.keys(result.targets)).toEqual(['build']);
      expect(result.metadata).toBeUndefined();
    });
  });
});
