import {
  ProjectConfiguration,
  ProjectGraph,
  TargetConfiguration,
  getOutputsForTargetAndConfiguration,
  logger,
} from '@nx/devkit';
import { createTaskGraph } from '@nx/devkit/internal-testing-utils';
import {
  interpolateArgsIntoCommand,
  normalizeRunCommandsArgs,
} from '@nx/devkit/internal';
import {
  DotNetPluginOptions,
  mergeUserTargetConfigurations,
  removeVariantsWithMissingReferences,
} from './create-nodes';

const leafName = (tfm: string, configuration: string) =>
  configuration === 'debug' ? `build:${tfm}` : `build:${tfm}:${configuration}`;

function project(): ProjectConfiguration {
  const leaf = (tfm: string, configuration: string): TargetConfiguration => ({
    executor: 'nx:run-commands',
    command: 'dotnet build {args.nxArgs}',
    options: {
      cwd: '{projectRoot}',
      forwardAllArgs: false,
      args: [
        '--no-restore',
        '--framework',
        tfm,
        '--configuration',
        configuration,
      ],
      nxArgs: `--no-restore --framework ${tfm} --configuration ${configuration}`,
      nxOutputs: {
        output0: `Debug/app/bin/${configuration}/${tfm}/**/*`,
        exclude1: `Debug/app/bin/${configuration}/${tfm}/**/publish/**/*`,
      },
    },
    outputs: ['{options.nxOutputs.output0}', '!{options.nxOutputs.exclude1}'],
    cache: true,
    parallelism: false,
    inputs: ['default'],
    metadata: { variantOf: 'build', targetFramework: tfm, configuration },
  });
  const leaves = Object.fromEntries(
    ['net10.0', 'netstandard2.1'].flatMap((tfm) =>
      ['debug', 'release'].map((configuration) => [
        leafName(tfm, configuration),
        leaf(tfm, configuration),
      ])
    )
  );
  return {
    name: 'app',
    root: 'Debug/app',
    metadata: {
      targetGroups: {
        Build: ['build', ...Object.keys(leaves)],
        Test: ['test'],
      },
    },
    targets: {
      build: {
        executor: 'nx:run-commands',
        command: 'dotnet build',
        options: { cwd: '{projectRoot}', args: ['--no-restore'] },
        configurations: {
          debug: { args: ['--no-restore', '--configuration', 'Debug'] },
          release: { args: ['--no-restore', '--configuration', 'Release'] },
        },
        dependsOn: ['^build'],
        cache: true,
        outputs: ['{projectRoot}/bin'],
      },
      ...leaves,
      test: { command: 'dotnet test' },
    },
  };
}

function expectSkipped(merge: () => ProjectConfiguration, message: RegExp) {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  try {
    const result = merge();
    const skipped = warn.mock.calls
      .map(([text]) => /Skipping '([^']+)'/.exec(String(text))?.[1])
      .filter(Boolean);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(message));
    expect(skipped.length).toBeGreaterThan(0);
    for (const name of skipped) {
      expect(result.targets![name!]).toBeUndefined();
    }
    expect(result.targets!.build.command).toBe('dotnet build');
  } finally {
    warn.mockRestore();
  }
}

describe('TFM variant integration with Nx', () => {
  it.each([undefined, 'debug', 'release'])(
    'schedules the all-framework build alone and each leaf as itself whatever the CLI configuration (%s)',
    (configuration) => {
      const data = mergeUserTargetConfigurations(project(), {});
      const graph: ProjectGraph = {
        nodes: { app: { name: 'app', type: 'lib', data } },
        dependencies: { app: [] },
      };
      const base = createTaskGraph(
        graph,
        {},
        ['app'],
        ['build'],
        configuration,
        {}
      );
      expect(Object.keys(base.tasks)).toEqual([
        configuration ? `app:build:${configuration}` : 'app:build',
      ]);
      for (const tfm of ['net10.0', 'netstandard2.1']) {
        for (const leafConfiguration of ['debug', 'release']) {
          const name = leafName(tfm, leafConfiguration);
          const tasks = createTaskGraph(
            graph,
            {},
            ['app'],
            [name],
            configuration,
            {}
          );
          expect(Object.keys(tasks.tasks)).toEqual([`app:${name}`]);
          expect(tasks.tasks[`app:${name}`].outputs).toEqual([
            `Debug/app/bin/${leafConfiguration}/${tfm}/**/*`,
            `!Debug/app/bin/${leafConfiguration}/${tfm}/**/publish/**/*`,
          ]);
        }
      }
    }
  );

  it('preserves required arguments and user args through actual command interpolation', () => {
    const result = mergeUserTargetConfigurations(project(), {
      build: {
        options: { args: ['--verbosity', 'quiet'], color: true },
        configurations: {
          release: { args: '--nologo' },
        },
      },
    });
    const leaf = result.targets!['build:net10.0:release'];
    expect(result.targets!['build:net10.0'].options.nxArgs).not.toContain(
      '--nologo'
    );
    const command = interpolateArgsIntoCommand(
      leaf.command!,
      normalizeRunCommandsArgs({ ...leaf.options, __unparsed__: [] }),
      false
    );
    expect(command).toBe(
      'dotnet build --no-restore --framework net10.0 --configuration release --verbosity quiet --nologo'
    );
    expect(command).not.toContain('nxOutputs');
    expect(leaf.options.color).toBe(true);
    expect(result.targets!.build.options.args).toEqual([
      '--verbosity',
      'quiet',
    ]);
  });

  it.each([
    '--framework net8.0',
    '-f:net8.0',
    '--configuration=Debug',
    '-c Release',
    '--runtime osx-arm64',
    '-r=win-x64',
    '-p:TargetFramework=net8.0',
    '/property:Other=value;Configuration=Debug',
    '--output another',
    '--arch arm64',
    '-p:TargetFrameworks=net8.0',
    '-p:AppendTargetFrameworkToOutputPath=false',
    '@override.rsp',
    '--nxArgs=--no-restore',
    '--nx-args=--no-restore',
    '--nx--args=--no-restore',
    '"--nxArgs"=--no-restore',
    '--nxOutputs.output0=somewhere',
    '--nx-outputs=somewhere',
    '--forwardAllArgs',
    '--forward-all-args',
    '-p:EnableExtra=true',
    '--property:Optimize=true',
    '"--property" "EnableExtra=true"',
    '--p:EnableExtra=true',
  ])('skips variants for contradictory user arguments: %s', (args) => {
    expectSkipped(
      () =>
        mergeUserTargetConfigurations(project(), {
          build: { options: { args } },
        }),
      /Cannot override/
    );
  });

  it('skips variants for properties that could reintroduce an excluded conditional source', () => {
    const data = project();
    data.targets!['build:net10.0'].inputs = [
      'default',
      '!{projectRoot}/Conditional.cs',
    ];
    expectSkipped(
      () =>
        mergeUserTargetConfigurations(data, {
          build: { options: { args: ['-p:EnableExtra=true'] } },
        }),
      /Only --verbosity/
    );
    expectSkipped(
      () =>
        mergeUserTargetConfigurations(data, {
          build: { options: { property: 'EnableExtra=true' } },
        }),
      /Only --verbosity/
    );
  });

  it('keeps user execution options, additional CLI options, inputs, and non-build prerequisites', () => {
    const result = mergeUserTargetConfigurations(project(), {
      build: {
        options: { verbosity: 'quiet', color: true },
        inputs: ['{workspaceRoot}/custom-input.txt'],
        dependsOn: ['codegen', '^build'],
      },
    });
    const leaf = result.targets!['build:net10.0'];
    expect(leaf.options.nxArgs).toContain('--verbosity=quiet');
    expect(leaf.options.color).toBe(true);
    expect(leaf.inputs).toEqual([
      'default',
      '{workspaceRoot}/custom-input.txt',
    ]);
    expect(leaf.dependsOn).toEqual(['codegen']);
    expect(leaf.parallelism).toBe(false);
  });

  it.each([
    '--self-contained true',
    '--no-self-contained',
    '--use-current-runtime',
    '--ucr',
    '--version-suffix custom',
    '--unknown-switch',
  ])('skips variants for non-logging SDK or unknown arguments: %s', (args) => {
    expectSkipped(
      () =>
        mergeUserTargetConfigurations(project(), {
          build: { options: { args } },
        }),
      /Only --verbosity/
    );
  });

  it.each([{ env: { EnableExtra: 'true' } }, { envFile: 'conditional.env' }])(
    'skips variants for target environments that were not evaluated: %j',
    (options) => {
      expectSkipped(
        () => mergeUserTargetConfigurations(project(), { build: { options } }),
        /target environment/
      );
    }
  );

  it.each([{ parallelism: true }, { outputs: ['{projectRoot}/bin'] }])(
    'skips variants for unsafe ownership overrides %j',
    (build) => {
      expectSkipped(
        () => mergeUserTargetConfigurations(project(), { build }),
        /execution\/cache safety/
      );
    }
  );

  it('passes the user parallelism to variants the analyzer left parallel', () => {
    const data = project();
    delete data.targets!['build:net10.0'].parallelism;
    const result = mergeUserTargetConfigurations(data, {
      build: { parallelism: false },
    });
    expect(result.targets!['build:net10.0'].parallelism).toBe(false);
  });

  it('does not re-enable caching disabled for evaluated safety reasons', () => {
    const data = project();
    data.targets!['build:net10.0'].cache = false;
    expectSkipped(
      () => mergeUserTargetConfigurations(data, { build: { cache: true } }),
      /execution\/cache safety/
    );
  });

  it('skips variants for hidden unparsed executor arguments', () => {
    expectSkipped(
      () =>
        mergeUserTargetConfigurations(project(), {
          build: { options: { __unparsed__: ['--nxArgs=--no-restore'] } },
        }),
      /Cannot override/
    );
  });

  it('leaves a base defaultConfiguration off the leaves, which carry none', () => {
    const data = mergeUserTargetConfigurations(project(), {
      build: { defaultConfiguration: 'release' },
    });
    expect(data.targets!.build.defaultConfiguration).toBe('release');
    expect(data.targets!['build:net10.0'].defaultConfiguration).toBeUndefined();
    expect(data.targets!['build:net10.0'].configurations).toBeUndefined();
  });

  it('layers base test config onto test leaves, keeping their framework arguments and the user prerequisites', () => {
    const node = project();
    node.targets!['test:net10.0:release'] = {
      executor: 'nx:run-commands',
      command: 'dotnet test',
      options: {
        cwd: '{projectRoot}',
        args: [
          '--no-build',
          '--framework',
          'net10.0',
          '--configuration',
          'Release',
        ],
      },
      dependsOn: ['build:net10.0:release'],
      outputs: ['{projectRoot}/TestResults/net10.0/release'],
      metadata: {
        variantOf: 'test',
        targetFramework: 'net10.0',
        configuration: 'release',
      },
    };

    const result = mergeUserTargetConfigurations(node, {
      test: {
        options: { args: ['--filter', 'Category=Unit'] },
        configurations: {
          release: { args: ['--blame'] },
          debug: { args: ['--debug-only'] },
        },
        dependsOn: ['lint'],
        outputs: ['{projectRoot}/elsewhere'],
      },
    });

    const leaf = result.targets!['test:net10.0:release'];
    expect(leaf.options.args).toEqual([
      '--no-build',
      '--framework',
      'net10.0',
      '--configuration',
      'Release',
      '--filter Category=Unit',
      '--blame',
    ]);
    expect(leaf.configurations).toBeUndefined();
    expect(leaf.dependsOn).toEqual(['build:net10.0:release', 'lint']);
    expect(leaf.outputs).toEqual(['{projectRoot}/TestResults/net10.0/release']);
    expect(result.targets!.test.dependsOn).toEqual(['lint']);

    result.targets!.lint = { executor: 'nx:noop' };
    const graph: ProjectGraph = {
      nodes: { app: { name: 'app', type: 'lib', data: result } },
      dependencies: { app: [] },
    };
    const tasks = createTaskGraph(
      graph,
      {},
      ['app'],
      ['test:net10.0:release'],
      undefined,
      {}
    );
    expect(
      tasks.dependencies['app:test:net10.0:release']
        .map((dependency) => dependency.id)
        .sort()
    ).toEqual(['app:build:net10.0:release', 'app:lint']);
  });

  it.each([
    { options: { args: ['--logger', 'trx', '--results-directory', 'custom'] } },
    { options: { args: '--results-directory=custom' } },
    { options: { args: ['--framework', 'net8.0'] } },
    { options: { args: '-f net8.0' } },
    { options: { args: ['-c', 'Debug'] } },
    { configurations: { release: { args: ['--configuration', 'Debug'] } } },
  ])(
    'skips test leaves whose own framework, configuration or results directory the user args repeat: %j',
    (test) => {
      const node = project();
      node.targets!['test:net10.0:release'] = {
        executor: 'nx:run-commands',
        command: 'dotnet test',
        options: {
          cwd: '{projectRoot}',
          args: [
            '--no-build',
            '--no-restore',
            '--framework',
            'net10.0',
            '--configuration',
            'Release',
            '--results-directory',
            './TestResults/net10.0/release',
          ],
        },
        dependsOn: ['build:net10.0:release'],
        metadata: {
          variantOf: 'test',
          targetFramework: 'net10.0',
          configuration: 'release',
        },
      };
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const result = mergeUserTargetConfigurations(node, { test });
        expect(result.targets!['test:net10.0:release']).toBeUndefined();
        expect(result.targets!.test).toBeDefined();
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(
            /Cannot pass .* to \.NET variant 'test:net10\.0:release'/
          )
        );
      } finally {
        warn.mockRestore();
      }
    }
  );

  it.each([
    { command: 'dotnet test --settings integration.runsettings' },
    { options: { command: 'dotnet test --settings integration.runsettings' } },
    { configurations: { release: { commands: ['dotnet test', 'echo done'] } } },
    { executor: 'nx:noop' },
  ])(
    'skips test leaves instead of dropping a custom test command: %j',
    (test) => {
      const node = project();
      node.targets!['test:net10.0:release'] = {
        executor: 'nx:run-commands',
        command: 'dotnet test',
        options: { cwd: '{projectRoot}', args: ['--framework', 'net10.0'] },
        dependsOn: ['build:net10.0:release'],
        metadata: {
          variantOf: 'test',
          targetFramework: 'net10.0',
          configuration: 'release',
        },
      };
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const result = mergeUserTargetConfigurations(node, { test });
        expect(result.targets!['test:net10.0:release']).toBeUndefined();
        expect(result.targets!.test).toBeDefined();
        expect(warn).toHaveBeenCalledWith(
          expect.stringMatching(
            /Cannot replace the command or executor of \.NET variant 'test:net10\.0:release'/
          )
        );
      } finally {
        warn.mockRestore();
      }
    }
  );

  describe('test leaf execution options', () => {
    const withTestLeaf = () => {
      const node = project();
      node.targets!['test:net10.0:release'] = {
        executor: 'nx:run-commands',
        command: 'dotnet test',
        options: {
          cwd: '{projectRoot}',
          args: [
            '--no-build',
            '--framework',
            'net10.0',
            '--results-directory',
            './TestResults/net10.0/release',
          ],
        },
        dependsOn: ['build:net10.0:release'],
        metadata: {
          variantOf: 'test',
          targetFramework: 'net10.0',
          configuration: 'release',
        },
      };
      return node;
    };

    it.each([
      { options: { forwardAllArgs: false } },
      { configurations: { release: { forwardAllArgs: false } } },
      { options: { cwd: 'tests' } },
    ])(
      'skips test leaves whose pinned arguments the user config would not deliver: %j',
      (test) => {
        const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
        try {
          const result = mergeUserTargetConfigurations(withTestLeaf(), {
            test,
          });
          expect(result.targets!['test:net10.0:release']).toBeUndefined();
          expect(result.targets!.test).toBeDefined();
          expect(warn).toHaveBeenCalledWith(
            expect.stringMatching(
              /Cannot change how \.NET variant 'test:net10\.0:release' receives its arguments/
            )
          );
        } finally {
          warn.mockRestore();
        }
      }
    );

    it('keeps test leaves when the user config forwards arguments from the same directory', () => {
      const result = mergeUserTargetConfigurations(withTestLeaf(), {
        test: { options: { forwardAllArgs: true, cwd: '{projectRoot}' } },
      });
      const leaf = result.targets!['test:net10.0:release'];
      const command = interpolateArgsIntoCommand(
        leaf.command!,
        normalizeRunCommandsArgs({ ...leaf.options, __unparsed__: [] }),
        leaf.options.forwardAllArgs ?? true
      );
      expect(command).toBe(
        'dotnet test --no-build --framework net10.0 --results-directory ./TestResults/net10.0/release'
      );
    });
  });

  it('removes disabled variants and keeps independent target groups', () => {
    const result = mergeUserTargetConfigurations(project(), { build: false });
    expect(Object.keys(result.targets!)).toEqual(['test']);
    expect(result.metadata!.targetGroups).toEqual({
      Build: [],
      Test: ['test'],
    });
  });

  describe('publish aggregate', () => {
    const publishName = (target: string, tfm: string, configuration: string) =>
      configuration === 'release'
        ? `${target}:${tfm}`
        : `${target}:${tfm}:${configuration}`;

    function withPublish(target = 'publish'): ProjectConfiguration {
      const node = project();
      for (const tfm of ['net10.0', 'netstandard2.1']) {
        for (const configuration of ['debug', 'release']) {
          node.targets![publishName(target, tfm, configuration)] = {
            executor: 'nx:run-commands',
            command: 'dotnet publish {args.nxArgs}',
            options: {
              cwd: '{projectRoot}',
              forwardAllArgs: false,
              nxArgs: `--no-build --framework ${tfm} --configuration ${configuration}`,
              nxOutputs: {
                output0: `Debug/app/bin/${configuration}/${tfm}/publish`,
              },
            },
            outputs: ['{options.nxOutputs.output0}'],
            dependsOn: [leafName(tfm, configuration)],
            cache: true,
            metadata: {
              variantOf: target,
              targetFramework: tfm,
              configuration,
            },
          };
          node.targets![
            `test:${tfm}${configuration === 'release' ? ':release' : ''}`
          ] = {
            command: 'dotnet test',
            options: {
              cwd: '{projectRoot}',
              args: [
                '--no-build',
                '--framework',
                tfm,
                '--configuration',
                configuration,
              ],
            },
            dependsOn: [leafName(tfm, configuration)],
            cache: true,
            metadata: {
              variantOf: 'test',
              targetFramework: tfm,
              configuration,
            },
          };
        }
      }
      node.targets![target] = {
        executor: 'nx:noop',
        cache: false,
        dependsOn: [`${target}:net10.0`, `${target}:netstandard2.1`],
        outputs: [],
        metadata: {
          singleCommand: {
            command: 'dotnet publish',
            options: {
              cwd: '{projectRoot}',
              args: ['--no-build', '--configuration', 'Release'],
            },
            dependsOn: ['build:release'],
            cache: true,
          },
        },
      };
      return node;
    }

    function merge(options: DotNetPluginOptions, target?: string) {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      try {
        const result = mergeUserTargetConfigurations(
          withPublish(target),
          options
        );
        return {
          result,
          warnings: warn.mock.calls.map(([text]) => String(text)),
        };
      } finally {
        warn.mockRestore();
      }
    }

    it('keeps the aggregate when every framework publish accepts the user config', () => {
      const { result, warnings } = merge({
        publish: { options: { args: ['--verbosity', 'minimal'] } },
      });

      expect(warnings).toEqual([]);
      expect(result.targets!.publish.dependsOn).toEqual([
        'publish:net10.0',
        'publish:netstandard2.1',
      ]);
      expect(result.targets!['publish:net10.0'].options.nxArgs).toContain(
        '--verbosity minimal'
      );
      expect(
        result.targets!.publish.metadata!.singleCommand.options.args
      ).toEqual(['--verbosity', 'minimal']);
    });

    it('runs the user config as the single publish when it rejects the framework publishes', () => {
      const { result, warnings } = merge({
        publish: { options: { args: ['--framework', 'net10.0'] } },
      });

      expect(result.targets!['publish:net10.0']).toBeUndefined();
      expect(result.targets!.publish).toEqual(
        expect.objectContaining({
          command: 'dotnet publish',
          dependsOn: ['build:release'],
          options: { cwd: '{projectRoot}', args: ['--framework', 'net10.0'] },
        })
      );
      expect(warnings).toContainEqual(
        expect.stringMatching(
          /Running 'publish' as a single command .*'publish' still applies your configuration/
        )
      );
      expect(warnings.join('\n')).not.toMatch(/Also removed/);
    });

    it('runs a renamed aggregate as the single publish with the user config', () => {
      const { result } = merge(
        {
          publish: {
            targetName: 'dist',
            options: { args: ['--self-contained'] },
          },
        },
        'dist'
      );

      expect(result.targets!['dist:net10.0']).toBeUndefined();
      expect(result.targets!.dist.command).toBe('dotnet publish');
      expect(result.targets!.dist.options.args).toEqual(['--self-contained']);
      expect(result.targets!.publish).toBeUndefined();
    });

    it('keeps the aggregate when only framework publishes it does not run are rejected', () => {
      const { result, warnings } = merge({
        publish: {
          configurations: { debug: { args: ['-p:PublishSingleFile=true'] } },
        },
      });

      expect(result.targets!['publish:net10.0:debug']).toBeUndefined();
      expect(warnings.join('\n')).not.toMatch(/still applies/);
      expect(warnings).toContainEqual(
        expect.stringMatching(/^Skipped .*tfmVariants: false/)
      );
      expect(result.targets!.publish.dependsOn).toEqual([
        'publish:net10.0',
        'publish:netstandard2.1',
      ]);
    });

    it('applies the publish config to the single publish a rejected build config restores', () => {
      const { result } = merge({
        build: {
          configurations: {
            release: { args: ['-p:ContinuousIntegrationBuild=true'] },
          },
        },
        publish: { options: { args: ['--verbosity', 'minimal'] } },
      });

      expect(result.targets!['publish:net10.0']).toBeUndefined();
      expect(result.targets!['publish:netstandard2.1']).toBeUndefined();
      expect(result.targets!.publish.command).toBe('dotnet publish');
      expect(result.targets!.publish.options.args).toEqual([
        '--verbosity',
        'minimal',
      ]);
    });

    it('removes the test and publish targets that would run without a build the user config rejects', () => {
      const { result, warnings } = merge({
        build: {
          configurations: {
            release: { args: ['-p:ContinuousIntegrationBuild=true'] },
          },
        },
      });

      for (const name of [
        'build:net10.0:release',
        'test:net10.0:release',
        'publish:net10.0',
      ]) {
        expect(result.targets![name]).toBeUndefined();
      }
      expect(result.targets!.publish.command).toBe('dotnet publish');
      expect(result.targets!.publish.dependsOn).toEqual(['build:release']);
      expect(result.targets!['test:net10.0'].dependsOn).toEqual([
        'build:net10.0',
      ]);
      expect(result.targets!['publish:net10.0:debug'].dependsOn).toEqual([
        'build:net10.0',
      ]);
      expect(result.targets!.build.command).toBe('dotnet build');
      const summary = warnings.find((text) => text.startsWith('Skipped '));
      for (const name of [
        "'test:net10.0:release'",
        "Running 'publish' as a single command",
        "'build' still applies",
      ]) {
        expect(summary).toContain(name);
      }
    });
  });

  it('resolves Release outputs without rewriting a project directory called Debug', () => {
    const data = project();
    const outputs = getOutputsForTargetAndConfiguration(
      { project: 'app', target: 'build:net10.0:release' },
      {},
      { name: 'app', type: 'lib', data }
    );
    expect(outputs[0]).toBe('Debug/app/bin/release/net10.0/**/*');
  });

  it('removes a variant whose reference build is gone, with what runs it', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const variant = (dependsOn: TargetConfiguration['dependsOn']) => ({
      command: 'dotnet build {args.nxArgs}',
      dependsOn,
      metadata: { variantOf: 'build' },
    });
    const lib: ProjectConfiguration = {
      name: 'lib',
      root: 'lib',
      targets: { 'build:net8.0': variant([]) },
    };
    const app: ProjectConfiguration = {
      name: 'app',
      root: 'app',
      targets: {
        'build:net8.0': variant([
          { projects: ['lib'], target: 'build:net8.0' },
        ]),
        'build:net9.0': variant([
          { projects: ['lib'], target: 'build:net9.0' },
        ]),
        'publish:net9.0:debug': {
          command: 'dotnet publish',
          dependsOn: ['build:net9.0'],
          metadata: { variantOf: 'publish' },
        },
      },
      metadata: {
        targetGroups: { Build: ['build:net8.0', 'build:net9.0'] },
      },
    };

    removeVariantsWithMissingReferences(
      [lib, app],
      structuredClone([lib, app])
    );

    expect(Object.keys(app.targets!)).toEqual(['build:net8.0']);
    expect(app.metadata!.targetGroups).toEqual({ Build: ['build:net8.0'] });
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("'lib:build:net9.0' does not exist")
    );
    warn.mockRestore();
  });

  it('runs an aggregate as its single command when a reference build it needs is gone', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const singleCommand = {
      command: 'dotnet publish',
      options: { args: ['--framework', 'net9.0'] },
      dependsOn: ['build:release'],
    };
    const lib: ProjectConfiguration = { name: 'lib', root: 'lib', targets: {} };
    const app: ProjectConfiguration = {
      name: 'app',
      root: 'app',
      targets: {
        'build:net9.0:release': {
          command: 'dotnet build {args.nxArgs}',
          dependsOn: [{ projects: ['lib'], target: 'build:net9.0:release' }],
          metadata: { variantOf: 'build' },
        },
        'publish:net9.0': {
          command: 'dotnet publish {args.nxArgs}',
          dependsOn: ['build:net9.0:release'],
          metadata: { variantOf: 'publish' },
        },
        publish: {
          executor: 'nx:noop',
          dependsOn: ['publish:net9.0'],
          metadata: { singleCommand },
        },
      },
    };

    try {
      removeVariantsWithMissingReferences(
        [lib, app],
        structuredClone([lib, app])
      );

      expect(app.targets).toEqual({ publish: singleCommand });
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining(
          "Also removed 'publish:net9.0' because each runs it. Running 'publish' as a single command"
        )
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('propagates a removal up a chain listed consumer first', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const chain: ProjectConfiguration[] = ['a', 'b', 'c', 'd'].map(
      (name, index, names) => ({
        name,
        root: name,
        targets: {
          build: { command: 'dotnet build' },
          'build:net8.0': {
            command: 'dotnet build {args.nxArgs}',
            dependsOn: [
              {
                projects: [names[index + 1] ?? 'tail'],
                target: 'build:net8.0',
              },
            ],
            metadata: { variantOf: 'build' },
          },
        },
      })
    );
    const tail: ProjectConfiguration = {
      name: 'tail',
      root: 'tail',
      targets: { build: { command: 'dotnet build' } },
    };

    removeVariantsWithMissingReferences(
      [...chain, tail],
      structuredClone([...chain, tail])
    );

    for (const node of chain) {
      expect(Object.keys(node.targets!)).toEqual(['build']);
    }
    expect(warn).toHaveBeenCalledTimes(4);
    warn.mockRestore();
  });

  it('keeps variants whose user prerequisites name targets from other sources', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const analyzed: ProjectConfiguration[] = [
      { name: 'api-spec', root: 'api-spec', targets: {} },
      { ...project(), name: 'app', root: 'app' },
    ];
    const merged = analyzed.map((node) =>
      mergeUserTargetConfigurations(structuredClone(node), {
        build: {
          dependsOn: ['^build', { projects: ['api-spec'], target: 'generate' }],
        },
      })
    );

    removeVariantsWithMissingReferences(merged, analyzed);

    expect(merged[1].targets!['build:net10.0'].dependsOn).toContainEqual({
      projects: ['api-spec'],
      target: 'generate',
    });
    expect(Object.keys(merged[1].targets!)).toEqual(
      Object.keys(analyzed[1].targets!)
    );
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
