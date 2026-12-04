import {
  DependencyType,
  ProjectGraph,
  ProjectGraphProjectNode,
} from '../config/project-graph';
import {
  ProjectConfiguration,
  TargetConfiguration,
} from '../config/workspace-json-project-json';
import {
  createTaskGraph,
  createTaskGraphWithDependencyOverrides,
  filterDummyTasks,
  getNonDummyDeps,
  filterTaskGraphToSelection,
} from './create-task-graph';
import { pruneToSelectedTasks } from './utils';
import { findCycle } from './task-graph-utils';
import { output } from '../utils/output';
import type { MockInstance } from 'vitest';

describe('createTaskGraph', () => {
  let projectGraph: ProjectGraph;

  beforeEach(() => {
    projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              precompile: {
                executor: 'nx:run-commands',
              },
              precompile2: {
                executor: 'nx:run-commands',
              },
              compile: {
                executor: 'nx:run-commands',
                dependsOn: [
                  {
                    dependencies: true,
                    target: 'compile',
                  },
                  {
                    target: 'precompile',
                  },
                  {
                    projects: 'app1',
                    target: 'precompile2',
                  },
                ],
              },
              test: {
                executor: 'nx:run-commands',
              },
              serve: {
                continuous: true,
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib1: {
          name: 'lib1',
          type: 'lib',
          data: {
            root: 'lib1-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
              },
              test: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [{ source: 'app1', target: 'lib1', type: 'static' }],
        lib1: [],
      },
    };
  });

  it('should return an empty task for an empty project graph', () => {
    const tasks = createTaskGraph(
      { nodes: {}, dependencies: {} },
      {},
      [],
      ['test'],
      'development',
      {}
    );

    expect(tasks).toEqual({
      roots: [],
      tasks: {},
      dependencies: {},
      continuousDependencies: {},
    });
  });

  it('should return a task per project with the given target', () => {
    const oneTask = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['test'],
      'development',
      {
        a: 123,
      }
    );
    expect(oneTask).toEqual({
      roots: ['app1:test'],
      tasks: {
        'app1:test': {
          id: 'app1:test',
          target: {
            project: 'app1',
            target: 'test',
          },
          outputs: [],
          overrides: { a: 123 },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app1:test': [],
      },
      continuousDependencies: {
        'app1:test': [],
      },
    });

    const twoTasks = createTaskGraph(
      projectGraph,
      {},
      ['app1', 'lib1'],
      ['test'],
      'development',
      {
        a: 123,
      }
    );

    expect(twoTasks).toEqual({
      roots: ['app1:test', 'lib1:test'],
      tasks: {
        'app1:test': {
          id: 'app1:test',
          target: {
            project: 'app1',
            target: 'test',
          },
          outputs: [],
          overrides: { a: 123 },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'lib1:test': {
          id: 'lib1:test',
          target: {
            project: 'lib1',
            target: 'test',
          },
          outputs: [],
          overrides: { a: 123 },
          projectRoot: 'lib1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app1:test': [],
        'lib1:test': [],
      },
      continuousDependencies: {
        'app1:test': [],
        'lib1:test': [],
      },
    });
  });

  it.each([true, false, undefined])(
    'should serialize collectStats=%s on the task',
    (collectStats) => {
      projectGraph.nodes['app1'].data.targets['test'].ultracache = {
        mode: 'off',
        collectStats,
        ignoreReads: ['tmp/**'],
        ignoreWrites: ['scratch/**'],
      };

      const taskGraph = createTaskGraph(
        projectGraph,
        {},
        ['app1', 'lib1'],
        ['test'],
        undefined,
        {}
      );

      const serializedGraph = JSON.parse(JSON.stringify(taskGraph));
      expect(serializedGraph.tasks['app1:test'].ultracache).toEqual({
        mode: 'off',
        ...(collectStats === undefined ? {} : { collectStats }),
        ignoreReads: ['tmp/**'],
        ignoreWrites: ['scratch/**'],
      });
      expect(taskGraph.tasks['lib1:test'].ultracache).toBeUndefined();
      expect(serializedGraph.tasks['app1:test'].ultracache.collectStats).toBe(
        collectStats
      );
    }
  );

  it('should return tasks with outputs', () => {
    projectGraph.nodes.app1.data.targets.test.outputs = [
      '{workspaceRoot}/dist/app1',
    ];
    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['test'],
      'development',
      {
        a: 123,
      }
    );

    expect(taskGraph.tasks['app1:test'].outputs).toEqual(['dist/app1']);
  });

  it('should return tasks with interpolated outputs', () => {
    projectGraph.nodes.app1.data.targets.test.outputs = [
      '{workspaceRoot}/dist/{projectRoot}',
    ];
    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['test'],
      'development',
      {
        a: 123,
      }
    );

    expect(taskGraph.tasks['app1:test'].outputs).toEqual(['dist/app1-root']);
  });

  it('should correctly set default configuration', () => {
    const projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            files: [],
            targets: {
              compile: {
                executor: 'my-executor',
                configurations: {
                  ci: {},
                },
                dependsOn: [
                  {
                    dependencies: true,
                    target: 'compile',
                  },
                ],
              },
            },
          },
        },
        lib1: {
          name: 'lib1',
          type: 'lib',
          data: {
            root: 'lib1-root',
            files: [],
            targets: {
              compile: {
                executor: 'my-executor',
                configurations: {
                  libDefault: {},
                },
                defaultConfiguration: 'libDefault',
                dependsOn: [
                  {
                    dependencies: true,
                    target: 'compile',
                  },
                ],
              },
            },
          },
        },
        lib2: {
          name: 'lib2',
          type: 'lib',
          data: {
            root: 'lib2-root',
            files: [],
            targets: {
              compile: {
                executor: 'my-executor',
                configurations: {
                  ci: {},
                },
              },
            },
          },
        },
      },
      dependencies: {
        app1: [{ source: 'app1', target: 'lib1', type: 'static' }],
        lib1: [{ source: 'lib1', target: 'lib2', type: 'static' }],
        lib2: [],
      },
    } as any;

    const compileLib = createTaskGraph(
      projectGraph,
      {},
      ['lib1'],
      ['compile'],
      null,
      {}
    );

    expect(compileLib).toEqual({
      roots: ['lib2:compile'],
      tasks: {
        'lib1:compile:libDefault': {
          id: 'lib1:compile:libDefault',
          target: {
            project: 'lib1',
            target: 'compile',
            configuration: 'libDefault',
          },
          outputs: [],
          overrides: {},
          projectRoot: 'lib1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'lib2:compile': {
          id: 'lib2:compile',
          target: {
            project: 'lib2',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib2-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'lib1:compile:libDefault': [{ id: 'lib2:compile' }],
        'lib2:compile': [],
      },
      continuousDependencies: {
        'lib1:compile:libDefault': [],
        'lib2:compile': [],
      },
    });

    const compileApp = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['compile'],
      'ci',
      {}
    );

    expect(compileApp).toEqual({
      roots: ['lib2:compile:ci'],
      tasks: {
        'app1:compile:ci': {
          id: 'app1:compile:ci',
          target: {
            project: 'app1',
            target: 'compile',
            configuration: 'ci',
          },
          outputs: [],
          overrides: {},
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'lib1:compile:libDefault': {
          id: 'lib1:compile:libDefault',
          target: {
            project: 'lib1',
            target: 'compile',
            configuration: 'libDefault',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'lib2:compile:ci': {
          id: 'lib2:compile:ci',
          target: {
            project: 'lib2',
            target: 'compile',
            configuration: 'ci',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib2-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app1:compile:ci': [{ id: 'lib1:compile:libDefault' }],
        'lib1:compile:libDefault': [{ id: 'lib2:compile:ci' }],
        'lib2:compile:ci': [],
      },
      continuousDependencies: {
        'app1:compile:ci': [],
        'lib1:compile:libDefault': [],
        'lib2:compile:ci': [],
      },
    });
  });

  it('should not set an empty default configuration on the task target', () => {
    const projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            files: [],
            targets: {
              build: {
                executor: 'my-executor',
                defaultConfiguration: '',
                configurations: {
                  production: {},
                },
              },
            },
          },
        },
      },
      dependencies: {
        app1: [],
      },
    } as any;

    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['build'],
      'ci',
      {}
    );

    expect(Object.keys(taskGraph.tasks)).toEqual(['app1:build']);
    expect(taskGraph.tasks['app1:build'].target).toStrictEqual({
      project: 'app1',
      target: 'build',
      configuration: undefined,
    });
  });

  it('should not duplicate dependencies', () => {
    const projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            files: [],
            targets: {
              compile: {
                executor: 'my-executor',
                dependsOn: [
                  {
                    dependencies: true,
                    target: 'compile',
                  },
                ],
              },
            },
          },
        },
        lib1: {
          name: 'lib1',
          type: 'lib',
          data: {
            root: 'lib1-root',
            files: [],
            targets: {},
          },
        },
        lib2: {
          name: 'lib2',
          type: 'lib',
          data: {
            root: 'lib2-root',
            files: [],
            targets: {},
          },
        },
        lib3: {
          name: 'lib3',
          type: 'lib',
          data: {
            root: 'lib3-root',
            files: [],
            targets: {
              compile: {
                executor: 'my-executor',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [
          { source: 'app1', target: 'lib1', type: 'static' },
          { source: 'app1', target: 'lib2', type: 'static' },
        ],
        lib1: [{ source: 'lib1', target: 'lib3', type: 'static' }],
        lib2: [{ source: 'lib2', target: 'lib3', type: 'static' }],
        lib3: [],
      },
    } as any;

    const compileApp = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['compile'],
      null,
      {}
    );

    expect(compileApp).toEqual({
      dependencies: {
        'app1:compile': [{ id: 'lib3:compile' }],
        'lib3:compile': [],
      },
      continuousDependencies: {
        'app1:compile': [],
        'lib3:compile': [],
      },
      roots: ['lib3:compile'],
      tasks: {
        'app1:compile': {
          id: 'app1:compile',
          outputs: [],
          overrides: {},
          projectRoot: 'app1-root',
          target: {
            project: 'app1',
            target: 'compile',
          },
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'lib3:compile': {
          id: 'lib3:compile',
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib3-root',
          target: {
            project: 'lib3',
            target: 'compile',
          },
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
    });
  });

  it('should interpolate overrides', () => {
    const oneTask = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['test'],
      'development',
      {
        a: '--value={project.root}',
      }
    );
    expect(oneTask).toEqual({
      roots: ['app1:test'],
      tasks: {
        'app1:test': {
          id: 'app1:test',
          target: {
            project: 'app1',
            target: 'test',
          },
          outputs: [],
          overrides: { a: '--value=app1-root' },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app1:test': [],
      },
      continuousDependencies: {
        'app1:test': [],
      },
    });
  });

  it('should not interpolate non-existing options and leave those untouched', () => {
    const oneTask = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['test'],
      'development',
      {
        a: '--base-href=/{projectRoot}${deploymentId}',
      }
    );
    expect(oneTask).toEqual({
      roots: ['app1:test'],
      tasks: {
        'app1:test': {
          id: 'app1:test',
          target: {
            project: 'app1',
            target: 'test',
          },
          outputs: [],
          overrides: { a: '--base-href=/app1-root${deploymentId}' },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app1:test': [],
      },
      continuousDependencies: {
        'app1:test': [],
      },
    });
  });

  it('should forward args when configured', () => {
    projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              'precompile-base': {
                executor: 'nx:run-commands',
              },
              precompile: {
                executor: 'nx:run-commands',
              },
              compile: {
                executor: 'nx:run-commands',
                dependsOn: [
                  {
                    dependencies: true,
                    target: 'compile',
                    params: 'forward',
                  },
                  { target: 'precompile', params: 'forward' },
                ],
              },
              test: {
                executor: 'nx:run-commands',
              },
              serve: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib1: {
          name: 'lib1',
          type: 'lib',
          data: {
            root: 'lib1-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
                dependsOn: [
                  {
                    dependencies: true,
                    target: 'compile',
                    params: 'ignore',
                  },
                ],
              },
              test: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib2: {
          name: 'lib2',
          type: 'lib',
          data: {
            root: 'lib2-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
              },
              test: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [
          { source: 'app1', target: 'lib1', type: 'static' },
          { source: 'app1', target: 'lib2', type: 'static' },
        ],
        lib1: [{ source: 'lib1', target: 'lib2', type: 'static' }],
        lib2: [],
      },
    };

    const taskResult = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['compile'],
      'development',
      {
        myFlag: 'flag value',
      }
    );

    expect(taskResult).toEqual({
      roots: ['lib2:compile', 'app1:precompile'],
      tasks: {
        'app1:compile': {
          id: 'app1:compile',
          target: {
            project: 'app1',
            target: 'compile',
          },
          outputs: [],
          overrides: { myFlag: 'flag value' },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app1:precompile': {
          id: 'app1:precompile',
          target: {
            project: 'app1',
            target: 'precompile',
          },
          outputs: [],
          overrides: { myFlag: 'flag value' },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'lib1:compile': {
          id: 'lib1:compile',
          target: {
            project: 'lib1',
            target: 'compile',
          },
          outputs: [],
          overrides: { myFlag: 'flag value' },
          projectRoot: 'lib1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'lib2:compile': {
          id: 'lib2:compile',
          target: {
            project: 'lib2',
            target: 'compile',
          },
          outputs: [],
          overrides: { __overrides_unparsed__: [] },
          projectRoot: 'lib2-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app1:compile': [
          { id: 'lib1:compile' },
          { id: 'lib2:compile' },
          { id: 'app1:precompile' },
        ],
        'app1:precompile': [],
        'lib1:compile': [{ id: 'lib2:compile' }],
        'lib2:compile': [],
      },
      continuousDependencies: {
        'app1:compile': [],
        'app1:precompile': [],
        'lib1:compile': [],
        'lib2:compile': [],
      },
    });
  });

  it('should forward options when configured', () => {
    projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
                options: {
                  verbose: true,
                  outputPath: 'dist/app1',
                  optimization: false,
                },
                configurations: {
                  production: {
                    optimization: true,
                    sourceMap: false,
                  },
                },
                dependsOn: [
                  {
                    target: 'compile',
                    options: 'forward',
                  },
                ],
              },
              compile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [],
      },
    };

    const taskResult = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['build'],
      'production',
      {}
    );

    expect(taskResult.tasks['app1:compile'].overrides).toEqual({
      verbose: true,
      outputPath: 'dist/app1',
      optimization: true,
      sourceMap: false,
      __overrides_unparsed__: [],
    });
  });

  it('should forward both options and params when configured', () => {
    projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
                options: {
                  verbose: true,
                  outputPath: 'dist/app1',
                },
                dependsOn: [
                  {
                    target: 'compile',
                    options: 'forward',
                    params: 'forward',
                  },
                ],
              },
              compile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [],
      },
    };

    const taskResult = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['build'],
      'development',
      {
        cliFlag: 'cli-value',
        verbose: false, // CLI should override configured option
      }
    );

    expect(taskResult.tasks['app1:compile'].overrides).toEqual({
      verbose: false, // CLI value wins
      outputPath: 'dist/app1', // From configured options
      cliFlag: 'cli-value', // From CLI
    });
  });

  it('should ignore options when configured to ignore', () => {
    projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
                options: {
                  verbose: true,
                  outputPath: 'dist/app1',
                },
                dependsOn: [
                  {
                    target: 'compile',
                    options: 'ignore',
                    params: 'forward',
                  },
                ],
              },
              compile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [],
      },
    };

    const taskResult = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['build'],
      'development',
      {
        cliFlag: 'cli-value',
      }
    );

    expect(taskResult.tasks['app1:compile'].overrides).toEqual({
      cliFlag: 'cli-value', // Only CLI params forwarded
    });
  });

  it('should forward options to dependencies with configurations', () => {
    projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
                options: {
                  baseOption: 'base-value',
                },
                configurations: {
                  production: {
                    prodOption: 'prod-value',
                    baseOption: 'overridden-base',
                  },
                },
                dependsOn: [
                  {
                    dependencies: true,
                    target: 'build',
                    options: 'forward',
                  },
                ],
              },
            },
          },
        },
        lib1: {
          name: 'lib1',
          type: 'lib',
          data: {
            root: 'lib1-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [{ source: 'app1', target: 'lib1', type: 'static' }],
        lib1: [],
      },
    };

    const taskResult = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['build'],
      'production',
      {}
    );

    expect(taskResult.tasks['lib1:build'].overrides).toEqual({
      baseOption: 'overridden-base', // Configuration value wins over options
      prodOption: 'prod-value', // From production configuration
      __overrides_unparsed__: [],
    });
  });

  it('should create graphs with dependencies', () => {
    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['compile'],
      'development',
      {
        __overrides_unparsed__: [],
      }
    );
    // precompile should also be in here
    expect(taskGraph).toEqual({
      roots: ['lib1:compile', 'app1:precompile', 'app1:precompile2'],
      tasks: {
        'app1:compile': {
          id: 'app1:compile',
          target: {
            project: 'app1',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app1:precompile': {
          id: 'app1:precompile',
          target: {
            project: 'app1',
            target: 'precompile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app1:precompile2': {
          id: 'app1:precompile2',
          target: {
            project: 'app1',
            target: 'precompile2',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'lib1:compile': {
          id: 'lib1:compile',
          target: {
            project: 'lib1',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app1:compile': [
          { id: 'lib1:compile' },
          { id: 'app1:precompile' },
          { id: 'app1:precompile2' },
        ],
        'app1:precompile': [],
        'app1:precompile2': [],
        'lib1:compile': [],
      },
      continuousDependencies: {
        'app1:compile': [],
        'app1:precompile': [],
        'app1:precompile2': [],
        'lib1:compile': [],
      },
    });
  });

  it('should create graphs with continuous dependencies', () => {
    projectGraph.nodes['app1'].data.targets['serve'].dependsOn = [
      {
        dependencies: true,
        target: 'serve',
      },
      {
        target: 'compile',
      },
    ];
    projectGraph.nodes['app1'].data.targets['compile'].dependsOn = [
      {
        dependencies: true,
        target: 'compile',
      },
    ];
    projectGraph.nodes['lib1'].data.targets['serve'] = {
      executor: 'nx:run-command',
      continuous: true,
      dependsOn: [
        {
          dependencies: true,
          target: 'serve',
        },
        {
          target: 'compile',
        },
      ],
    };
    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['serve'],
      undefined,
      {
        __overrides_unparsed__: [],
      }
    );
    // precompile should also be in here
    expect(taskGraph).toEqual({
      roots: ['lib1:compile'],
      tasks: {
        'app1:serve': {
          id: 'app1:serve',
          target: {
            project: 'app1',
            target: 'serve',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: true,
        },
        'app1:compile': {
          id: 'app1:compile',
          target: {
            project: 'app1',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'lib1:serve': {
          id: 'lib1:serve',
          target: {
            project: 'lib1',
            target: 'serve',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib1-root',
          cache: false,
          parallelism: true,
          continuous: true,
        },
        'lib1:compile': {
          id: 'lib1:compile',
          target: {
            project: 'lib1',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app1:serve': [{ id: 'app1:compile' }],
        'app1:compile': [{ id: 'lib1:compile' }],
        'lib1:serve': [{ id: 'lib1:compile' }],
        'lib1:compile': [],
      },
      continuousDependencies: {
        'app1:serve': [{ id: 'lib1:serve' }],
        'app1:compile': [],
        'lib1:serve': [],
        'lib1:compile': [],
      },
    });
  });

  it('should correctly set dependencies when they are all given as inputs', () => {
    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['app1', 'lib1'],
      ['compile', 'precompile'],
      'development',
      {
        __overrides_unparsed__: [],
      }
    );
    // precompile should also be in here
    expect(taskGraph).toEqual({
      roots: ['app1:precompile', 'lib1:compile', 'app1:precompile2'],
      tasks: {
        'app1:compile': {
          id: 'app1:compile',
          target: {
            project: 'app1',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app1:precompile': {
          id: 'app1:precompile',
          target: {
            project: 'app1',
            target: 'precompile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app1:precompile2': {
          id: 'app1:precompile2',
          target: {
            project: 'app1',
            target: 'precompile2',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'lib1:compile': {
          id: 'lib1:compile',
          target: {
            project: 'lib1',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app1:compile': [
          { id: 'lib1:compile' },
          { id: 'app1:precompile' },
          { id: 'app1:precompile2' },
        ],
        'app1:precompile': [],
        'app1:precompile2': [],
        'lib1:compile': [],
      },
      continuousDependencies: {
        'app1:compile': [],
        'app1:precompile': [],
        'app1:precompile2': [],
        'lib1:compile': [],
      },
    });
  });

  it('should handle diamond shape dependencies', () => {
    projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib1: {
          name: 'lib1',
          type: 'lib',
          data: {
            root: 'lib1-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib2: {
          name: 'lib2',
          type: 'lib',
          data: {
            root: 'lib2-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib3: {
          name: 'lib3',
          type: 'lib',
          data: {
            root: 'lib3-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [
          { source: 'app1', target: 'lib1', type: 'static' },
          { source: 'app1', target: 'lib2', type: 'static' },
        ],
        lib1: [{ source: 'lib1', target: 'lib3', type: 'static' }],
        lib2: [{ source: 'lib2', target: 'lib3', type: 'static' }],
        lib3: [],
      },
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {
        compile: [
          {
            dependencies: true,
            target: 'compile',
          },
        ],
      },
      ['app1'],
      ['compile'],
      'development',
      {
        __overrides_unparsed__: [],
      }
    );
    // precompile should also be in here
    expect(taskGraph).toEqual({
      roots: ['lib3:compile'],
      tasks: {
        'app1:compile': {
          id: 'app1:compile',
          target: {
            project: 'app1',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'lib1:compile': {
          id: 'lib1:compile',
          target: {
            project: 'lib1',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'lib2:compile': {
          id: 'lib2:compile',
          target: {
            project: 'lib2',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib2-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'lib3:compile': {
          id: 'lib3:compile',
          target: {
            project: 'lib3',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib3-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app1:compile': [{ id: 'lib1:compile' }, { id: 'lib2:compile' }],
        'lib1:compile': [{ id: 'lib3:compile' }],
        'lib2:compile': [{ id: 'lib3:compile' }],
        'lib3:compile': [],
      },
      continuousDependencies: {
        'app1:compile': [],
        'lib1:compile': [],
        'lib2:compile': [],
        'lib3:compile': [],
      },
    });
  });

  it('should handle-mix of targets', () => {
    projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        app2: {
          name: 'app2',
          type: 'app',
          data: {
            root: 'app2-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        infra1: {
          name: 'infra1',
          type: 'app',
          data: {
            root: 'infra1-root',
            targets: {
              apply: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        infra2: {
          name: 'infra2',
          type: 'app',
          data: {
            root: 'infra2-root',
            targets: {
              apply: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        coreInfra: {
          name: 'coreInfra',
          type: 'app',
          data: {
            root: 'infra3-root',
            targets: {
              apply: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [],
        app2: [],
        // Scenario is app 1 depends on app 2, so this extends to the infrastructure projects
        infra1: [
          { source: 'infra1', target: 'coreInfra', type: 'implicit' },
          { source: 'infra1', target: 'infra2', type: 'implicit' },
          { source: 'infra1', target: 'app1', type: 'implicit' },
        ],
        infra2: [
          { source: 'infra2', target: 'coreInfra', type: 'implicit' },
          { source: 'infra1', target: 'app2', type: 'implicit' },
        ],
        coreInfra: [],
      },
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {
        compile: ['^compile'],
        apply: [
          { dependencies: true, target: 'compile' },
          {
            dependencies: true,
            target: 'apply',
            params: 'forward',
          },
        ],
      },
      ['infra1'],
      ['apply'],
      'development',
      {
        myFlag: 'flag value',
      }
    );

    // precompile should also be in here
    expect(taskGraph).toEqual({
      roots: ['app2:compile', 'coreInfra:apply', 'app1:compile'],
      tasks: {
        'infra1:apply': {
          id: 'infra1:apply',
          target: { project: 'infra1', target: 'apply' },
          projectRoot: 'infra1-root',
          outputs: [],
          overrides: { myFlag: 'flag value' },
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app2:compile': {
          id: 'app2:compile',
          target: { project: 'app2', target: 'compile' },
          projectRoot: 'app2-root',
          outputs: [],
          overrides: { __overrides_unparsed__: [] },
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'coreInfra:apply': {
          id: 'coreInfra:apply',
          target: { project: 'coreInfra', target: 'apply' },
          projectRoot: 'infra3-root',
          outputs: [],
          overrides: { myFlag: 'flag value' },
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app1:compile': {
          id: 'app1:compile',
          target: { project: 'app1', target: 'compile' },
          projectRoot: 'app1-root',
          outputs: [],
          overrides: { __overrides_unparsed__: [] },
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'infra2:apply': {
          id: 'infra2:apply',
          target: { project: 'infra2', target: 'apply' },
          projectRoot: 'infra2-root',
          outputs: [],
          overrides: { myFlag: 'flag value' },
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'infra1:apply': [
          { id: 'app2:compile' },
          { id: 'coreInfra:apply' },
          { id: 'app1:compile' },
          { id: 'infra2:apply' },
        ],
        'app2:compile': [],
        'coreInfra:apply': [],
        'app1:compile': [],
        'infra2:apply': [{ id: 'app2:compile' }, { id: 'coreInfra:apply' }],
      },
      continuousDependencies: {
        'infra1:apply': [],
        'app2:compile': [],
        'coreInfra:apply': [],
        'app1:compile': [],
        'infra2:apply': [],
      },
    });
  });

  it('should handle cycles within the same project', () => {
    projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
                dependsOn: [{ target: 'test' }],
              },
              test: {
                executor: 'nx:run-commands',
                dependsOn: [{ target: 'compile' }],
              },
            },
          },
        },
      },
      dependencies: {},
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['compile'],
      'development',
      {
        __overrides_unparsed__: [],
      }
    );
    // precompile should also be in here
    expect(taskGraph).toEqual({
      roots: [],
      tasks: {
        'app1:compile': {
          id: 'app1:compile',
          target: {
            project: 'app1',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app1:test': {
          id: 'app1:test',
          target: {
            project: 'app1',
            target: 'test',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app1:compile': [{ id: 'app1:test' }],
        'app1:test': [{ id: 'app1:compile' }],
      },
      continuousDependencies: {
        'app1:compile': [],
        'app1:test': [],
      },
    });
  });

  it('should handle cycles between projects where all projects contain the same task target (lib1:build -> lib2:build -> lib3:build -> lib4:build -> lib1:build)', () => {
    projectGraph = {
      nodes: {
        lib1: {
          name: 'lib1',
          type: 'lib',
          data: {
            root: 'lib1-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib2: {
          name: 'lib2',
          type: 'lib',
          data: {
            root: 'lib2-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib3: {
          name: 'lib3',
          type: 'lib',
          data: {
            root: 'lib3-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib4: {
          name: 'lib4',
          type: 'lib',
          data: {
            root: 'lib4-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        lib1: [{ source: 'lib1', target: 'lib2', type: 'static' }],
        lib2: [{ source: 'lib2', target: 'lib3', type: 'static' }],
        lib3: [{ source: 'lib3', target: 'lib4', type: 'static' }],
        lib4: [{ source: 'lib4', target: 'lib1', type: 'static' }],
      },
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {
        build: [{ target: 'build', dependencies: true }],
      },
      ['lib1'],
      ['build'],
      'development',
      {
        __overrides_unparsed__: [],
      }
    );
    expect(taskGraph).toEqual({
      roots: [],
      tasks: {
        'lib1:build': expect.objectContaining({
          id: 'lib1:build',
          target: {
            project: 'lib1',
            target: 'build',
          },
          outputs: expect.arrayContaining([expect.any(String)]),
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        }),
        'lib2:build': expect.objectContaining({
          id: 'lib2:build',
          target: {
            project: 'lib2',
            target: 'build',
          },
          outputs: expect.arrayContaining([expect.any(String)]),
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib2-root',
          cache: false,
          parallelism: true,
          continuous: false,
        }),
        'lib3:build': expect.objectContaining({
          id: 'lib3:build',
          target: {
            project: 'lib3',
            target: 'build',
          },
          outputs: expect.arrayContaining([expect.any(String)]),
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib3-root',
          cache: false,
          parallelism: true,
          continuous: false,
        }),
        'lib4:build': expect.objectContaining({
          id: 'lib4:build',
          target: {
            project: 'lib4',
            target: 'build',
          },
          outputs: expect.arrayContaining([expect.any(String)]),
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib4-root',
          cache: false,
          parallelism: true,
          continuous: false,
        }),
      },
      dependencies: {
        'lib1:build': [{ id: 'lib2:build' }],
        'lib2:build': [{ id: 'lib3:build' }],
        'lib3:build': [{ id: 'lib4:build' }],
        'lib4:build': [{ id: 'lib1:build' }],
      },
      continuousDependencies: {
        'lib1:build': [],
        'lib2:build': [],
        'lib3:build': [],
        'lib4:build': [],
      },
    });
  });

  it('should handle cycles between projects where all projects do not contain the same task target (lib1:build -> lib2:build -> lib3 -> lib4:build)', () => {
    projectGraph = {
      nodes: {
        lib1: {
          name: 'lib1',
          type: 'lib',
          data: {
            root: 'lib1-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib2: {
          name: 'lib2',
          type: 'lib',
          data: {
            root: 'lib2-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib3: {
          name: 'lib3',
          type: 'lib',
          data: {
            root: 'lib3-root',
            targets: {},
          },
        },
        lib4: {
          name: 'lib4',
          type: 'lib',
          data: {
            root: 'lib4-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        lib1: [{ source: 'lib1', target: 'lib2', type: 'static' }],
        lib2: [{ source: 'lib2', target: 'lib3', type: 'static' }],
        lib3: [{ source: 'lib3', target: 'lib4', type: 'static' }],
      },
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {
        build: [{ target: 'build', dependencies: true }],
      },
      ['lib1'],
      ['build'],
      'development',
      {
        __overrides_unparsed__: [],
      }
    );
    expect(taskGraph).toEqual({
      roots: ['lib4:build'],
      tasks: {
        'lib1:build': expect.objectContaining({
          id: 'lib1:build',
          target: {
            project: 'lib1',
            target: 'build',
          },
          outputs: expect.arrayContaining([expect.any(String)]),
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        }),
        'lib2:build': expect.objectContaining({
          id: 'lib2:build',
          target: {
            project: 'lib2',
            target: 'build',
          },
          outputs: expect.arrayContaining([expect.any(String)]),
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib2-root',
          cache: false,
          parallelism: true,
          continuous: false,
        }),
        'lib4:build': expect.objectContaining({
          id: 'lib4:build',
          target: {
            project: 'lib4',
            target: 'build',
          },
          outputs: expect.arrayContaining([expect.any(String)]),
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib4-root',
          cache: false,
          parallelism: true,
          continuous: false,
        }),
      },
      dependencies: {
        'lib1:build': [{ id: 'lib2:build' }],
        'lib2:build': [{ id: 'lib4:build' }],
        'lib4:build': [],
      },
      continuousDependencies: {
        'lib1:build': [],
        'lib2:build': [],
        'lib4:build': [],
      },
    });
  });

  it('should handle cycles where tasks seem to depend on themselves (lib1:build -> lib2 -> lib1:build)', () => {
    projectGraph = {
      nodes: {
        lib1: {
          name: 'lib1',
          type: 'lib',
          data: {
            root: 'lib1-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib2: {
          name: 'lib2',
          type: 'lib',
          data: {
            root: 'lib2-root',
            targets: {},
          },
        },
      },
      dependencies: {
        lib1: [{ source: 'lib1', target: 'lib2', type: 'static' }],
        lib2: [{ source: 'lib2', target: 'lib1', type: 'static' }],
      },
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {
        build: [{ target: 'build', dependencies: true }],
      },
      ['lib1'],
      ['build'],
      'development',
      {
        __overrides_unparsed__: [],
      }
    );
    expect(taskGraph).toEqual({
      roots: ['lib1:build'],
      tasks: {
        'lib1:build': expect.objectContaining({
          id: 'lib1:build',
          target: {
            project: 'lib1',
            target: 'build',
          },
          outputs: expect.arrayContaining([expect.any(String)]),
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        }),
      },
      dependencies: {
        'lib1:build': [],
      },
      continuousDependencies: {
        'lib1:build': [],
      },
    });
  });

  it('should handle cycles between projects where all projects do not contain the same task target (lib1:build -> lib2:build -> lib3 -> lib4:build -> lib1:build)', () => {
    projectGraph = {
      nodes: {
        lib1: {
          name: 'lib1',
          type: 'lib',
          data: {
            root: 'lib1-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib2: {
          name: 'lib2',
          type: 'lib',
          data: {
            root: 'lib2-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib3: {
          name: 'lib3',
          type: 'lib',
          data: {
            root: 'lib3-root',
            targets: {},
          },
        },
        lib4: {
          name: 'lib4',
          type: 'lib',
          data: {
            root: 'lib4-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        lib1: [{ source: 'lib1', target: 'lib2', type: 'static' }],
        lib2: [{ source: 'lib2', target: 'lib3', type: 'static' }],
        lib3: [{ source: 'lib3', target: 'lib4', type: 'static' }],
        lib4: [{ source: 'lib4', target: 'lib1', type: 'static' }],
      },
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {
        build: [{ target: 'build', dependencies: true }],
      },
      ['lib1'],
      ['build'],
      'development',
      {
        __overrides_unparsed__: [],
      }
    );
    expect(taskGraph).toEqual({
      roots: ['lib2:build'],
      tasks: {
        'lib1:build': expect.objectContaining({
          id: 'lib1:build',
          target: {
            project: 'lib1',
            target: 'build',
          },
          outputs: expect.arrayContaining([expect.any(String)]),
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        }),
        'lib2:build': expect.objectContaining({
          id: 'lib2:build',
          target: {
            project: 'lib2',
            target: 'build',
          },
          outputs: expect.arrayContaining([expect.any(String)]),
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib2-root',
          cache: false,
          parallelism: true,
          continuous: false,
        }),
        'lib4:build': expect.objectContaining({
          id: 'lib4:build',
          target: {
            project: 'lib4',
            target: 'build',
          },
          outputs: expect.arrayContaining([expect.any(String)]),
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib4-root',
          cache: false,
          parallelism: true,
          continuous: false,
        }),
      },
      dependencies: {
        'lib1:build': [{ id: 'lib2:build' }],
        'lib2:build': [],
        'lib4:build': [{ id: 'lib1:build' }],
      },
      continuousDependencies: {
        'lib1:build': [],
        'lib2:build': [],
        'lib4:build': [],
      },
    });
  });

  it('should handle cycles between projects where all projects do not contain the same task target (lib1:build -> lib2:build -> lib3 -> lib4 -> lib1:build)', () => {
    projectGraph = {
      nodes: {
        lib1: {
          name: 'lib1',
          type: 'lib',
          data: {
            root: 'lib1-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib2: {
          name: 'lib2',
          type: 'lib',
          data: {
            root: 'lib2-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib3: {
          name: 'lib3',
          type: 'lib',
          data: {
            root: 'lib3-root',
            targets: {},
          },
        },
        lib4: {
          name: 'lib4',
          type: 'lib',
          data: {
            root: 'lib4-root',
            targets: {},
          },
        },
      },
      dependencies: {
        lib1: [{ source: 'lib1', target: 'lib2', type: 'static' }],
        lib2: [{ source: 'lib2', target: 'lib3', type: 'static' }],
        lib3: [{ source: 'lib3', target: 'lib4', type: 'static' }],
        lib4: [{ source: 'lib4', target: 'lib1', type: 'static' }],
      },
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {
        build: [{ target: 'build', dependencies: true }],
      },
      ['lib1'],
      ['build'],
      'development',
      {
        __overrides_unparsed__: [],
      }
    );
    expect(taskGraph).toEqual({
      roots: ['lib2:build'],
      tasks: {
        'lib1:build': expect.objectContaining({
          id: 'lib1:build',
          target: {
            project: 'lib1',
            target: 'build',
          },
          outputs: expect.arrayContaining([expect.any(String)]),
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        }),
        'lib2:build': expect.objectContaining({
          id: 'lib2:build',
          target: {
            project: 'lib2',
            target: 'build',
          },
          outputs: expect.arrayContaining([expect.any(String)]),
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib2-root',
          cache: false,
          parallelism: true,
          continuous: false,
        }),
      },
      dependencies: {
        'lib1:build': [{ id: 'lib2:build' }],
        'lib2:build': [],
      },
      continuousDependencies: {
        'lib1:build': [],
        'lib2:build': [],
      },
    });
  });

  it('should handle cycles between projects where all projects do not contain the same task target (app1:build <-> app2 <-> app3:build)', () => {
    projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        app2: {
          name: 'app2',
          type: 'app',
          data: {
            root: 'app2-root',
            targets: {},
          },
        },
        app3: {
          name: 'app3',
          type: 'app',
          data: {
            root: 'app3-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [{ source: 'app1', target: 'app2', type: 'static' }],
        app2: [
          { source: 'app2', target: 'app1', type: 'static' },
          { source: 'app2', target: 'app3', type: 'static' },
        ],
        app3: [{ source: 'app3', target: 'app2', type: 'static' }],
      },
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {
        compile: [{ target: 'compile', dependencies: true }],
      },
      ['app1'],
      ['compile'],
      'development',
      {
        __overrides_unparsed__: [],
      }
    );
    expect(taskGraph).toEqual({
      roots: ['app3:compile'],
      tasks: {
        'app1:compile': {
          id: 'app1:compile',
          target: {
            project: 'app1',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app3:compile': {
          id: 'app3:compile',
          target: {
            project: 'app3',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app3-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app1:compile': [{ id: 'app3:compile' }],
        'app3:compile': [],
      },
      continuousDependencies: {
        'app1:compile': [],
        'app3:compile': [],
      },
    });
  });

  it('should handle cycles between projects that do not create cycles between tasks and not contain the same task target (app1:build -> app2 <-> app3:build)', () => {
    projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        app2: {
          name: 'app2',
          type: 'app',
          data: {
            root: 'app2-root',
            targets: {},
          },
        },
        app3: {
          name: 'app3',
          type: 'app',
          data: {
            root: 'app3-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [{ source: 'app1', target: 'app2', type: 'static' }],
        app2: [{ source: 'app2', target: 'app3', type: 'static' }],
        app3: [{ source: 'app3', target: 'app2', type: 'static' }],
      },
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {
        compile: [{ target: 'compile', dependencies: true }],
      },
      ['app1'],
      ['compile'],
      'development',
      {
        __overrides_unparsed__: [],
      }
    );
    expect(taskGraph).toEqual({
      roots: ['app3:compile'],
      tasks: {
        'app1:compile': {
          id: 'app1:compile',
          target: {
            project: 'app1',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app3:compile': {
          id: 'app3:compile',
          target: {
            project: 'app3',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app3-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app1:compile': [{ id: 'app3:compile' }],
        'app3:compile': [],
      },
      continuousDependencies: {
        'app1:compile': [],
        'app3:compile': [],
      },
    });
  });

  it('should not conflate dependencies of dummy tasks', () => {
    projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              test: {
                executor: 'nx:run-commands',
                dependsOn: ['^dep2'],
              },
              lint: {
                executor: 'nx:run-commands',
                dependsOn: ['^dep'],
              },
            },
          },
        },
        lib1: {
          name: 'lib1',
          type: 'app',
          data: {
            root: 'lib1-root',
            targets: {},
          },
        },
        lib2: {
          name: 'lib2',
          type: 'app',
          data: {
            root: 'lib2-root',
            targets: {
              dep: {
                executor: 'nx:run-commands',
              },
              dep2: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [{ source: 'app1', target: 'lib1', type: 'static' }],
        lib1: [{ source: 'lib1', target: 'lib2', type: 'static' }],
        lib2: [],
      },
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['lint', 'test'],
      undefined,
      {
        __overrides_unparsed__: [],
      }
    );
    expect(taskGraph).toEqual({
      roots: ['lib2:dep', 'lib2:dep2'],
      tasks: {
        'app1:lint': {
          id: 'app1:lint',
          target: {
            project: 'app1',
            target: 'lint',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app1:test': {
          id: 'app1:test',
          target: {
            project: 'app1',
            target: 'test',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'lib2:dep': {
          id: 'lib2:dep',
          target: {
            project: 'lib2',
            target: 'dep',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib2-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'lib2:dep2': {
          id: 'lib2:dep2',
          target: {
            project: 'lib2',
            target: 'dep2',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib2-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app1:lint': [{ id: 'lib2:dep' }],
        'app1:test': [{ id: 'lib2:dep2' }],
        'lib2:dep': [],
        'lib2:dep2': [],
      },
      continuousDependencies: {
        'app1:lint': [],
        'app1:test': [],
        'lib2:dep': [],
        'lib2:dep2': [],
      },
    });
  });

  it('should keep a continuous dependency reached through a project without the target', () => {
    projectGraph = {
      nodes: {
        e2e: {
          name: 'e2e',
          type: 'e2e',
          data: {
            root: 'e2e-root',
            targets: {
              e2e: {
                executor: 'nx:run-commands',
                dependsOn: ['^serve'],
              },
            },
          },
        },
        shared: {
          name: 'shared',
          type: 'lib',
          data: {
            root: 'shared-root',
            targets: {},
          },
        },
        app: {
          name: 'app',
          type: 'app',
          data: {
            root: 'app-root',
            targets: {
              serve: {
                executor: 'nx:run-commands',
                continuous: true,
              },
            },
          },
        },
      },
      dependencies: {
        e2e: [{ source: 'e2e', target: 'shared', type: 'static' }],
        shared: [{ source: 'shared', target: 'app', type: 'static' }],
        app: [],
      },
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['e2e'],
      ['e2e'],
      undefined,
      {
        __overrides_unparsed__: [],
      }
    );
    expect(taskGraph).toEqual({
      roots: ['app:serve'],
      tasks: {
        'e2e:e2e': {
          id: 'e2e:e2e',
          target: {
            project: 'e2e',
            target: 'e2e',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'e2e-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app:serve': {
          id: 'app:serve',
          target: {
            project: 'app',
            target: 'serve',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app-root',
          cache: false,
          parallelism: true,
          continuous: true,
        },
      },
      dependencies: {
        'e2e:e2e': [],
        'app:serve': [],
      },
      continuousDependencies: {
        'e2e:e2e': [{ id: 'app:serve' }],
        'app:serve': [],
      },
    });
  });

  it('should split continuous and regular dependencies reached through a chain of projects without the target', () => {
    projectGraph = {
      nodes: {
        e2e: {
          name: 'e2e',
          type: 'e2e',
          data: {
            root: 'e2e-root',
            targets: {
              e2e: {
                executor: 'nx:run-commands',
                dependsOn: ['^serve'],
              },
            },
          },
        },
        shared1: {
          name: 'shared1',
          type: 'lib',
          data: {
            root: 'shared1-root',
            targets: {},
          },
        },
        shared2: {
          name: 'shared2',
          type: 'lib',
          data: {
            root: 'shared2-root',
            targets: {},
          },
        },
        app: {
          name: 'app',
          type: 'app',
          data: {
            root: 'app-root',
            targets: {
              serve: {
                executor: 'nx:run-commands',
                continuous: true,
              },
            },
          },
        },
        lib: {
          name: 'lib',
          type: 'lib',
          data: {
            root: 'lib-root',
            targets: {
              serve: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        e2e: [{ source: 'e2e', target: 'shared1', type: 'static' }],
        shared1: [{ source: 'shared1', target: 'shared2', type: 'static' }],
        shared2: [
          { source: 'shared2', target: 'app', type: 'static' },
          { source: 'shared2', target: 'lib', type: 'static' },
        ],
        app: [],
        lib: [],
      },
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['e2e'],
      ['e2e'],
      undefined,
      {
        __overrides_unparsed__: [],
      }
    );
    expect(taskGraph).toEqual({
      roots: ['app:serve', 'lib:serve'],
      tasks: {
        'e2e:e2e': {
          id: 'e2e:e2e',
          target: {
            project: 'e2e',
            target: 'e2e',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'e2e-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app:serve': {
          id: 'app:serve',
          target: {
            project: 'app',
            target: 'serve',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app-root',
          cache: false,
          parallelism: true,
          continuous: true,
        },
        'lib:serve': {
          id: 'lib:serve',
          target: {
            project: 'lib',
            target: 'serve',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'lib-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'e2e:e2e': [{ id: 'lib:serve' }],
        'app:serve': [],
        'lib:serve': [],
      },
      continuousDependencies: {
        'e2e:e2e': [{ id: 'app:serve' }],
        'app:serve': [],
        'lib:serve': [],
      },
    });
  });

  it('should keep a continuous dependency reached through a cycle of projects without the target, like a regular one', () => {
    projectGraph = {
      nodes: {
        e2e: {
          name: 'e2e',
          type: 'e2e',
          data: {
            root: 'e2e-root',
            targets: {
              e2e: {
                executor: 'nx:run-commands',
                dependsOn: ['^serve'],
              },
            },
          },
        },
        shared: {
          name: 'shared',
          type: 'lib',
          data: {
            root: 'shared-root',
            targets: {},
          },
        },
        app: {
          name: 'app',
          type: 'app',
          data: {
            root: 'app-root',
            targets: {
              serve: {
                executor: 'nx:run-commands',
                continuous: true,
              },
            },
          },
        },
      },
      dependencies: {
        e2e: [{ source: 'e2e', target: 'shared', type: 'static' }],
        shared: [
          { source: 'shared', target: 'app', type: 'static' },
          { source: 'shared', target: 'e2e', type: 'static' },
        ],
        app: [],
      },
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['e2e'],
      ['e2e'],
      undefined,
      {
        __overrides_unparsed__: [],
      }
    );
    expect(taskGraph).toEqual({
      roots: ['app:serve'],
      tasks: {
        'e2e:e2e': {
          id: 'e2e:e2e',
          target: {
            project: 'e2e',
            target: 'e2e',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'e2e-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app:serve': {
          id: 'app:serve',
          target: {
            project: 'app',
            target: 'serve',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app-root',
          cache: false,
          parallelism: true,
          continuous: true,
        },
      },
      dependencies: {
        'e2e:e2e': [],
        'app:serve': [],
      },
      continuousDependencies: {
        'e2e:e2e': [{ id: 'app:serve' }],
        'app:serve': [],
      },
    });
  });

  it('should break a cycle that mixes regular and continuous edges reached through projects without the target', () => {
    const node = (name: string, targets: any): ProjectGraphProjectNode => ({
      name,
      type: 'lib',
      data: { root: `${name}-root`, targets },
    });
    const edge = (source: string, target: string) => ({
      source,
      target,
      type: 'static',
    });
    projectGraph = {
      nodes: {
        a: node('a', {
          build: { executor: 'nx:run-commands', dependsOn: ['^serve'] },
        }),
        x: node('x', {}),
        z: node('z', {}),
        b: node('b', {
          serve: {
            executor: 'nx:run-commands',
            continuous: true,
            dependsOn: ['^build'],
          },
        }),
        y: node('y', {}),
      },
      dependencies: {
        a: [edge('a', 'x')],
        x: [edge('x', 'z'), edge('x', 'b')],
        z: [edge('z', 'x')],
        b: [edge('b', 'y')],
        y: [edge('y', 'a')],
      },
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['a'],
      ['build'],
      undefined,
      { __overrides_unparsed__: [] }
    );

    expect(findCycle(taskGraph)).toBeNull();
    expect(taskGraph.continuousDependencies['a:build']).toEqual([
      { id: 'b:serve' },
    ]);
    expect(taskGraph.dependencies['b:serve']).toEqual([]);
  });

  it('should keep the same edges of a cycle through projects without the target whichever task the run starts from', () => {
    const node = (name: string, targets: any): ProjectGraphProjectNode => ({
      name,
      type: 'lib',
      data: { root: `${name}-root`, targets },
    });
    const edge = (source: string, target: string) => ({
      source,
      target,
      type: 'static',
    });
    const build = { executor: 'nx:run-commands', dependsOn: ['^build'] };
    projectGraph = {
      nodes: {
        a: node('a', { build }),
        x: node('x', {}),
        b: node('b', { build }),
        y: node('y', {}),
      },
      dependencies: {
        a: [edge('a', 'x')],
        x: [edge('x', 'b')],
        b: [edge('b', 'y')],
        y: [edge('y', 'a')],
      },
    };
    const run = (project: string) =>
      createTaskGraph(projectGraph, {}, [project], ['build'], undefined, {
        __overrides_unparsed__: [],
      }).dependencies;

    expect(run('a')).toEqual({
      'a:build': [{ id: 'b:build' }],
      'b:build': [],
    });
    expect(run('b')).toEqual(run('a'));
  });

  it('should break a continuous cycle reached only through projects without the target at the edge that closes it', () => {
    projectGraph = {
      nodes: {
        a: {
          name: 'a',
          type: 'app',
          data: {
            root: 'a-root',
            targets: {
              serve: {
                executor: 'nx:run-commands',
                continuous: true,
                dependsOn: ['^serve'],
              },
            },
          },
        },
        x: {
          name: 'x',
          type: 'lib',
          data: {
            root: 'x-root',
            targets: {},
          },
        },
        b: {
          name: 'b',
          type: 'app',
          data: {
            root: 'b-root',
            targets: {
              serve: {
                executor: 'nx:run-commands',
                continuous: true,
                dependsOn: ['^serve'],
              },
            },
          },
        },
        y: {
          name: 'y',
          type: 'lib',
          data: {
            root: 'y-root',
            targets: {},
          },
        },
      },
      dependencies: {
        a: [{ source: 'a', target: 'x', type: 'static' }],
        x: [{ source: 'x', target: 'b', type: 'static' }],
        b: [{ source: 'b', target: 'y', type: 'static' }],
        y: [{ source: 'y', target: 'a', type: 'static' }],
      },
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['a'],
      ['serve'],
      undefined,
      {
        __overrides_unparsed__: [],
      }
    );
    expect(taskGraph).toEqual({
      roots: ['b:serve'],
      tasks: {
        'a:serve': {
          id: 'a:serve',
          target: {
            project: 'a',
            target: 'serve',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'a-root',
          cache: false,
          parallelism: true,
          continuous: true,
        },
        'b:serve': {
          id: 'b:serve',
          target: {
            project: 'b',
            target: 'serve',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'b-root',
          cache: false,
          parallelism: true,
          continuous: true,
        },
      },
      dependencies: {
        'a:serve': [],
        'b:serve': [],
      },
      continuousDependencies: {
        'a:serve': [{ id: 'b:serve' }],
        'b:serve': [],
      },
    });
  });

  it('should not duplicate a continuous dependency reached both directly and through a project without the target', () => {
    projectGraph = {
      nodes: {
        e2e: {
          name: 'e2e',
          type: 'e2e',
          data: {
            root: 'e2e-root',
            targets: {
              e2e: {
                executor: 'nx:run-commands',
                dependsOn: ['^serve'],
              },
            },
          },
        },
        shared: {
          name: 'shared',
          type: 'lib',
          data: {
            root: 'shared-root',
            targets: {},
          },
        },
        app: {
          name: 'app',
          type: 'app',
          data: {
            root: 'app-root',
            targets: {
              serve: {
                executor: 'nx:run-commands',
                continuous: true,
              },
            },
          },
        },
      },
      dependencies: {
        e2e: [
          { source: 'e2e', target: 'app', type: 'static' },
          { source: 'e2e', target: 'shared', type: 'static' },
        ],
        shared: [{ source: 'shared', target: 'app', type: 'static' }],
        app: [],
      },
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['e2e'],
      ['e2e'],
      undefined,
      {
        __overrides_unparsed__: [],
      }
    );
    expect(taskGraph).toEqual({
      roots: ['app:serve'],
      tasks: {
        'e2e:e2e': {
          id: 'e2e:e2e',
          target: {
            project: 'e2e',
            target: 'e2e',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'e2e-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app:serve': {
          id: 'app:serve',
          target: {
            project: 'app',
            target: 'serve',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app-root',
          cache: false,
          parallelism: true,
          continuous: true,
        },
      },
      dependencies: {
        'e2e:e2e': [],
        'app:serve': [],
      },
      continuousDependencies: {
        'e2e:e2e': [{ id: 'app:serve' }],
        'app:serve': [],
      },
    });
  });

  it('should exclude a continuous dependency reached through a project without the target, like a regular one', () => {
    projectGraph = {
      nodes: {
        e2e: {
          name: 'e2e',
          type: 'e2e',
          data: {
            root: 'e2e-root',
            targets: {
              e2e: {
                executor: 'nx:run-commands',
                dependsOn: ['^serve'],
              },
            },
          },
        },
        shared: {
          name: 'shared',
          type: 'lib',
          data: {
            root: 'shared-root',
            targets: {},
          },
        },
        app: {
          name: 'app',
          type: 'app',
          data: {
            root: 'app-root',
            targets: {
              serve: {
                executor: 'nx:run-commands',
                continuous: true,
              },
            },
          },
        },
      },
      dependencies: {
        e2e: [{ source: 'e2e', target: 'shared', type: 'static' }],
        shared: [{ source: 'shared', target: 'app', type: 'static' }],
        app: [],
      },
    };

    expect(
      createTaskGraph(
        projectGraph,
        {},
        ['e2e'],
        ['e2e'],
        undefined,
        {
          __overrides_unparsed__: [],
        },
        true
      )
    ).toEqual({
      roots: ['e2e:e2e'],
      tasks: {
        'e2e:e2e': {
          id: 'e2e:e2e',
          target: {
            project: 'e2e',
            target: 'e2e',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'e2e-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'e2e:e2e': [],
      },
      continuousDependencies: {
        'e2e:e2e': [],
      },
    });

    expect(
      createTaskGraph(
        projectGraph,
        {},
        ['e2e', 'app'],
        ['e2e', 'serve'],
        undefined,
        {
          __overrides_unparsed__: [],
        },
        true
      )
    ).toEqual({
      roots: ['e2e:e2e', 'app:serve'],
      tasks: {
        'e2e:e2e': {
          id: 'e2e:e2e',
          target: {
            project: 'e2e',
            target: 'e2e',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'e2e-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app:serve': {
          id: 'app:serve',
          target: {
            project: 'app',
            target: 'serve',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app-root',
          cache: false,
          parallelism: true,
          continuous: true,
        },
      },
      dependencies: {
        'e2e:e2e': [],
        'app:serve': [],
      },
      continuousDependencies: {
        'e2e:e2e': [],
        'app:serve': [],
      },
    });
  });

  it('should create deterministic task graphs regardless of target order', () => {
    // This test addresses an issue where dummy tasks (created when a dependency project
    // doesn't have the required target) would have different dependency structures
    // depending on the order targets were processed. Previously, these dummy tasks would
    // improperly inherit different configurations based on which source task (test vs lint)
    // created them first, leading to non-deterministic task graphs.
    projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              test: {
                executor: 'nx:run-commands',
                dependsOn: ['^test', '^lint'],
              },
              lint: {
                executor: 'nx:run-commands',
                dependsOn: ['^lint'],
              },
            },
          },
        },
        lib1: {
          name: 'lib1',
          type: 'lib',
          data: {
            root: 'lib1-root',
            targets: {
              // No targets - will create dummy tasks
            },
          },
        },
        lib2: {
          name: 'lib2',
          type: 'lib',
          data: {
            root: 'lib2-root',
            targets: {
              test: {
                executor: 'nx:run-commands',
                dependsOn: ['^test', '^lint'],
              },
              lint: {
                executor: 'nx:run-commands',
                dependsOn: ['^lint'],
              },
            },
          },
        },
      },
      dependencies: {
        app1: [{ source: 'app1', target: 'lib1', type: 'static' }],
        lib1: [{ source: 'lib1', target: 'lib2', type: 'static' }],
        lib2: [],
      },
    };

    // Create task graphs with different target orders
    const taskGraph1 = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['test', 'lint'], // test first
      undefined,
      { __overrides_unparsed__: [] }
    );

    const taskGraph2 = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['lint', 'test'], // lint first
      undefined,
      { __overrides_unparsed__: [] }
    );

    taskGraph1.roots.sort();
    taskGraph2.roots.sort();

    // Both task graphs should be identical
    expect(taskGraph1).toEqual(taskGraph2);
  });

  it('should exclude task dependencies', () => {
    projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
                dependsOn: [
                  { target: 'precompile' },
                  { target: 'compile', dependencies: true },
                ],
              },
              precompile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        app2: {
          name: 'app2',
          type: 'app',
          data: {
            root: 'app2-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [{ source: 'app1', target: 'app2', type: DependencyType.static }],
        app2: [],
      },
    };

    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['compile'],
      'development',
      {
        __overrides_unparsed__: [],
      },
      true
    );
    // precompile should also be in here
    expect(taskGraph).toEqual({
      roots: ['app1:compile'],
      tasks: {
        'app1:compile': {
          id: 'app1:compile',
          target: {
            project: 'app1',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app1:compile': [],
      },
      continuousDependencies: {
        'app1:compile': [],
      },
    });

    const taskGraph2 = createTaskGraph(
      projectGraph,
      {},
      ['app1', 'app2'],
      ['compile'],
      'development',
      {
        __overrides_unparsed__: [],
      },
      true
    );
    // precompile should also be in here
    expect(taskGraph2).toEqual({
      roots: ['app2:compile'],
      tasks: {
        'app1:compile': {
          id: 'app1:compile',
          target: {
            project: 'app1',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app2:compile': {
          id: 'app2:compile',
          target: {
            project: 'app2',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app2-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app1:compile': [{ id: 'app2:compile' }],
        'app2:compile': [],
      },
      continuousDependencies: {
        'app1:compile': [],
        'app2:compile': [],
      },
    });
  });

  it('should handle glob patterns in dependsOn', () => {
    const graph: ProjectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
                dependsOn: [{ target: 'build', projects: 'lib*' }],
              },
            },
          },
        },
        lib1: {
          name: 'lib1',
          type: 'lib',
          data: {
            root: 'lib1-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib2: {
          name: 'lib2',
          type: 'lib',
          data: {
            root: 'lib2-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [],
      },
    };
    const taskGraph = createTaskGraph(graph, {}, ['app1'], ['build'], null, {});
    expect(taskGraph.tasks).toHaveProperty('app1:build');
    expect(taskGraph.tasks).toHaveProperty('lib1:build');
    expect(taskGraph.tasks).toHaveProperty('lib2:build');
    expect(taskGraph.dependencies['app1:build']).toEqual([
      { id: 'lib1:build' },
      { id: 'lib2:build' },
    ]);
  });

  describe('dependsOn entries that match nothing', () => {
    function graphWithDependsOn(
      dependsOn: TargetConfiguration['dependsOn']
    ): ProjectGraph {
      return {
        nodes: {
          app1: {
            name: 'app1',
            type: 'app',
            data: {
              root: 'app1-root',
              targets: {
                build: { executor: 'nx:run-commands', dependsOn },
              },
            },
          },
          lib1: {
            name: 'lib1',
            type: 'lib',
            data: {
              root: 'lib1-root',
              targets: {
                'build:prod': { executor: 'nx:run-commands' },
              },
            },
          },
          lib2: {
            name: 'lib2',
            type: 'lib',
            data: {
              root: 'lib2-root',
              targets: {
                'build:dev': { executor: 'nx:run-commands' },
              },
            },
          },
        },
        dependencies: { app1: [], lib1: [], lib2: [] },
      };
    }

    function buildApp1(graph: ProjectGraph) {
      createTaskGraph(graph, {}, ['app1'], ['build'], null, {});
    }

    function warning(entry: string) {
      return {
        title: '`dependsOn` is misconfigured for app1:build',
        bodyLines: [`${entry} does not match any task.`],
      };
    }

    let warnSpy: MockInstance<typeof output.warn>;

    beforeEach(() => {
      warnSpy = vi.spyOn(output, 'warn').mockImplementation(() => {});
    });

    afterEach(() => {
      warnSpy.mockRestore();
    });

    it('should warn when a project:target string names no project and no target', () => {
      buildApp1(graphWithDependsOn(['missing-project:dependency']));

      expect(warnSpy).toHaveBeenCalledWith(
        warning('"missing-project:dependency"')
      );
    });

    it('should warn when a project:target string names a project without the target', () => {
      buildApp1(graphWithDependsOn(['lib1:typo']));

      expect(warnSpy).toHaveBeenCalledWith(warning('"lib1:typo"'));
    });

    it('should warn when a projects filter matches no project', () => {
      buildApp1(
        graphWithDependsOn([{ projects: 'missing-project', target: 'build' }])
      );

      expect(warnSpy).toHaveBeenCalledWith(
        warning('{"projects":"missing-project","target":"build"}')
      );
    });

    it('should warn when no project in a projects filter has the target', () => {
      buildApp1(graphWithDependsOn([{ projects: 'lib*', target: 'typo' }]));

      expect(warnSpy).toHaveBeenCalledWith(
        warning('{"projects":"lib*","target":"typo"}')
      );
    });

    it('should not warn when one project in a projects filter has a target the glob matches', () => {
      buildApp1(graphWithDependsOn([{ projects: 'lib1', target: 'build:*' }]));

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('should not warn for a target with colons that some other project has', () => {
      buildApp1(graphWithDependsOn(['build:prod']));

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('should not warn for a plain target the project lacks', () => {
      buildApp1(graphWithDependsOn(['codegen']));

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('should not warn for a dependencies entry no dependency can run', () => {
      buildApp1(graphWithDependsOn(['^typo:target']));

      expect(warnSpy).not.toHaveBeenCalled();
    });

    it('should leave the project graph entries untouched', () => {
      const graph = graphWithDependsOn([{ target: 'codegen' }]);

      buildApp1(graph);
      buildApp1(graph);

      expect(graph.nodes.app1.data.targets.build.dependsOn).toEqual([
        { target: 'codegen' },
      ]);
      expect(warnSpy).not.toHaveBeenCalled();
    });
  });

  it('should handle dependsOn targets whose names contain glob characters', () => {
    const graph: ProjectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              'test-ci': {
                executor: 'nx:noop',
                dependsOn: [
                  'test-ci--plain.test.ts',
                  'test-ci--src/app/[id]/page.test.ts',
                ],
              },
              'test-ci--plain.test.ts': {
                executor: 'nx:run-commands',
              },
              'test-ci--src/app/[id]/page.test.ts': {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [],
      },
    };
    const taskGraph = createTaskGraph(
      graph,
      {},
      ['app1'],
      ['test-ci'],
      null,
      {}
    );
    expect(taskGraph.dependencies['app1:test-ci']).toEqual([
      { id: 'app1:test-ci--plain.test.ts' },
      { id: 'app1:test-ci--src/app/[id]/page.test.ts' },
    ]);
  });

  it('should handle negative patterns in dependsOn', () => {
    const graph: ProjectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
                dependsOn: [{ target: 'build', projects: '!lib1' }],
              },
            },
          },
        },
        lib1: {
          name: 'lib1',
          type: 'lib',
          data: {
            root: 'lib1-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        lib2: {
          name: 'lib2',
          type: 'lib',
          data: {
            root: 'lib2-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
              foo: {
                executor: 'nx:noop',
                dependsOn: [
                  {
                    target: 'build',
                    projects: ['lib*', '!lib1'],
                  },
                ],
              },
            },
          },
        },
        lib3: {
          name: 'lib3',
          type: 'lib',
          data: {
            root: 'lib3-root',
            targets: {
              build: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [],
      },
    };
    const taskGraph = createTaskGraph(graph, {}, ['app1'], ['build'], null, {});
    expect(taskGraph.tasks).toHaveProperty('app1:build');
    expect(taskGraph.tasks).not.toHaveProperty('lib1:build');
    expect(taskGraph.tasks).toHaveProperty('lib2:build');
    expect(taskGraph.dependencies['app1:build']).toEqual([
      { id: 'lib2:build' },
      { id: 'lib3:build' },
    ]);
    const taskGraph2 = createTaskGraph(graph, {}, ['lib2'], ['foo'], null, {});
    expect(taskGraph2.tasks).toHaveProperty('lib2:foo');
    expect(taskGraph2.dependencies['lib2:foo']).toEqual([
      { id: 'lib2:build' },
      { id: 'lib3:build' },
    ]);
  });

  it('should handle multiple dependsOn task groups', () => {
    const taskGraph = createTaskGraph(
      {
        nodes: {
          a: {
            name: 'a',
            type: 'app',
            data: {
              root: 'a-root',
              targets: {
                deploy: {
                  executor: 'nx:run-commands',
                  dependsOn: [{ target: 'build' }],
                },
                build: {
                  executor: 'nx:run-commands',
                  dependsOn: [{ target: 'compile' }],
                },
                compile: {
                  executor: 'nx:run-commands',
                  dependsOn: ['^compile'],
                },
              },
            },
          },
          b: {
            name: 'b',
            type: 'lib',
            data: {
              root: 'b-root',
              targets: {
                deploy: {
                  executor: 'nx:run-commands',
                  dependsOn: [{ target: 'build' }],
                },
                build: {
                  executor: 'nx:run-commands',
                  dependsOn: [{ target: 'compile' }],
                },
                compile: {
                  executor: 'nx:run-commands',
                  dependsOn: ['^compile'],
                },
              },
            },
          },
          c: {
            name: 'c',
            type: 'lib',
            data: {
              root: 'c-root',
              targets: {
                deploy: {
                  executor: 'nx:run-commands',
                  dependsOn: [{ target: 'build' }],
                },
                build: {
                  executor: 'nx:run-commands',
                  dependsOn: [{ target: 'compile' }],
                },
                compile: {
                  executor: 'nx:run-commands',
                  dependsOn: ['^compile'],
                },
              },
            },
          },
          d: {
            name: 'd',
            type: 'lib',
            data: {
              root: 'd-root',
              targets: {
                deploy: {
                  executor: 'nx:run-commands',
                  dependsOn: [{ target: 'build' }],
                },
                build: {
                  executor: 'nx:run-commands',
                  dependsOn: [{ target: 'compile' }],
                },
                compile: {
                  executor: 'nx:run-commands',
                  dependsOn: ['^compile'],
                },
              },
            },
          },
        },
        dependencies: {
          a: [],
          b: [
            {
              source: 'b',
              target: 'd',
              type: 'static',
            },
          ],
          c: [
            {
              source: 'c',
              target: 'd',
              type: 'static',
            },
          ],
          d: [],
        },
      },
      {},
      ['a', 'b'],
      ['deploy'],
      null,
      {}
    );

    expect(taskGraph.dependencies['a:deploy']).toEqual([{ id: 'a:build' }]);
    expect(taskGraph.dependencies['a:build']).toEqual([{ id: 'a:compile' }]);
    expect(taskGraph.dependencies['a:compile']).toEqual([]);
    expect(taskGraph.dependencies['b:deploy']).toEqual([{ id: 'b:build' }]);
    expect(taskGraph.dependencies['b:build']).toEqual([{ id: 'b:compile' }]);
    expect(taskGraph.dependencies['b:compile']).toEqual([{ id: 'd:compile' }]);
    expect(taskGraph.dependencies['d:compile']).toEqual([]);
  });

  it('should handle deep dependsOn groups', () => {
    const taskGraph = createTaskGraph(
      new GraphBuilder()
        .addProjectConfiguration({
          name: 'app-1',
          targets: {
            deploy: {
              executor: 'foo',
              dependsOn: ['build'],
            },
            build: {
              executor: 'foo',
              dependsOn: ['^build', 'codegen'],
            },
            codegen: {
              executor: 'foo',
            },
          },
        })
        .addProjectConfiguration({
          name: 'app-2',
          targets: {
            deploy: {
              executor: 'foo',
              dependsOn: ['build'],
            },
            build: {
              executor: 'foo',
              dependsOn: [
                '^build',
                {
                  target: 'codegen',
                  params: 'forward',
                },
              ],
            },
            codegen: {
              executor: 'foo',
            },
          },
        })
        .addProjectConfiguration({
          name: 'app-3',
          targets: {
            deploy: {
              executor: 'foo',
              dependsOn: ['build'],
            },
            build: {
              executor: 'foo',
              dependsOn: [
                '^build',
                {
                  target: 'codegen',
                  params: 'forward',
                },
              ],
            },
            codegen: {
              executor: 'foo',
            },
          },
        })
        .addProjectConfiguration({
          name: 'lib-1',
          targets: {
            build: {
              executor: 'foo',
              dependsOn: ['^build', 'codegen'],
            },
            codegen: {
              executor: 'foo',
            },
          },
        })
        .addProjectConfiguration({
          name: 'lib-2',
          targets: {
            build: {
              executor: 'foo',
              dependsOn: ['^build', 'codegen'],
            },
            codegen: {
              executor: 'foo',
            },
          },
        })
        .addDependencies({
          'app-1': ['lib-1'],
          'app-2': ['lib-2'],
          'app-3': ['lib-2'],
          'lib-1': ['lib-2'],
          'lib-2': [],
        })
        .build(),
      {},
      ['app-1', 'app-2', 'app-3'],
      ['deploy', 'test'],
      null,
      {},
      false
    );

    expect(taskGraph.dependencies).toMatchInlineSnapshot(`
      {
        "app-1:build": [
          {
            "id": "lib-1:build",
          },
          {
            "id": "app-1:codegen",
          },
        ],
        "app-1:codegen": [],
        "app-1:deploy": [
          {
            "id": "app-1:build",
          },
        ],
        "app-2:build": [
          {
            "id": "lib-2:build",
          },
          {
            "id": "app-2:codegen",
          },
        ],
        "app-2:codegen": [],
        "app-2:deploy": [
          {
            "id": "app-2:build",
          },
        ],
        "app-3:build": [
          {
            "id": "lib-2:build",
          },
          {
            "id": "app-3:codegen",
          },
        ],
        "app-3:codegen": [],
        "app-3:deploy": [
          {
            "id": "app-3:build",
          },
        ],
        "lib-1:build": [
          {
            "id": "lib-2:build",
          },
          {
            "id": "lib-1:codegen",
          },
        ],
        "lib-1:codegen": [],
        "lib-2:build": [
          {
            "id": "lib-2:codegen",
          },
        ],
        "lib-2:codegen": [],
      }
    `);
  });

  it('should handle mulitple projects that are dependent on each other (app1->app2->app3->app4)', () => {
    projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
                dependsOn: ['precompiple', '^precompile'],
              },
            },
          },
        },
        app2: {
          name: 'app2',
          type: 'app',
          data: {
            root: 'app2-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
                dependsOn: ['precompiple', '^precompile'],
              },
            },
          },
        },
        app3: {
          name: 'app3',
          type: 'app',
          data: {
            root: 'app3-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
                dependsOn: ['precompiple', '^precompile'],
              },
            },
          },
        },
        app4: {
          name: 'app4',
          type: 'app',
          data: {
            root: 'app4-root',
            targets: {
              precompile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [{ source: 'app1', target: 'app2', type: 'implicit' }],
        app2: [{ source: 'app2', target: 'app3', type: 'implicit' }],
        app3: [{ source: 'app3', target: 'app4', type: 'implicit' }],
      },
    };

    let taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['app1'],
      ['compile'],
      'development',
      {
        __overrides_unparsed__: [],
      }
    );
    expect(taskGraph).toEqual({
      roots: ['app4:precompile'],
      tasks: {
        'app1:compile': {
          id: 'app1:compile',
          target: {
            project: 'app1',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app1-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app4:precompile': {
          id: 'app4:precompile',
          target: {
            project: 'app4',
            target: 'precompile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app4-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app1:compile': [{ id: 'app4:precompile' }],
        'app4:precompile': [],
      },
      continuousDependencies: {
        'app1:compile': [],
        'app4:precompile': [],
      },
    });

    taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['app2', 'app3'],
      ['compile'],
      'development',
      {
        __overrides_unparsed__: [],
      }
    );
    expect(taskGraph).toEqual({
      roots: ['app4:precompile'],
      tasks: {
        'app2:compile': {
          id: 'app2:compile',
          target: {
            project: 'app2',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app2-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app3:compile': {
          id: 'app3:compile',
          target: {
            project: 'app3',
            target: 'compile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app3-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
        'app4:precompile': {
          id: 'app4:precompile',
          target: {
            project: 'app4',
            target: 'precompile',
          },
          outputs: [],
          overrides: {
            __overrides_unparsed__: [],
          },
          projectRoot: 'app4-root',
          cache: false,
          parallelism: true,
          continuous: false,
        },
      },
      dependencies: {
        'app2:compile': [{ id: 'app4:precompile' }],
        'app3:compile': [{ id: 'app4:precompile' }],
        'app4:precompile': [],
      },
      continuousDependencies: {
        'app2:compile': [],
        'app3:compile': [],
        'app4:precompile': [],
      },
    });
  });

  it('should handle dependencies with 2 cycles (app1->app2<->app3->app4, app5->app6<->app7->app8)', () => {
    projectGraph = {
      nodes: {
        app1: {
          name: 'app1',
          type: 'app',
          data: {
            root: 'app1-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
                dependsOn: ['precompiple', '^precompile'],
              },
            },
          },
        },
        app2: {
          name: 'app2',
          type: 'app',
          data: {
            root: 'app2-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
                dependsOn: ['precompiple', '^precompile'],
              },
            },
          },
        },
        app3: {
          name: 'app3',
          type: 'app',
          data: {
            root: 'app3-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
                dependsOn: ['precompiple', '^precompile'],
              },
            },
          },
        },
        app4: {
          name: 'app4',
          type: 'app',
          data: {
            root: 'app4-root',
            targets: {
              precompile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
        app5: {
          name: 'app5',
          type: 'app',
          data: {
            root: 'app5-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
                dependsOn: ['precompiple', '^precompile'],
              },
            },
          },
        },
        app6: {
          name: 'app6',
          type: 'app',
          data: {
            root: 'app6-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
                dependsOn: ['precompiple', '^precompile'],
              },
            },
          },
        },
        app7: {
          name: 'app7',
          type: 'app',
          data: {
            root: 'app7-root',
            targets: {
              compile: {
                executor: 'nx:run-commands',
                dependsOn: ['precompiple', '^precompile'],
              },
            },
          },
        },
        app8: {
          name: 'app8',
          type: 'app',
          data: {
            root: 'app8-root',
            targets: {
              precompile: {
                executor: 'nx:run-commands',
              },
            },
          },
        },
      },
      dependencies: {
        app1: [{ source: 'app1', target: 'app2', type: 'implicit' }],
        app2: [{ source: 'app2', target: 'app3', type: 'implicit' }],
        app3: [
          { source: 'app3', target: 'app4', type: 'implicit' },
          { source: 'app3', target: 'app2', type: 'implicit' },
        ],
        app5: [{ source: 'app5', target: 'app6', type: 'implicit' }],
        app6: [{ source: 'app6', target: 'app7', type: 'implicit' }],
        app7: [
          { source: 'app7', target: 'app8', type: 'implicit' },
          { source: 'app7', target: 'app6', type: 'implicit' },
        ],
      },
    };

    let taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['app1', 'app2', 'app3', 'app5', 'app6', 'app7'],
      ['compile'],
      'development',
      {
        __overrides_unparsed__: [],
      }
    );
    expect(taskGraph.dependencies).toEqual({
      'app1:compile': [{ id: 'app4:precompile' }],
      'app2:compile': [{ id: 'app4:precompile' }],
      'app3:compile': [{ id: 'app4:precompile' }],
      'app4:precompile': [],
      'app5:compile': [{ id: 'app8:precompile' }],
      'app6:compile': [{ id: 'app8:precompile' }],
      'app7:compile': [{ id: 'app8:precompile' }],
      'app8:precompile': [],
    });
  });
});

class GraphBuilder {
  nodes: Record<string, ProjectGraphProjectNode> = {};
  deps: Record<string, string[]> = {};

  addProjectConfiguration(
    project: Omit<ProjectConfiguration, 'root'>,
    type?: ProjectGraph['nodes'][string]['type']
  ) {
    const t = type ?? 'lib';
    this.nodes[project.name] = {
      name: project.name,
      type: t,
      data: { ...project, root: `${t}/${project.name}` },
    };
    return this;
  }

  addDependencies(deps: Record<string, string[]>) {
    for (const source of Object.keys(deps)) {
      if (!this.deps[source]) {
        this.deps[source] = [];
      }
      this.deps[source].push(...deps[source]);
    }
    return this;
  }

  build(): ProjectGraph {
    return {
      nodes: this.nodes,
      dependencies: Object.fromEntries(
        Object.entries(this.deps).map(([k, v]) => [
          k,
          v.map((d) => ({ source: k, target: d, type: 'static' })),
        ])
      ),
      externalNodes: {},
    };
  }
}

describe('waitFor', () => {
  const serve = { executor: 'nx:run-commands', continuous: true };
  const build = { executor: 'nx:run-commands' };

  function graphFor(
    dependsOn: TargetConfiguration['dependsOn'],
    targets: Record<string, Record<string, TargetConfiguration>>,
    dependencies: Record<string, string[]> = {}
  ) {
    const builder = new GraphBuilder().addDependencies(dependencies);
    for (const [name, projectTargets] of Object.entries(targets)) {
      builder.addProjectConfiguration({ name, targets: projectTargets });
    }
    const projectGraph = builder.build();
    projectGraph.nodes.e2e.data.targets.e2e = { ...build, dependsOn };
    return createTaskGraph(projectGraph, {}, ['e2e'], ['e2e'], undefined, {});
  }

  function continuousEdges(...args: Parameters<typeof graphFor>) {
    return graphFor(...args).continuousDependencies['e2e:e2e'];
  }

  it('records ready only on the edges whose entry asks for it', () => {
    expect(
      continuousEdges(
        [
          { projects: ['app'], target: 'serve', waitFor: 'ready' },
          { projects: ['api'], target: 'serve' },
          { projects: ['db'], target: 'serve', waitFor: 'started' },
        ],
        { e2e: {}, app: { serve }, api: { serve }, db: { serve } }
      )
    ).toEqual([
      { id: 'app:serve', waitFor: 'ready' },
      { id: 'api:serve' },
      { id: 'db:serve' },
    ]);
  });

  it('lets a ready entry win over a plain one reaching the same task, in either order', () => {
    const plain = { projects: ['app'], target: 'serve' };
    const ready = { dependencies: true, target: 'serve', waitFor: 'ready' };
    const targets = { e2e: {}, app: { serve } };
    const dependencies = { e2e: ['app'] };
    expect(continuousEdges([plain, ready], targets, dependencies)).toEqual([
      { id: 'app:serve', waitFor: 'ready' },
    ]);
    expect(continuousEdges([ready, plain], targets, dependencies)).toEqual([
      { id: 'app:serve', waitFor: 'ready' },
    ]);
  });

  it('lets a ready entry win over a plain one reaching the same task through a dependency without the target, in either order', () => {
    const plain = { dependencies: true, target: 'serve' };
    const ready = { dependencies: true, target: 'serve', waitFor: 'ready' };
    const targets = { e2e: {}, lib: {}, app: { serve } };
    const dependencies = { e2e: ['lib'], lib: ['app'] };
    expect(continuousEdges([plain, ready], targets, dependencies)).toEqual([
      { id: 'app:serve', waitFor: 'ready' },
    ]);
    expect(continuousEdges([ready, plain], targets, dependencies)).toEqual([
      { id: 'app:serve', waitFor: 'ready' },
    ]);
  });

  it('keeps ready on an edge reached through a dependency without the target', () => {
    expect(
      continuousEdges(
        ['^build', { dependencies: true, target: 'serve', waitFor: 'ready' }],
        { e2e: {}, lib: { serve }, app: { build, serve } },
        { e2e: ['lib'], lib: ['app'] }
      )
    ).toEqual([
      { id: 'app:serve', waitFor: 'ready' },
      { id: 'lib:serve', waitFor: 'ready' },
    ]);
  });

  it('keeps ready on a self edge reached through a project cycle', () => {
    expect(
      continuousEdges(
        [{ dependencies: true, target: 'serve', waitFor: 'ready' }],
        { e2e: { serve }, lib: {} },
        { e2e: ['lib'], lib: ['e2e'] }
      )
    ).toEqual([{ id: 'e2e:serve', waitFor: 'ready' }]);
  });

  it('lets projects win over dependencies in one entry', () => {
    expect(
      continuousEdges(
        [
          {
            projects: ['app'],
            dependencies: true,
            target: 'serve',
            waitFor: 'ready',
          },
          { projects: ['lib'], target: 'serve' },
        ],
        { e2e: {}, lib: { serve }, app: { serve } },
        { e2e: ['lib'] }
      )
    ).toEqual([{ id: 'app:serve', waitFor: 'ready' }, { id: 'lib:serve' }]);
  });

  it('leaves a started edge alone when the ready entry stops at a closer dependency', () => {
    expect(
      continuousEdges(
        [
          { dependencies: true, target: 'serve', waitFor: 'ready' },
          { projects: ['app'], target: 'serve' },
        ],
        { e2e: {}, lib: { serve }, app: { serve } },
        { e2e: ['lib'], lib: ['app'] }
      )
    ).toEqual([{ id: 'lib:serve', waitFor: 'ready' }, { id: 'app:serve' }]);
  });

  it('keeps ready on an edge reached through a project cycle', () => {
    expect(
      continuousEdges(
        [
          { dependencies: true, target: 'serve', waitFor: 'ready' },
          { projects: ['app'], target: 'serve' },
        ],
        { e2e: {}, lib: {}, app: { serve } },
        { e2e: ['lib'], lib: ['e2e', 'app'] }
      )
    ).toEqual([{ id: 'app:serve', waitFor: 'ready' }]);
  });

  it('records ready only on continuous edges of a wildcard target', () => {
    const taskGraph = graphFor(
      [{ projects: ['app'], target: 'serve*', waitFor: 'ready' }],
      { e2e: {}, app: { serve, 'serve-static': build } }
    );
    expect(taskGraph.continuousDependencies['e2e:e2e']).toEqual([
      { id: 'app:serve', waitFor: 'ready' },
    ]);
    expect(taskGraph.dependencies['e2e:e2e']).toEqual([
      { id: 'app:serve-static' },
    ]);
  });
});

describe('filterDummyTasks', () => {
  it('should filter out dummy tasks', () => {
    const dependencies = {
      'app1:compile': [{ id: 'app2:__nx_dummy_task__' }],
      'app2:__nx_dummy_task__': [{ id: 'app3:__nx_dummy_task__' }],
      'app3:__nx_dummy_task__': [{ id: 'app4:__nx_dummy_task__' }],
      'app4:__nx_dummy_task__': [{ id: 'app5:build' }],
      'app5:build': [],
    };
    filterDummyTasks(dependencies);
    expect(dependencies).toEqual({
      'app1:compile': [{ id: 'app5:build' }],
      'app5:build': [],
    });
  });

  it('keeps real dependencies reached through dummy tasks that lead into a cycle', () => {
    const dependencies = {
      'app:build': [{ id: 'x:__nx_dummy_task__' }],
      'x:__nx_dummy_task__': [
        { id: 'y:__nx_dummy_task__' },
        { id: 'libA:build' },
      ],
      'y:__nx_dummy_task__': [
        { id: 'z:__nx_dummy_task__' },
        { id: 'libB:build' },
      ],
      'z:__nx_dummy_task__': [{ id: 'y:__nx_dummy_task__' }],
      'libA:build': [],
      'libB:build': [],
    };
    filterDummyTasks(dependencies);
    expect(dependencies).toEqual({
      'app:build': [{ id: 'libB:build' }, { id: 'libA:build' }],
      'libA:build': [],
      'libB:build': [],
    });
  });

  it('drops only the edge through dummy tasks that closes a cycle of real tasks', () => {
    const dependencies = {
      'a:build': [{ id: 'x:__nx_dummy_task__' }, { id: 'lib:build' }],
      'x:__nx_dummy_task__': [{ id: 'b:build' }],
      'b:build': [{ id: 'y:__nx_dummy_task__' }],
      'y:__nx_dummy_task__': [{ id: 'a:build' }, { id: 'lib:build' }],
      'lib:build': [],
    };
    filterDummyTasks(dependencies);
    expect(dependencies).toEqual({
      'a:build': [{ id: 'b:build' }, { id: 'lib:build' }],
      'b:build': [{ id: 'lib:build' }],
      'lib:build': [],
    });
  });

  it('drops the edge through dummy tasks when a direct edge closes the cycle', () => {
    const dependencies = {
      'a:build': [{ id: 'x:__nx_dummy_task__' }],
      'x:__nx_dummy_task__': [{ id: 'b:build' }],
      'b:build': [{ id: 'a:build' }],
    };
    filterDummyTasks(dependencies);
    expect(dependencies).toEqual({
      'a:build': [],
      'b:build': [{ id: 'a:build' }],
    });
  });

  it('leaves a cycle of direct edges for the cycle check to report', () => {
    const dependencies = {
      'a:build': [{ id: 'b:build' }],
      'b:build': [{ id: 'x:__nx_dummy_task__' }, { id: 'a:build' }],
      'x:__nx_dummy_task__': [{ id: 'a:build' }],
    };
    filterDummyTasks(dependencies);
    expect(dependencies).toEqual({
      'a:build': [{ id: 'b:build' }],
      'b:build': [{ id: 'a:build' }],
    });
  });

  it('should keep real dependencies behind a cycle of dummy tasks', () => {
    const dependencies = {
      'app1:compile': [{ id: 'app2:__nx_dummy_task__' }],
      'app2:__nx_dummy_task__': [{ id: 'app3:__nx_dummy_task__' }],
      'app3:__nx_dummy_task__': [
        { id: 'app4:__nx_dummy_task__' },
        { id: 'app2:__nx_dummy_task__' },
      ],
      'app4:__nx_dummy_task__': [{ id: 'app5:build' }],
      'app5:build': [],
    };
    filterDummyTasks(dependencies);
    expect(dependencies).toEqual({
      'app1:compile': [{ id: 'app5:build' }],
      'app5:build': [],
    });
  });

  it('should keep real dependencies behind 2 cycles of dummy tasks', () => {
    const dependencies = {
      'app1:compile': [{ id: 'app2:__nx_dummy_task__' }],
      'app2:__nx_dummy_task__': [{ id: 'app3:__nx_dummy_task__' }],
      'app3:__nx_dummy_task__': [
        { id: 'app4:__nx_dummy_task__' },
        { id: 'app2:__nx_dummy_task__' },
      ],
      'app4:__nx_dummy_task__': [{ id: 'app5:build' }],
      'app5:build': [],
      'app5:compile': [{ id: 'app6:__nx_dummy_task__' }],
      'app6:__nx_dummy_task__': [{ id: 'app7:__nx_dummy_task__' }],
      'app7:__nx_dummy_task__': [
        { id: 'app8:precompile' },
        { id: 'app6:__nx_dummy_task__' },
      ],
      'app8:precompile': [],
    };
    filterDummyTasks(dependencies);
    expect(dependencies).toEqual({
      'app1:compile': [{ id: 'app5:build' }],
      'app5:build': [],
      'app5:compile': [{ id: 'app8:precompile' }],
      'app8:precompile': [],
    });
  });

  it('should filter out dummy tasks with a large list of dependencies without cycles', () => {
    const dependencies = {
      'app1:compile': [{ id: 'app2:__nx_dummy_task__' }],
      'app2:__nx_dummy_task__': [{ id: 'app3:__nx_dummy_task__' }],
      'app3:__nx_dummy_task__': [{ id: 'app4:precompile' }],
      'app4:precompile': [{ id: 'app5:build' }],
      'app5:build': [{ id: 'app6:__nx_dummy_task__' }],
      'app6:__nx_dummy_task__': [{ id: 'app7:__nx_dummy_task__' }],
      'app7:__nx_dummy_task__': [{ id: 'app8:precompile' }],
      'app8:precompile': [
        { id: 'app9:__nx_dummy_task__' },
        { id: 'app10:build' },
      ],
      'app9:__nx_dummy_task__': [{ id: 'app10:__nx_dummy_task__' }],
      'app10:__nx_dummy_task__': [{ id: 'app11:__nx_dummy_task__' }],
      'app10:build': [{ id: 'app11:__nx_dummy_task__' }],
      'app11:__nx_dummy_task__': [{ id: 'app12:__nx_dummy_task__' }],
      'app12:__nx_dummy_task__': [{ id: 'app13:__nx_dummy_task__' }],
      'app13:__nx_dummy_task__': [{ id: 'app14:__nx_dummy_task__' }],
      'app14:__nx_dummy_task__': [{ id: 'app15:__nx_dummy_task__' }],
      'app15:__nx_dummy_task__': [{ id: 'app16:__nx_dummy_task__' }],
      'app16:__nx_dummy_task__': [{ id: 'app17:__nx_dummy_task__' }],
      'app17:__nx_dummy_task__': [{ id: 'app18:__nx_dummy_task__' }],
      'app18:__nx_dummy_task__': [{ id: 'app19:__nx_dummy_task__' }],
      'app19:__nx_dummy_task__': [{ id: 'app20:__nx_dummy_task__' }],
      'app20:__nx_dummy_task__': [{ id: 'app21:build' }],
      'app21:build': [],
    };
    filterDummyTasks(dependencies);
    expect(dependencies).toEqual({
      'app1:compile': [{ id: 'app4:precompile' }],
      'app4:precompile': [{ id: 'app5:build' }],
      'app5:build': [{ id: 'app8:precompile' }],
      'app8:precompile': [{ id: 'app21:build' }, { id: 'app10:build' }],
      'app10:build': [{ id: 'app21:build' }],
      'app21:build': [],
    });
  });
});

describe('getNonDummyDeps', () => {
  it('should return the non dummy dependencies', () => {
    const dependencies = {
      'app1:compile': [{ id: 'app2:__nx_dummy_task__' }],
      'app2:__nx_dummy_task__': [{ id: 'app3:__nx_dummy_task__' }],
      'app3:__nx_dummy_task__': [{ id: 'app4:__nx_dummy_task__' }],
      'app4:__nx_dummy_task__': [{ id: 'app5:build' }],
      'app5:build': [],
    };
    expect(
      getNonDummyDeps(
        { id: 'app2:__nx_dummy_task__' },
        dependencies,
        new Set(['app1:compile'])
      )
    ).toEqual([{ id: 'app5:build' }]);
  });

  it('should return the non dummy dependencies through a cycle of dummy tasks', () => {
    const dependencies = {
      'app1:compile': [{ id: 'app2:__nx_dummy_task__' }],
      'app2:__nx_dummy_task__': [
        { id: 'app3:__nx_dummy_task__' },
        { id: 'app8:precompile' },
        { id: 'app5:build' },
      ],
      'app3:__nx_dummy_task__': [
        { id: 'app2:__nx_dummy_task__' },
        { id: 'app4:precompile' },
      ],
      'app4:precompile': [{ id: 'app5:build' }],
      'app5:build': [{ id: 'app6:__nx_dummy_task__' }],
      'app6:__nx_dummy_task__': [
        { id: 'app7:__nx_dummy_task__' },
        { id: 'app1:compile' },
      ],
      'app7:__nx_dummy_task__': [{ id: 'app8:precompile' }],
      'app8:precompile': [],
    };
    expect(
      getNonDummyDeps({ id: 'app2:__nx_dummy_task__' }, dependencies)
    ).toEqual([
      { id: 'app4:precompile' },
      { id: 'app8:precompile' },
      { id: 'app5:build' },
    ]);
    expect(
      getNonDummyDeps({ id: 'app3:__nx_dummy_task__' }, dependencies)
    ).toEqual([
      { id: 'app8:precompile' },
      { id: 'app5:build' },
      { id: 'app4:precompile' },
    ]);
    expect(
      getNonDummyDeps({ id: 'app6:__nx_dummy_task__' }, dependencies)
    ).toEqual([{ id: 'app8:precompile' }, { id: 'app1:compile' }]);
  });

  it('should handle a long list of dependencies without cycle', () => {
    const dependencies = {
      'app1:compile': [{ id: 'app2:__nx_dummy_task__' }],
      'app2:__nx_dummy_task__': [{ id: 'app3:__nx_dummy_task__' }],
      'app3:__nx_dummy_task__': [{ id: 'app4:precompile' }],
      'app4:precompile': [{ id: 'app5:build' }],
      'app5:build': [{ id: 'app6:__nx_dummy_task__' }],
      'app6:__nx_dummy_task__': [{ id: 'app7:__nx_dummy_task__' }],
      'app7:__nx_dummy_task__': [{ id: 'app8:precompile' }],
      'app8:precompile': [
        { id: 'app9:__nx_dummy_task__' },
        { id: 'app10:build' },
      ],
      'app9:__nx_dummy_task__': [{ id: 'app10:__nx_dummy_task__' }],
      'app10:__nx_dummy_task__': [{ id: 'app11:__nx_dummy_task__' }],
      'app10:build': [{ id: 'app11:__nx_dummy_task__' }],
      'app11:__nx_dummy_task__': [{ id: 'app12:__nx_dummy_task__' }],
      'app12:__nx_dummy_task__': [{ id: 'app13:__nx_dummy_task__' }],
      'app13:__nx_dummy_task__': [{ id: 'app14:__nx_dummy_task__' }],
      'app14:__nx_dummy_task__': [{ id: 'app15:__nx_dummy_task__' }],
      'app15:__nx_dummy_task__': [{ id: 'app16:__nx_dummy_task__' }],
      'app16:__nx_dummy_task__': [{ id: 'app17:__nx_dummy_task__' }],
      'app17:__nx_dummy_task__': [{ id: 'app18:__nx_dummy_task__' }],
      'app18:__nx_dummy_task__': [{ id: 'app19:__nx_dummy_task__' }],
      'app19:__nx_dummy_task__': [{ id: 'app20:__nx_dummy_task__' }],
      'app20:__nx_dummy_task__': [{ id: 'app21:build' }],
      'app21:build': [],
    };
    expect(
      getNonDummyDeps({ id: 'app2:__nx_dummy_task__' }, dependencies)
    ).toEqual([{ id: 'app4:precompile' }]);
    expect(
      getNonDummyDeps({ id: 'app9:__nx_dummy_task__' }, dependencies)
    ).toEqual([{ id: 'app21:build' }]);
  });
});

describe('createTaskGraphWithDependencyOverrides', () => {
  const build = (dependsOn?: any[]) => ({
    executor: 'nx:run-commands',
    ...(dependsOn ? { dependsOn } : {}),
  });
  const node = (name: string, targets: Record<string, any>) => ({
    name,
    type: 'lib' as const,
    data: { root: `libs/${name}`, targets },
  });
  const edge = (source: string, target: string) => ({
    source,
    target,
    type: 'static',
  });
  const cli = { flag: true, __overrides_unparsed__: ['--flag'] };

  // app -> mid -> lib, where mid has no build target.
  function graphWith(appDependsOn: any[]): ProjectGraph {
    return {
      nodes: {
        app: node('app', { build: build(appDependsOn) }),
        mid: node('mid', { lint: build() }),
        lib: node('lib', { build: build() }),
      },
      dependencies: {
        app: [edge('app', 'mid')],
        mid: [edge('mid', 'lib')],
        lib: [],
      },
    };
  }

  it('builds the same graph createTaskGraph does', () => {
    const graph = graphWith(['^build']);
    const { taskGraph } = createTaskGraphWithDependencyOverrides(
      graph,
      {},
      ['app', 'lib'],
      ['build'],
      undefined,
      cli
    );
    expect(taskGraph).toEqual(
      createTaskGraph(graph, {}, ['app', 'lib'], ['build'], undefined, cli)
    );
  });

  // lib:build is created as initial here, so it holds the CLI overrides, but
  // the edge records what it would get as app:build's dependency. The edge
  // crosses mid, which has no build, and is recorded against app:build.
  it('records what each edge would give its task, even one that already exists', () => {
    const { taskGraph, dependencyOverrides } =
      createTaskGraphWithDependencyOverrides(
        graphWith(['^build']),
        {},
        ['app', 'lib'],
        ['build'],
        undefined,
        cli
      );
    expect(taskGraph.tasks['lib:build'].overrides).toEqual(cli);
    expect(dependencyOverrides['lib:build']).toEqual([
      { from: 'app:build', overrides: { __overrides_unparsed__: [] } },
    ]);
    expect(dependencyOverrides['app:build']).toBeUndefined();
  });

  it('records forwarded params as the CLI overrides', () => {
    const { dependencyOverrides } = createTaskGraphWithDependencyOverrides(
      graphWith([{ dependencies: true, target: 'build', params: 'forward' }]),
      {},
      ['app'],
      ['build'],
      undefined,
      cli
    );
    expect(dependencyOverrides['lib:build']).toEqual([
      { from: 'app:build', overrides: cli },
    ]);
  });
});

describe('filterTaskGraphToSelection', () => {
  const cli = { outputPath: 'dist/custom', __overrides_unparsed__: [] };
  const node = (name: string, targets: Record<string, any>) => ({
    name,
    type: 'lib' as const,
    data: { root: `libs/${name}`, targets },
  });
  const edge = (source: string, target: string) => ({
    source,
    target,
    type: 'static',
  });
  // app and app2 depend on lib; lib's outputs follow its outputPath option.
  const libBuild = {
    executor: 'nx:run-commands',
    options: { outputPath: 'dist/lib' },
    outputs: ['{options.outputPath}'],
  };
  function graph(appBuild: Record<string, unknown>): ProjectGraph {
    return {
      nodes: {
        app: node('app', {
          build: { executor: 'nx:run-commands', ...appBuild },
        }),
        app2: node('app2', {
          build: {
            executor: 'nx:run-commands',
            options: { mode: 'b' },
            dependsOn: [
              { dependencies: true, target: 'build', options: 'forward' },
            ],
          },
        }),
        lib: node('lib', { build: libBuild }),
      },
      dependencies: {
        app: [edge('app', 'lib')],
        app2: [edge('app2', 'lib')],
        lib: [],
      },
    };
  }

  function filtered(
    projectGraph: ProjectGraph,
    candidates: string[],
    initial: string[]
  ) {
    const { taskGraph, dependencyOverrides } =
      createTaskGraphWithDependencyOverrides(
        projectGraph,
        {},
        candidates,
        ['build'],
        undefined,
        cli
      );
    return filterTaskGraphToSelection(
      projectGraph,
      taskGraph,
      dependencyOverrides,
      new Set(initial),
      new Set([...initial, 'lib:build'])
    );
  }

  // lib:build is initial in the full graph, so it took the CLI outputPath. The
  // run builds it only as app:build's dependency, which does not forward it.
  it('matches building from the initial tasks and pruning', () => {
    const projectGraph = graph({ dependsOn: ['^build'] });
    const expected = pruneToSelectedTasks(
      createTaskGraph(projectGraph, {}, ['app'], ['build'], undefined, cli),
      ['app:build', 'lib:build']
    );

    const result = filtered(projectGraph, ['app', 'lib'], ['app:build']);

    expect(result.tasks).toEqual(expected.tasks);
    expect(result.tasks['lib:build'].outputs).toEqual(['dist/lib']);
    expect(result.dependencies).toEqual(expected.dependencies);
    expect(result.continuousDependencies).toEqual(
      expected.continuousDependencies
    );
    expect([...result.roots].sort()).toEqual([...expected.roots].sort());
  });

  // Which edge creates lib:build depends on the order createTaskGraph visits
  // them, so edges that disagree leave the graph to be built again.
  it('gives up when the edges into a dependency disagree', () => {
    const projectGraph = graph({
      options: { mode: 'a' },
      dependsOn: [{ dependencies: true, target: 'build', options: 'forward' }],
    });
    expect(
      filtered(
        projectGraph,
        ['app', 'app2', 'lib'],
        ['app:build', 'app2:build']
      )
    ).toBeUndefined();
  });

  // b and c form a cycle without the target, so the dummy tasks standing in
  // for them are dropped, yet the run still reaches x:build through them and
  // x:build's forwarding edge may be the one that creates x:gen. Every edge
  // into x:gen counts, not just those left in the final graph.
  it('counts edges from tasks reached only through a dropped dummy cycle', () => {
    const run = (dependsOn?: any[]) => ({
      executor: 'nx:run-commands',
      options: {},
      ...(dependsOn ? { dependsOn } : {}),
    });
    const projectGraph = {
      nodes: {
        a: node('a', {
          build: run(['^build', { projects: ['x'], target: 'gen' }]),
        }),
        b: node('b', {}),
        c: node('c', {}),
        x: node('x', {
          build: run([{ target: 'gen', params: 'forward' }]),
          gen: run(),
        }),
      },
      dependencies: {
        a: [edge('a', 'b')],
        b: [edge('b', 'c')],
        c: [edge('c', 'b'), edge('c', 'x')],
        x: [],
      },
    } as ProjectGraph;
    const { taskGraph, dependencyOverrides } =
      createTaskGraphWithDependencyOverrides(
        projectGraph,
        {},
        ['a'],
        ['build'],
        undefined,
        cli
      );
    const keep = new Set(['a:build', 'x:gen']);

    const result = filterTaskGraphToSelection(
      projectGraph,
      taskGraph,
      dependencyOverrides,
      new Set(['a:build']),
      keep
    );

    const expected = pruneToSelectedTasks(
      createTaskGraph(projectGraph, {}, ['a'], ['build'], undefined, cli),
      [...keep]
    );
    expect(result?.tasks ?? expected.tasks).toEqual(expected.tasks);
  });
});

describe('dependsOn with inputs: false', () => {
  function graphWith(
    e2eDependsOn: ProjectConfiguration['targets'][string]['dependsOn']
  ): ProjectGraph {
    const project = (
      name: string,
      targets: ProjectConfiguration['targets']
    ): ProjectGraphProjectNode => ({
      name,
      type: 'lib',
      data: { root: `${name}-root`, targets },
    });
    return {
      nodes: {
        e2e: project('e2e', {
          e2e: { executor: 'nx:run-commands', dependsOn: e2eDependsOn },
        }),
        shared: project('shared', {}),
        app: project('app', {
          serve: {
            executor: 'nx:run-commands',
            continuous: true,
            dependsOn: [{ projects: ['api'], target: 'serve' }],
          },
          build: { executor: 'nx:run-commands' },
        }),
        api: project('api', {
          serve: { executor: 'nx:run-commands', continuous: true },
        }),
      },
      dependencies: {
        e2e: [{ source: 'e2e', target: 'shared', type: 'static' }],
        shared: [{ source: 'shared', target: 'app', type: 'static' }],
        app: [],
        api: [],
      },
    };
  }

  function build(dependsOn: Parameters<typeof graphWith>[0]) {
    return createTaskGraph(
      graphWith(dependsOn),
      {},
      ['e2e'],
      ['e2e'],
      undefined,
      {
        __overrides_unparsed__: [],
      }
    );
  }

  it('records the edge but still runs the dependency', () => {
    const taskGraph = build([
      { projects: ['app'], target: 'serve', inputs: false },
    ]);
    expect(taskGraph.continuousDependencies).toEqual({
      'e2e:e2e': [{ id: 'app:serve', inputs: false }],
      'app:serve': [{ id: 'api:serve' }],
      'api:serve': [],
    });
  });

  it('keeps the inputs when another entry reaches the dependency with them', () => {
    const taskGraph = build([
      { projects: ['app'], target: 'serve', inputs: false },
      { projects: ['app'], target: 'serve' },
    ]);
    expect(taskGraph.continuousDependencies['e2e:e2e']).toEqual([
      { id: 'app:serve' },
    ]);
  });

  it('carries the option through a project without the target', () => {
    const taskGraph = build([
      { dependencies: true, target: 'serve', inputs: false },
    ]);
    expect(taskGraph.continuousDependencies['e2e:e2e']).toEqual([
      { id: 'app:serve', inputs: false },
    ]);
  });

  it('has no effect on a dependency that is not continuous', () => {
    const taskGraph = build([
      { projects: ['app'], target: 'build', inputs: false },
    ]);
    expect(taskGraph.dependencies['e2e:e2e']).toEqual([{ id: 'app:build' }]);
  });
});
