import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NxJsonConfiguration } from '../../config/nx-json';

// getProjectGlobPatterns reads these from the plugins' recorded capabilities.
vi.mock('../plugins/get-plugins', () => ({
  capabilitiesOfConfiguredPlugins: async () =>
    ['**/project.json', '**/package.json', '**/build.gradle'].map(
      (createNodesPattern) => ({ createNodesPattern })
    ),
}));
// Off unless a test turns it on, so selection runs in-process whatever
// NX_DAEMON the suite happens to run under.
const daemon = vi.hoisted(() => ({
  enabled: vi.fn(() => false),
  selectAffectedTasks: vi.fn(),
}));
vi.mock('../../daemon/client', () => ({ daemonClient: daemon }));
const onDaemon = vi.hoisted(() => ({ isOnDaemon: vi.fn(() => false) }));
vi.mock('../../daemon/is-on-daemon', () => onDaemon);
// Real executor lookups, except for projects a test gives a custom hasher.
const customHashers = vi.hoisted(() => new Set<string>());
vi.mock('../../tasks-runner/utils', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    getExecutorForTask: (task, projects) =>
      customHashers.has(task.target.project)
        ? { hasherFactory: () => ({}) }
        : actual.getExecutorForTask(task, projects),
  };
});
// The real native selection, recording the file map it is handed. A test can
// set the in-process file map's project files; the selection still runs
// without them.
const fileMap = vi.hoisted(() => ({ projectFiles: undefined as unknown }));
vi.mock('../build-project-graph', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    getFileMap: () => ({
      ...actual.getFileMap(),
      rustReferences: fileMap.projectFiles
        ? { projectFiles: fileMap.projectFiles }
        : null,
    }),
  };
});
// Builds the graph for real unless a test stands one in.
const graphBuild = vi.hoisted(() => ({
  next: undefined as undefined | (() => Promise<unknown>),
}));
vi.mock('../project-graph', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    createProjectGraphAsync: (...args: any[]) => {
      const next = graphBuild.next;
      graphBuild.next = undefined;
      return next ? next() : actual.createProjectGraphAsync(...args);
    },
  };
});
const nativeAffectedTasks = vi.hoisted(() => ({
  projectFiles: [] as unknown[],
}));
vi.mock('../../native', async (importOriginal) => {
  const actual = await importOriginal<any>();
  return {
    ...actual,
    affectedTasks: (...args: any[]) => {
      nativeAffectedTasks.projectFiles.push(args[5]);
      return actual.affectedTasks(...args.slice(0, 5));
    },
  };
});
import {
  computeAffectedTasks,
  selectsAffectedTasks,
  taskGranularityRequirement,
} from './affected-tasks';
import {
  DeletedFileChange,
  LockFileChange,
  WholeFileChange,
} from '../file-utils';
import { ProjectGraphError } from '../error-types';
import type { ProjectGraph } from '../../config/project-graph';
import { createTaskGraph } from '../../tasks-runner/create-task-graph';
import { requestedProjects } from '../../tasks-runner/run-command';
import { pruneToSelectedTasks } from '../../tasks-runner/utils';
import {
  closeDbConnection,
  connectToNxDb,
  UltracacheConfigurationStore,
} from '../../native';
import { createHash } from 'crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { JsonDiffType } from '../../utils/json-diff';

/**
 * `app` depends on `lib`. Both roots are real directories in this repo, because
 * the selection distinguishes a config that changed from one that was deleted
 * by asking the filesystem.
 */
function graph(): ProjectGraph {
  return {
    nodes: {
      lib: {
        name: 'lib',
        type: 'lib',
        data: {
          root: 'packages/nx',
          targets: {
            test: {
              executor: 'nx:run-commands',
              cache: true,
              inputs: ['{projectRoot}/src/**/*'],
            },
          },
        },
      },
      app: {
        name: 'app',
        type: 'app',
        data: {
          root: 'packages/js',
          targets: {
            test: {
              executor: 'nx:run-commands',
              cache: true,
              // Narrow on purpose. A stock `default` glob-matches project.json
              // and would mask whether the config reaches the consumer.
              inputs: ['{projectRoot}/src/**/*', '^production'],
            },
          },
        },
      },
    },
    dependencies: {
      app: [{ source: 'app', target: 'lib', type: 'static' }],
      lib: [],
    },
    externalNodes: {},
  } as any;
}

async function affectedFor(files: string[]): Promise<string[]> {
  const result = await computeAffectedTasks({
    projectGraph: graph(),
    nxJson: { namedInputs: { production: ['{projectRoot}/src/**/*'] } } as any,
    targets: ['test'],
    touchedFiles: files.map((file) => ({
      file,
      getChanges: () => [new WholeFileChange()],
    })) as any,
  });
  return [...result.affectedTaskIds].sort();
}

describe('computeAffectedTasks', () => {
  // `nx affected` reads folder contents from the file map the hash uses.
  it("hands the native selection the in-process file map's project files", async () => {
    const projectFiles = {};
    fileMap.projectFiles = projectFiles;
    nativeAffectedTasks.projectFiles = [];
    try {
      await affectedFor(['packages/nx/src/index.ts']);
    } finally {
      fileMap.projectFiles = undefined;
    }
    expect(nativeAffectedTasks.projectFiles).toEqual([projectFiles]);
    expect(nativeAffectedTasks.projectFiles[0]).toBe(projectFiles);
  });

  it('selects a task whose own files changed, and its dependents', async () => {
    expect(await affectedFor(['packages/nx/src/index.ts'])).toEqual([
      'app:test',
      'lib:test',
    ]);
  });

  // `e2e` has no graph edges; it reaches `lib` only through `app`'s dependencies.
  it.each([
    ['packages/nx/src/index.ts', ['app:test', 'e2e:test', 'lib:test']],
    ['packages/js/src/index.ts', ['app:test']],
  ])(
    "follows a project selection's dependencies to %s",
    async (file, expected) => {
      const projectGraph = graph();
      projectGraph.nodes.e2e = {
        name: 'e2e',
        type: 'e2e',
        data: {
          root: 'packages/devkit',
          targets: {
            test: {
              executor: 'nx:run-commands',
              inputs: [
                { input: 'production', projects: 'app', dependencies: true },
              ],
            },
          },
        },
      };
      projectGraph.dependencies.e2e = [];
      const result = await computeAffectedTasks({
        projectGraph,
        nxJson: {
          namedInputs: { production: ['{projectRoot}/src/**/*'] },
        } as any,
        targets: ['test'],
        touchedFiles: [
          { file, getChanges: () => [new WholeFileChange()] },
        ] as any,
      });
      expect([...result.affectedTaskIds].sort()).toEqual(expected);
    }
  );

  /**
   * ProjectConfiguration is spliced into a consumer's plan for each dependency
   * and is real hash entropy, but it resolves to no files, so nothing in the
   * consumer's filesets can match the config file. Seeding only the owning
   * project would leave the consumer running against a stale hash.
   */
  it("selects dependents when a dependency's project config changes", async () => {
    expect(await affectedFor(['packages/nx/package.json'])).toContain(
      'app:test'
    );
  });

  it('collects no reasons unless asked to explain', async () => {
    const result = await computeAffectedTasks({
      projectGraph: graph(),
      nxJson: {
        namedInputs: { production: ['{projectRoot}/src/**/*'] },
      } as any,
      targets: ['test'],
      touchedFiles: [
        {
          file: 'packages/nx/src/index.ts',
          getChanges: () => [new WholeFileChange()],
        },
      ] as any,
    });

    expect([...result.affectedTaskIds].sort()).toEqual([
      'app:test',
      'lib:test',
    ]);
    expect(result.explanation).toBeUndefined();
  });

  it('explains a task reached through a changed project config', async () => {
    const { explanation } = await computeAffectedTasks({
      explain: true,
      projectGraph: graph(),
      nxJson: {
        namedInputs: { production: ['{projectRoot}/src/**/*'] },
      } as any,
      targets: ['test'],
      touchedFiles: [
        {
          file: 'packages/nx/package.json',
          getChanges: () => [new WholeFileChange()],
        },
      ] as any,
    });
    for (const task of ['lib:test', 'app:test']) {
      expect(explanation.affected[task]).toContainEqual({
        kind: 'project-configuration',
        file: 'packages/nx/package.json',
      });
    }
  });

  /**
   * The project the config described is gone from the graph, so no surviving
   * task has a fileset that names it and nothing narrower than everything is
   * sound. Matches `projects_from_project_glob_changes`.
   */
  it('widens to everything when a project config was deleted', async () => {
    const affected = await affectedFor([
      'packages/nx/does-not-exist/project.json',
    ]);
    expect(affected).toEqual(['app:test', 'lib:test']);
  });

  it('explains a deleted project config where nothing narrower applies', async () => {
    const { explanation } = await computeAffectedTasks({
      explain: true,
      projectGraph: graph(),
      nxJson: {
        namedInputs: { production: ['{projectRoot}/src/**/*'] },
      } as any,
      targets: ['test'],
      touchedFiles: [
        {
          file: 'packages/nx/does-not-exist/project.json',
          getChanges: () => [new DeletedFileChange()],
        },
      ] as any,
    });
    expect(explanation.affected['lib:test']).toEqual([
      {
        kind: 'deleted-project-configuration',
        file: 'packages/nx/does-not-exist/project.json',
      },
    ]);
  });

  /**
   * The deletion check uses the plugin globs rather than two hardcoded
   * basenames, so a gradle or dotnet workspace is covered the same way.
   */
  it('treats a deleted plugin-owned config the same as a project.json', async () => {
    const affected = await affectedFor(['packages/nx/gone/build.gradle']);
    expect(affected).toEqual(['app:test', 'lib:test']);
  });

  /**
   * Neither target declares externalDependencies, so each plan hashes every
   * external node, and the default `projectsAffectedByDependencyUpdates` of
   * "all" counts every one as moved.
   */
  it('selects every task hashing all externals when the lockfile changes', async () => {
    expect(await affectedFor(['pnpm-lock.yaml'])).toEqual([
      'app:test',
      'lib:test',
    ]);
  });

  // With no base to diff, the lockfile change moves every npm package; naming
  // each one under every task hashing it would bury the explanation.
  it('explains an unpinned lockfile change once, not per package', async () => {
    const projectGraph = graph();
    projectGraph.externalNodes = Object.fromEntries(
      ['left-pad', 'right-pad'].map((name) => [
        `npm:${name}`,
        {
          type: 'npm',
          name: `npm:${name}`,
          data: { packageName: name, version: '1.0.0' },
        },
      ])
    ) as any;
    projectGraph.nodes.lib.data.targets.test.inputs = [
      { externalDependencies: ['left-pad', 'right-pad'] },
    ] as any;
    const { explanation } = await computeAffectedTasks({
      explain: true,
      projectGraph,
      nxJson: {
        namedInputs: { production: ['{projectRoot}/src/**/*'] },
      } as any,
      targets: ['test'],
      touchedFiles: [
        { file: 'pnpm-lock.yaml', getChanges: () => [new WholeFileChange()] },
      ] as any,
    });
    expect(explanation.affected['lib:test']).toEqual([
      { kind: 'moved-ecosystem', ecosystem: 'npm', file: 'pnpm-lock.yaml' },
    ]);
  });

  // package.json named its package, so only the lockfile moved npm whole.
  it('blames only the file that could not be narrowed', async () => {
    const projectGraph = graph();
    projectGraph.externalNodes = Object.fromEntries(
      ['left-pad', 'right-pad'].map((name) => [
        `npm:${name}`,
        {
          type: 'npm',
          name: `npm:${name}`,
          data: { packageName: name, version: '1.0.0' },
        },
      ])
    ) as any;
    projectGraph.nodes.lib.data.targets.test.inputs = [
      { externalDependencies: ['left-pad', 'right-pad'] },
    ] as any;
    const { explanation } = await computeAffectedTasks({
      explain: true,
      projectGraph,
      nxJson: {
        namedInputs: { production: ['{projectRoot}/src/**/*'] },
      } as any,
      targets: ['test'],
      touchedFiles: [
        {
          file: 'package.json',
          getChanges: () => [
            {
              type: JsonDiffType.Modified,
              path: ['dependencies', 'left-pad'],
              value: { lhs: '1.0.0', rhs: '2.0.0' },
            },
          ],
        },
        { file: 'pnpm-lock.yaml', getChanges: () => [new WholeFileChange()] },
      ] as any,
    });
    expect(explanation.affected['lib:test']).toEqual([
      { kind: 'npm-package', package: 'npm:left-pad', file: 'package.json' },
      { kind: 'moved-ecosystem', ecosystem: 'npm', file: 'pnpm-lock.yaml' },
    ]);
  });

  /**
   * The package a lockfile change moved is matched against the External
   * instructions in each plan, the way a changed path is matched against
   * filesets, so a task only reaches the answer through a package it hashes.
   */
  it('matches a moved package against the externals each task hashes', async () => {
    const lockFile = (version: string, extra: Record<string, any> = {}) =>
      JSON.stringify({
        name: 'test',
        version: '1.0.0',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': {
            name: 'test',
            version: '1.0.0',
            dependencies: { moved: `^${version}`, steady: '^1.0.0' },
          },
          'node_modules/moved': {
            version,
            resolved: `https://registry.npmjs.org/moved/-/moved-${version}.tgz`,
            integrity: `sha512-${version}`,
          },
          'node_modules/steady': {
            version: '1.0.0',
            resolved: 'https://registry.npmjs.org/steady/-/steady-1.0.0.tgz',
            integrity: 'sha512-steady',
          },
          ...extra,
        },
      });
    const external = (name: string, version: string) => ({
      type: 'npm' as const,
      name: `npm:${name}`,
      data: { packageName: name, version, hash: `sha512-${version}` },
    });
    const target = (inputs: any[]) => ({
      test: { executor: 'nx:run-commands', inputs },
    });
    const projectGraph = {
      nodes: {
        uses_moved: {
          name: 'uses_moved',
          type: 'lib',
          data: {
            root: 'packages/nx',
            targets: target([{ externalDependencies: ['moved'] }]),
          },
        },
        uses_steady: {
          name: 'uses_steady',
          type: 'lib',
          data: {
            root: 'packages/js',
            targets: target([{ externalDependencies: ['steady'] }]),
          },
        },
        hashes_all: {
          name: 'hashes_all',
          type: 'lib',
          data: {
            root: 'packages/devkit',
            targets: target(['{projectRoot}/**/*']),
          },
        },
        hashes_none: {
          name: 'hashes_none',
          type: 'lib',
          data: {
            root: 'packages/workspace',
            targets: target([{ externalDependencies: [] }]),
          },
        },
      },
      dependencies: {
        uses_moved: [],
        uses_steady: [],
        hashes_all: [],
        hashes_none: [],
      },
      externalNodes: {
        'npm:moved': external('moved', '2.0.0'),
        'npm:steady': external('steady', '1.0.0'),
      },
    } as any;

    const result = await computeAffectedTasks({
      explain: true,
      projectGraph,
      nxJson: {
        pluginsConfig: {
          '@nx/js': { projectsAffectedByDependencyUpdates: 'auto' },
        },
      } as any,
      targets: ['test'],
      touchedFiles: [
        {
          file: 'package-lock.json',
          getChanges: () => [
            new LockFileChange(lockFile('1.0.0'), lockFile('2.0.0')),
          ],
        },
      ] as any,
    });
    expect([...result.affectedTaskIds].sort()).toEqual([
      'hashes_all:test',
      'uses_moved:test',
    ]);
    expect(result.explanation.affected['uses_moved:test']).toEqual([
      { kind: 'npm-package', package: 'npm:moved', file: 'package-lock.json' },
    ]);
    expect(result.explanation.affected['hashes_all:test']).toEqual([
      { kind: 'external-dependencies', file: 'package-lock.json' },
    ]);
  });

  // The project is named by config, not by an input, so the reason says so.
  it('explains a project projectsAffectedByDependencyUpdates names', async () => {
    const { explanation } = await computeAffectedTasks({
      explain: true,
      projectGraph: graph(),
      nxJson: {
        namedInputs: { production: ['{projectRoot}/src/**/*'] },
        pluginsConfig: {
          '@nx/js': { projectsAffectedByDependencyUpdates: ['lib'] },
        },
      } as any,
      targets: ['test'],
      touchedFiles: [
        {
          file: 'pnpm-lock.yaml',
          getChanges: () => [new WholeFileChange()],
        },
      ] as any,
    });
    expect(explanation.affected['lib:test']).toContainEqual({
      kind: 'lockfile',
      file: 'pnpm-lock.yaml',
    });
  });

  it('selects nothing when the change reaches no input', async () => {
    expect(await affectedFor(['docs/README.md'])).toEqual([]);
  });

  // The denominator is what selection chose among, so an excluded project's
  // tasks are not counted as left out.
  it('counts the requested tasks it chose among, less excluded ones', async () => {
    const explain = async (exclude: string[]) =>
      (
        await computeAffectedTasks({
          explain: true,
          projectGraph: graph(),
          nxJson: {
            namedInputs: { production: ['{projectRoot}/src/**/*'] },
          } as any,
          targets: ['test'],
          touchedFiles: [
            {
              file: 'packages/js/src/index.ts',
              getChanges: () => [new WholeFileChange()],
            },
          ] as any,
          exclude,
        })
      ).explanation.requested;
    expect(await explain([])).toEqual({ targets: ['test'], total: 2 });
    expect(await explain(['lib'])).toEqual({ targets: ['test'], total: 1 });
  });

  it('drops an excluded project from both the selection and what a run keeps', async () => {
    const result = await computeAffectedTasks({
      projectGraph: graph(),
      nxJson: {
        namedInputs: { production: ['{projectRoot}/src/**/*'] },
      } as any,
      targets: ['test'],
      touchedFiles: [
        {
          file: 'packages/nx/src/index.ts',
          getChanges: () => [new WholeFileChange()],
        },
      ] as any,
      exclude: ['lib'],
    });
    expect([...result.affectedTaskIds]).toEqual(['app:test']);
    expect(result.taskSelection.taskIds).toEqual(['app:test']);
  });

  /**
   * Every reason that applies: the input a changed file matched, the affected
   * producer whose outputs a task reads, and the package a dependency change
   * moved, or the file that moved it for a plan hashing every external.
   */
  it('explains each task with what reached it', async () => {
    const explain = async (files: string[]) =>
      (
        await computeAffectedTasks({
          explain: true,
          projectGraph: graph(),
          nxJson: {
            namedInputs: { production: ['{projectRoot}/src/**/*'] },
          } as any,
          targets: ['test'],
          touchedFiles: files.map((file) => ({
            file,
            getChanges: () => [new WholeFileChange()],
          })) as any,
        })
      ).explanation.affected;

    const byFile = await explain(['packages/nx/src/index.ts']);
    expect(byFile['lib:test']).toContainEqual(
      expect.objectContaining({
        kind: 'input-file',
        file: 'packages/nx/src/index.ts',
      })
    );
    // app:test inlines lib's production fileset through ^production, so the
    // same file reaches it as an input rather than through a producer.
    expect(byFile['app:test']).toContainEqual(
      expect.objectContaining({
        kind: 'input-file',
        file: 'packages/nx/src/index.ts',
      })
    );

    // Neither target declares externalDependencies, so each plan hashes every
    // external and the lockfile reaches both directly: no seed, no dependency
    // edge to report.
    const byLockfile = await explain(['pnpm-lock.yaml']);
    for (const task of ['lib:test', 'app:test']) {
      expect(byLockfile[task]).toEqual([
        { kind: 'external-dependencies', file: 'pnpm-lock.yaml' },
      ]);
    }
  });
});

describe('explaining a change carried by a dependency-only task', () => {
  // Under -t build, prebuild is only a dependency, so it is not selected. It
  // is still what the change reached, and the build's reason names it.
  it('lists the producer a reason names, outside the selection', async () => {
    const result = await computeAffectedTasks({
      explain: true,
      projectGraph: {
        nodes: {
          app: {
            name: 'app',
            type: 'app',
            data: {
              root: 'packages/js',
              targets: {
                prebuild: {
                  executor: 'nx:run-commands',
                  inputs: ['{projectRoot}/src/**/*'],
                  outputs: ['{workspaceRoot}/dist/gen'],
                },
                build: {
                  executor: 'nx:run-commands',
                  dependsOn: ['prebuild'],
                  inputs: [{ dependentTasksOutputFiles: '**/*' }],
                },
              },
            },
          },
        },
        dependencies: { app: [] },
        externalNodes: {},
      } as any,
      nxJson: {} as any,
      targets: ['build'],
      touchedFiles: [
        {
          file: 'packages/js/src/index.ts',
          getChanges: () => [new WholeFileChange()],
        },
      ] as any,
    });

    expect(Object.keys(result.explanation.affected)).toEqual(['app:build']);
    expect(result.explanation.affected['app:build']).toEqual([
      { kind: 'dependent-output', producer: 'app:prebuild' },
    ]);
    // Selection's own touched set: the prebuild matched, the build did not.
    expect(result.explanation.touched).toEqual(['app:prebuild']);
    expect(result.explanation.upstream['app:prebuild']).toContainEqual(
      expect.objectContaining({
        kind: 'input-file',
        file: 'packages/js/src/index.ts',
      })
    );
  });
});

describe('a continuous dependency with inputs: false', () => {
  function servedGraph(inputs?: boolean): ProjectGraph {
    return {
      nodes: {
        e2e: {
          name: 'e2e',
          type: 'e2e',
          data: {
            root: 'packages/workspace',
            targets: {
              e2e: {
                executor: 'nx:run-commands',
                inputs: ['{projectRoot}/src/**/*'],
                dependsOn: [{ projects: ['app'], target: 'serve', inputs }],
              },
            },
          },
        },
        app: {
          name: 'app',
          type: 'app',
          data: {
            root: 'packages/js',
            targets: {
              serve: {
                executor: 'nx:run-commands',
                continuous: true,
                inputs: ['{projectRoot}/src/**/*', '^production'],
              },
            },
          },
        },
        feature: {
          name: 'feature',
          type: 'lib',
          data: { root: 'packages/nx', targets: {} },
        },
      },
      dependencies: {
        e2e: [],
        app: [{ source: 'app', target: 'feature', type: 'static' }],
        feature: [],
      },
      externalNodes: {},
    } as any;
  }

  async function select(inputs: boolean | undefined, file: string) {
    return computeAffectedTasks({
      projectGraph: servedGraph(inputs),
      nxJson: {
        namedInputs: { production: ['{projectRoot}/src/**/*'] },
      } as any,
      targets: ['e2e'],
      touchedFiles: [
        { file, getChanges: () => [new WholeFileChange()] },
      ] as any,
    });
  }

  it("selects the dependent through the served app's inputs by default", async () => {
    const result = await select(undefined, 'packages/nx/src/index.ts');
    expect([...result.affectedTaskIds]).toEqual(['e2e:e2e']);
  });

  it("does not select the dependent through the served app's inputs", async () => {
    const result = await select(false, 'packages/nx/src/index.ts');
    expect([...result.affectedTaskIds]).toEqual([]);
  });

  it('still selects the dependent through its own inputs and runs the server', async () => {
    const result = await select(false, 'packages/workspace/src/index.ts');
    expect([...result.affectedTaskIds]).toEqual(['e2e:e2e']);
    // The run hashes from this graph, so it must keep the opt-out.
    expect(result.taskGraph.continuousDependencies['e2e:e2e']).toEqual([
      { id: 'app:serve', inputs: false },
    ]);
  });
});

describe('the run graph selection hands over', () => {
  // app:test depends on lib:test, which only a lib change affects. The run
  // builds from app alone, so lib:test is a dependency there and must not
  // carry the CLI overrides it took as an initial task of the full graph.
  it('is what building from the owning projects and pruning would give', async () => {
    const overrides = {
      watch: false,
      __overrides_unparsed__: ['--watch=false'],
    };
    const extraTargetDependencies = { test: ['^test'] };
    const result = await computeAffectedTasks({
      projectGraph: graph(),
      nxJson: {
        namedInputs: { production: ['{projectRoot}/src/**/*'] },
      } as any,
      targets: ['test'],
      touchedFiles: [
        {
          file: 'packages/js/src/index.ts',
          getChanges: () => [new WholeFileChange()],
        },
      ] as any,
      overrides,
      extraTargetDependencies,
    });
    expect([...result.affectedTaskIds]).toEqual(['app:test']);

    const expected = pruneToSelectedTasks(
      createTaskGraph(
        graph(),
        extraTargetDependencies,
        ['app'],
        ['test'],
        undefined,
        overrides
      ),
      result.taskSelection.taskIds
    );
    expect(result.taskSelection.taskGraph.tasks).toEqual(expected.tasks);
    expect(result.taskSelection.taskGraph.tasks['lib:test'].overrides).toEqual({
      __overrides_unparsed__: [],
    });
    expect(result.taskSelection.taskGraph.dependencies).toEqual(
      expected.dependencies
    );
    // lib:test runs only because app:test needs it.
    expect(result.taskSelection.initiatingTaskIds).toEqual(['app:test']);
  });
});

describe('explaining a touched task outside the selection', () => {
  // prebuild's own input changed, but build only orders after it rather than
  // reading its outputs: it runs as a dependency the change still touched.
  it('lists a touched dependency as touched, not as untouched', async () => {
    const { explanation } = await computeAffectedTasks({
      explain: true,
      projectGraph: {
        nodes: {
          app: {
            name: 'app',
            type: 'app',
            data: {
              root: 'packages/js',
              targets: {
                prebuild: {
                  executor: 'nx:run-commands',
                  inputs: ['{projectRoot}/bin/**/*'],
                },
                build: {
                  executor: 'nx:run-commands',
                  dependsOn: ['prebuild'],
                  inputs: ['{projectRoot}/src/**/*'],
                },
              },
            },
          },
        },
        dependencies: { app: [] },
        externalNodes: {},
      } as any,
      nxJson: {} as any,
      targets: ['build'],
      touchedFiles: ['packages/js/src/index.ts', 'packages/js/bin/nx.ts'].map(
        (file) => ({ file, getChanges: () => [new WholeFileChange()] })
      ) as any,
    });
    expect(explanation.upstream['app:prebuild']).toContainEqual(
      expect.objectContaining({
        kind: 'input-file',
        file: 'packages/js/bin/nx.ts',
      })
    );
    expect(explanation.touched).toContain('app:prebuild');
  });
});

describe('the run graph with --exclude-task-dependencies', () => {
  // The run builds app:test alone, so lib:test must not ride along even
  // though the full graph keeps the edge between two initial tasks.
  it('holds only the selected tasks', async () => {
    const result = await computeAffectedTasks({
      projectGraph: graph(),
      nxJson: {
        namedInputs: { production: ['{projectRoot}/src/**/*'] },
      } as any,
      targets: ['test'],
      touchedFiles: [
        {
          file: 'packages/js/src/index.ts',
          getChanges: () => [new WholeFileChange()],
        },
      ] as any,
      extraTargetDependencies: { test: ['^test'] },
      excludeTaskDependencies: true,
    });
    expect(Object.keys(result.taskSelection.taskGraph.tasks)).toEqual([
      'app:test',
    ]);
  });

  // The flag drops what runs, not what carries a change: lib:build is only a
  // dependency, yet a lib change still reaches app:test through its output.
  it('still selects a consumer through a dependency it does not run', async () => {
    const projectGraph = graph();
    projectGraph.nodes.lib.data.targets = {
      build: {
        executor: 'nx:run-commands',
        inputs: ['{projectRoot}/src/**/*'],
        outputs: ['{workspaceRoot}/dist/lib'],
      },
    };
    projectGraph.nodes.app.data.targets.test = {
      executor: 'nx:run-commands',
      dependsOn: ['^build'],
      inputs: [
        '{projectRoot}/src/**/*',
        { fileset: '{workspaceRoot}/dist/lib/**', includeIgnored: true },
      ],
    } as any;
    const result = await computeAffectedTasks({
      projectGraph,
      nxJson: {} as any,
      targets: ['test'],
      touchedFiles: [
        {
          file: 'packages/nx/src/index.ts',
          getChanges: () => [new WholeFileChange()],
        },
      ] as any,
      excludeTaskDependencies: true,
    });
    expect([...result.affectedTaskIds]).toEqual(['app:test']);
    expect(Object.keys(result.taskSelection.taskGraph.tasks)).toEqual([
      'app:test',
    ]);
  });
});

describe('a requested nx:noop task', () => {
  // `web-e2e:e2e-ci` runs one task per spec file, and `ci:all` groups it
  // from a project of its own.
  function atomizedGraph(): ProjectGraph {
    const atom = (file: string) => ({
      executor: 'nx:run-commands',
      cache: true,
      inputs: [`{projectRoot}/src/${file}`],
    });
    return {
      nodes: {
        'web-e2e': {
          name: 'web-e2e',
          type: 'e2e',
          data: {
            root: 'packages/js',
            targets: {
              'e2e-ci': {
                executor: 'nx:noop',
                cache: true,
                inputs: ['{projectRoot}/**/*'],
                dependsOn: [
                  { target: 'e2e-ci--a', params: 'forward' },
                  { target: 'e2e-ci--b', params: 'forward' },
                ],
              },
              'e2e-ci--a': atom('a.ts'),
              'e2e-ci--b': atom('b.ts'),
            },
          },
        },
        ci: {
          name: 'ci',
          type: 'lib',
          data: {
            root: 'packages/nx',
            targets: {
              all: {
                executor: 'nx:noop',
                inputs: [],
                dependsOn: [{ target: 'e2e-ci', projects: ['web-e2e'] }],
              },
            },
          },
        },
      },
      dependencies: { 'web-e2e': [], ci: [] },
      externalNodes: {},
    } as any;
  }

  const select = (
    file: string,
    targets: string[],
    options: Partial<Parameters<typeof computeAffectedTasks>[0]> = {}
  ) =>
    computeAffectedTasks({
      projectGraph: atomizedGraph(),
      nxJson: {} as any,
      targets,
      touchedFiles: [
        { file, getChanges: () => [new WholeFileChange()] },
      ] as any,
      ...options,
    });

  it('runs only its affected dependencies, in its place', async () => {
    const { taskSelection } = await select('packages/js/src/a.ts', ['e2e-ci']);

    expect(Object.keys(taskSelection.taskGraph.tasks)).toEqual([
      'web-e2e:e2e-ci--a',
    ]);
    expect(taskSelection.taskGraph.roots).toEqual(['web-e2e:e2e-ci--a']);
    expect(taskSelection.initiatingTaskIds).toEqual(['web-e2e:e2e-ci--a']);
    expect(taskSelection.requestedTasks.map((t) => t.id)).toEqual([
      'web-e2e:e2e-ci',
    ]);
  });

  it('is not reported as skipped when a dependency runs in its place', async () => {
    const { taskSelection } = await select('packages/js/src/a.ts', ['all']);

    expect(taskSelection.skippedTasks.map((t) => t.id)).toEqual([
      'web-e2e:e2e-ci--b',
    ]);
  });

  it('is reported as skipped when none of its dependencies run', async () => {
    const { taskSelection } = await select('packages/js/README.md', ['e2e-ci']);

    expect(taskSelection.skippedTasks.map((t) => t.id).sort()).toEqual([
      'web-e2e:e2e-ci',
      'web-e2e:e2e-ci--a',
      'web-e2e:e2e-ci--b',
    ]);
  });

  it('selects nothing when only its own inputs changed', async () => {
    const { taskSelection } = await select('packages/js/README.md', ['e2e-ci']);

    expect(taskSelection.taskIds).toEqual([]);
    expect(taskSelection.initiatingTaskIds).toEqual([]);
  });

  it('forwards the arguments the noop would have forwarded', async () => {
    const overrides = { grep: 'x', __overrides_unparsed__: ['--grep=x'] };
    const { taskSelection } = await select('packages/js/src/a.ts', ['e2e-ci'], {
      overrides,
    });

    expect(
      taskSelection.taskGraph.tasks['web-e2e:e2e-ci--a'].overrides
    ).toEqual(overrides);
  });

  // The project with the affected task need not have the requested target, so a
  // graph cannot be rebuilt from it.
  it('keeps the project that asked for a task in another project', async () => {
    const { taskSelection } = await select('packages/js/src/b.ts', ['all']);

    expect(taskSelection.initiatingTaskIds).toEqual(['web-e2e:e2e-ci--b']);
    expect(requestedProjects(taskSelection)).toEqual(['ci']);
    expect(taskSelection.replacedNoops.map((t) => t.id)).toEqual([
      'ci:all',
      'web-e2e:e2e-ci',
    ]);
  });

  it('counts its dependencies among the tasks selection chose from', async () => {
    const { explanation } = await select('packages/js/src/a.ts', ['e2e-ci'], {
      explain: true,
    });

    expect(explanation.requested).toEqual({ targets: ['e2e-ci'], total: 2 });
    expect(Object.keys(explanation.affected)).toEqual(['web-e2e:e2e-ci--a']);
  });

  it('is selected itself with --exclude-task-dependencies', async () => {
    const { taskSelection } = await select('packages/js/src/a.ts', ['e2e-ci'], {
      excludeTaskDependencies: true,
    });

    expect(taskSelection.taskIds).toEqual(['web-e2e:e2e-ci']);
  });
});

describe('selection with Ultracache configurations', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'affected-ultracache-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('uses a cached recording for selection without copying its default to the task', async () => {
    const db = connectToNxDb(dir, 'ultracache');
    try {
      const commit = 'a'.repeat(40);
      const store = new UltracacheConfigurationStore(db);
      const record = (includeUnstableFiles: boolean) => {
        const config = JSON.stringify({
          inputs: ['packages/nx/src/index.ts'],
          outputs: [],
          includeUnstableFiles,
        });
        const artifactId = createHash('sha256').update(config).digest('hex');
        writeFileSync(join(dir, artifactId + '.json'), config);
        const manifest = join(dir, 'ready.json');
        writeFileSync(
          manifest,
          JSON.stringify({
            enabled: true,
            updatedAt: 1,
            tasks: { 'lib:test': { commit, project: 'lib', artifactId } },
            artifacts: {
              [artifactId]: { sizeBytes: Buffer.byteLength(config) },
            },
          })
        );
        return store.importFiles(commit, manifest, dir);
      };
      const projectGraph = graph();
      // The declared includeIgnored fileset survives when recorded reads cover tracked files alone.
      const target = projectGraph.nodes.lib.data.targets!.test;
      target.inputs = [
        { fileset: '{workspaceRoot}/dist/lib/**', includeIgnored: true },
      ];
      const select = (configurations = store.get(commit)!) =>
        computeAffectedTasks({
          projectGraph,
          nxJson: { namedInputs: { production: ['{projectRoot}/src/**/*'] } },
          targets: ['test'],
          touchedFiles: [
            {
              file: 'dist/lib/index.js',
              getChanges: () => [new WholeFileChange()],
            },
          ],
          ultracacheConfigurationOutcome: Promise.resolve({
            status: 'cached',
            configurations,
          }),
        });

      const first = record(false);
      const selected = await select();
      expect([...selected.affectedTaskIds]).toEqual(['lib:test']);
      expect(
        selected.taskSelection.taskGraph.tasks['lib:test'].ultracache
      ).toBeUndefined();
      record(true);
      expect([...(await select()).affectedTaskIds]).toEqual([]);
      // The daemon can still select against the exact version the caller requested.
      const pinned = store.getVersion(commit, first.resolution.fetchedAt)!;
      expect([...(await select(pinned)).affectedTaskIds]).toEqual(['lib:test']);
      expect(target.ultracache).toBeUndefined();
    } finally {
      closeDbConnection(db);
    }
  });

  // The run hashes lib:test from what it read, so a change to a file it read
  // but never declared has to select it.
  it('selects a task through a file it read but did not declare', async () => {
    const commit = 'head'.padEnd(40, '0');
    const db = connectToNxDb(dir, 'ultracache');
    new UltracacheConfigurationStore(db).import({
      requestedCommit: commit,
      configurationsJson: JSON.stringify({
        'lib:test': { commit, inputs: ['docs/README.md'], outputs: [] },
      }),
    });
    const configurations = new UltracacheConfigurationStore(db).get(commit);
    const select = (ultracacheConfigurationOutcome?: any) =>
      computeAffectedTasks({
        projectGraph: graph(),
        nxJson: {
          namedInputs: { production: ['{projectRoot}/src/**/*'] },
        } as any,
        targets: ['test'],
        touchedFiles: [
          { file: 'docs/README.md', getChanges: () => [new WholeFileChange()] },
        ] as any,
        ultracacheConfigurationOutcome: Promise.resolve(
          ultracacheConfigurationOutcome
        ),
      });

    expect([...(await select()).affectedTaskIds]).toEqual([]);
    const outcome = { status: 'fetched', configurations };
    const withConfigurations = await select(outcome);
    expect([...withConfigurations.affectedTaskIds]).toEqual(['lib:test']);
    // The run hashes with the same configurations rather than loading its own.
    expect(
      withConfigurations.taskSelection.ultracacheConfigurationOutcome
    ).toBe(outcome);
  });

  // app:test's recording never read lib's files, so its declared ^production
  // stops selecting it, unless the dependency input is kept.
  it.each([
    ['a plain dependency input', '^production', 'static', ['lib:test']],
    [
      'an always dependency input',
      { input: 'production', dependencies: true, always: true },
      'static',
      ['app:test', 'lib:test'],
    ],
  ])(
    'selects a recorded dependent through %s',
    async (_, dependencyInput, edgeType, expected) => {
      const commit = 'head'.padEnd(40, '1');
      const db = connectToNxDb(dir, 'ultracache');
      new UltracacheConfigurationStore(db).import({
        requestedCommit: commit,
        configurationsJson: JSON.stringify({
          'app:test': {
            commit,
            inputs: ['packages/js/src/index.ts'],
            outputs: [],
          },
        }),
      });
      const projectGraph = graph();
      projectGraph.nodes.app.data.targets.test.inputs = [
        '{projectRoot}/src/**/*',
        dependencyInput,
      ];
      projectGraph.dependencies.app[0].type = edgeType as any;
      const result = await computeAffectedTasks({
        projectGraph,
        nxJson: {
          namedInputs: { production: ['{projectRoot}/src/**/*'] },
        } as any,
        targets: ['test'],
        touchedFiles: [
          {
            file: 'packages/nx/src/index.ts',
            getChanges: () => [new WholeFileChange()],
          },
        ] as any,
        ultracacheConfigurationOutcome: Promise.resolve({
          status: 'fetched',
          configurations: new UltracacheConfigurationStore(db).get(commit),
        } as any),
      });
      expect([...result.affectedTaskIds].sort()).toEqual(expected);
    }
  );

  describe('reporting the tasks it skipped', () => {
    const select = (
      recorded: string[],
      file: string,
      {
        projectGraph = graph(),
        ...opts
      }: {
        projectGraph?: ProjectGraph;
        exclude?: string[];
        excludeTaskDependencies?: boolean;
      } = {}
    ) => {
      const commit = 'head'.padEnd(40, '2');
      const db = connectToNxDb(dir, 'ultracache');
      new UltracacheConfigurationStore(db).import({
        requestedCommit: commit,
        configurationsJson: JSON.stringify(
          Object.fromEntries(
            recorded.map((id) => [
              id,
              { commit, inputs: ['docs/recorded.md'], outputs: [] },
            ])
          )
        ),
      });
      return computeAffectedTasks({
        projectGraph,
        nxJson: {
          namedInputs: { production: ['{projectRoot}/src/**/*'] },
        } as any,
        targets: ['test'],
        touchedFiles: [
          { file, getChanges: () => [new WholeFileChange()] },
        ] as any,
        ultracacheConfigurationOutcome: Promise.resolve({
          status: 'fetched',
          configurations: new UltracacheConfigurationStore(db).get(commit),
        } as any),
        ...opts,
      });
    };
    const skipped = async (...args: Parameters<typeof select>) =>
      (await select(...args)).taskSelection.ultracacheSkippedTaskIds;
    const graphWithBuildDependency = () => {
      const projectGraph = graph();
      projectGraph.nodes.lib.data.targets.build = {
        executor: 'nx:run-commands',
        cache: true,
      };
      projectGraph.nodes.app.data.targets.test.dependsOn = ['^build'];
      return projectGraph;
    };

    it('reports a task whose declared inputs changed but whose configuration did not', async () => {
      const { taskSelection } = await select(
        ['lib:test', 'app:test'],
        'packages/nx/src/index.ts'
      );
      expect(taskSelection.ultracacheSkippedTaskIds).toEqual([
        'app:test',
        'lib:test',
      ]);
      expect(taskSelection.taskGraph.tasks).toEqual({});
    });

    // Ultracache's data made the decision, whatever declared inputs would have done.
    it('reports a task declared inputs would have dropped too', async () => {
      expect(await skipped(['lib:test'], 'docs/other.md')).toEqual([
        'lib:test',
      ]);
    });

    it('leaves out a task selection kept', async () => {
      const { taskSelection, affectedTaskIds } = await select(
        ['lib:test', 'app:test'],
        'docs/recorded.md'
      );
      expect([...affectedTaskIds].sort()).toEqual(['app:test', 'lib:test']);
      expect(taskSelection.ultracacheSkippedTaskIds).toEqual([]);
      expect(taskSelection.skippedTasks).toEqual([]);
    });

    it('leaves out the tasks of an excluded project and what only they depend on', async () => {
      const projectGraph = graphWithBuildDependency();
      const { taskSelection } = await select(
        ['lib:test', 'app:test', 'lib:build'],
        'docs/other.md',
        { projectGraph, exclude: ['app'] }
      );
      expect(taskSelection.ultracacheSkippedTaskIds).toEqual(['lib:test']);
      expect(taskSelection.skippedTasks.map((t) => t.id)).toEqual(['lib:test']);
    });

    it('reports a dependency the skipped task would have run', async () => {
      const projectGraph = graphWithBuildDependency();
      const { taskSelection } = await select(
        ['app:test', 'lib:build'],
        'docs/other.md',
        { projectGraph }
      );
      expect(taskSelection.ultracacheSkippedTaskIds).toEqual([
        'app:test',
        'lib:build',
      ]);
      expect(taskSelection.skippedTasks.map((t) => t.id).sort()).toEqual([
        'app:test',
        'lib:build',
        'lib:test',
      ]);
    });

    it('reports a non-cacheable dependency to Ultracache only', async () => {
      const projectGraph = graphWithBuildDependency();
      projectGraph.nodes.lib.data.targets.build.cache = false;
      const { taskSelection } = await select(
        ['app:test', 'lib:build'],
        'docs/other.md',
        { projectGraph }
      );
      expect(taskSelection.ultracacheSkippedTaskIds).toEqual([
        'app:test',
        'lib:build',
      ]);
      expect(taskSelection.skippedTasks.map((t) => t.id).sort()).toEqual([
        'app:test',
        'lib:test',
      ]);
    });

    it('leaves out dependencies with --exclude-task-dependencies', async () => {
      const projectGraph = graphWithBuildDependency();
      const { taskSelection } = await select(
        ['app:test', 'lib:build'],
        'docs/other.md',
        { projectGraph, excludeTaskDependencies: true }
      );
      expect(taskSelection.ultracacheSkippedTaskIds).toEqual(['app:test']);
      expect(taskSelection.skippedTasks.map((t) => t.id).sort()).toEqual([
        'app:test',
        'lib:test',
      ]);
    });
  });

  it('reports nothing skipped by Ultracache without configurations', async () => {
    const result = await computeAffectedTasks({
      projectGraph: graph(),
      nxJson: {
        namedInputs: { production: ['{projectRoot}/src/**/*'] },
      } as any,
      targets: ['test'],
      touchedFiles: [
        { file: 'docs/other.md', getChanges: () => [new WholeFileChange()] },
      ] as any,
    });
    expect(result.taskSelection.ultracacheSkippedTaskIds).toEqual([]);
    expect(result.taskSelection.skippedTasks.map((t) => t.id).sort()).toEqual([
      'app:test',
      'lib:test',
    ]);
  });

  it('reports only the tasks selection dropped, without configurations', async () => {
    const { taskSelection } = await computeAffectedTasks({
      projectGraph: graph(),
      nxJson: {
        namedInputs: { production: ['{projectRoot}/src/**/*'] },
      } as any,
      targets: ['test'],
      touchedFiles: [
        {
          file: 'packages/js/src/index.ts',
          getChanges: () => [new WholeFileChange()],
        },
      ] as any,
    });
    expect(taskSelection.skippedTasks).toEqual([
      { id: 'lib:test', project: 'lib', target: 'test' },
    ]);
  });

  it('reports nothing skipped when no project has the target', async () => {
    const { taskSelection } = await computeAffectedTasks({
      projectGraph: graph(),
      nxJson: {} as any,
      targets: ['missing'],
      touchedFiles: [
        { file: 'docs/other.md', getChanges: () => [new WholeFileChange()] },
      ] as any,
    });
    expect(taskSelection.skippedTasks).toEqual([]);
  });
});

describe('tasks with a custom hasher', () => {
  afterEach(() => customHashers.clear());

  // It hashes outside its plan, so no instruction says what reaches it.
  it('are always selected', async () => {
    customHashers.add('lib');
    expect(await affectedFor(['docs/README.md'])).toEqual(['lib:test']);
  });

  it('say why they were selected', async () => {
    customHashers.add('lib');
    const { explanation } = await computeAffectedTasks({
      explain: true,
      projectGraph: graph(),
      nxJson: {
        namedInputs: { production: ['{projectRoot}/src/**/*'] },
      } as any,
      targets: ['test'],
      touchedFiles: [
        { file: 'docs/README.md', getChanges: () => [new WholeFileChange()] },
      ] as any,
    });
    expect(explanation.affected).toEqual({
      'lib:test': [{ kind: 'custom-hasher' }],
    });
  });
});

describe('computeAffectedTasks loading Ultracache configurations', () => {
  it('builds the graph while the configurations load', async () => {
    let resolveOutcome!: (outcome: null) => void;
    const outcome = new Promise<null>((resolve) => (resolveOutcome = resolve));
    // The load only settles once the graph build has started.
    graphBuild.next = async () => {
      resolveOutcome(null);
      return graph();
    };

    const result = await computeAffectedTasks({
      nxJson: {
        namedInputs: { production: ['{projectRoot}/src/**/*'] },
      } as any,
      targets: ['test'],
      touchedFiles: [],
      ultracacheConfigurationOutcome: outcome,
    });

    expect(result.taskSelection.ultracacheConfigurationOutcome).toBeNull();
  });
});

describe('computeAffectedTasks with the daemon on', () => {
  beforeEach(() => vi.clearAllMocks());

  // The daemon resolves the same stored version, so it selects as the run hashes.
  it('sends the configurations version and keeps the loaded configurations for the run', async () => {
    daemon.enabled.mockReturnValueOnce(true);
    const empty = {
      roots: [],
      tasks: {},
      dependencies: {},
      continuousDependencies: {},
    };
    daemon.selectAffectedTasks.mockResolvedValueOnce({
      projectGraph: graph(),
      affectedTaskIds: [],
      taskGraph: empty,
      taskSelection: {
        taskGraph: empty,
        initiatingTaskIds: [],
        taskIds: [],
        ultracacheSkippedTaskIds: ['lib:test'],
      },
    });
    const outcome = {
      status: 'cached',
      configurations: { commit: 'abc', resolution: { fetchedAt: 7 } },
    } as any;

    const result = await computeAffectedTasks({
      nxJson: {} as any,
      targets: ['test'],
      touchedFiles: [],
      ultracacheConfigurationOutcome: Promise.resolve(outcome),
    });

    const [request] = daemon.selectAffectedTasks.mock.calls[0];
    expect(request.ultracacheConfigurationsVersion).toEqual({
      commit: 'abc',
      fetchedAt: 7,
    });
    expect(JSON.parse(JSON.stringify(request))).toEqual(request);
    expect(result.taskSelection.ultracacheConfigurationOutcome).toBe(outcome);
    expect(result.taskSelection.ultracacheSkippedTaskIds).toEqual(['lib:test']);
  });

  it('asks the daemon to select, sending the request as plain data', async () => {
    daemon.enabled.mockReturnValueOnce(true);
    const daemonGraph = graph();
    daemon.selectAffectedTasks.mockResolvedValueOnce({
      projectGraph: daemonGraph,
      affectedTaskIds: ['lib:test'],
      taskGraph: {
        roots: [],
        tasks: {},
        dependencies: {},
        continuousDependencies: {},
      },
      taskSelection: {
        taskGraph: {
          roots: [],
          tasks: {},
          dependencies: {},
          continuousDependencies: {},
        },
        initiatingTaskIds: ['lib:test'],
        taskIds: ['lib:test'],
      },
    });

    const result = await computeAffectedTasks({
      projectGraph: graph(),
      nxJson: {} as any,
      targets: ['test'],
      touchedFiles: [
        {
          file: 'packages/nx/src/x.ts',
          getChanges: () => [new WholeFileChange()],
        },
      ] as any,
    });

    const [request] = daemon.selectAffectedTasks.mock.calls[0];
    expect(request).toMatchObject({
      targets: ['test'],
      changedFiles: ['packages/nx/src/x.ts'],
      overrides: {},
      extraTargetDependencies: {},
      excludeTaskDependencies: false,
      exclude: [],
    });
    // A FileChange's lazy getChanges() cannot cross the socket.
    expect(JSON.parse(JSON.stringify(request))).toEqual(request);
    expect([...result.affectedTaskIds]).toEqual(['lib:test']);
    expect(result.taskSelection.taskIds).toEqual(['lib:test']);
    expect(result.taskSelection.initiatingTaskIds).toEqual(['lib:test']);
    // The planner stays in the daemon, which is what hashes.
    expect(result.taskSelection.planningContext).toBeUndefined();
    // The command runs with the graph the daemon selected against.
    expect(result.projectGraph).toBe(daemonGraph);
  });

  // The daemon already found the graph broken; fetching it again would only
  // ask the same daemon the same question.
  it('reports a broken graph the daemon found without selecting again', async () => {
    daemon.enabled.mockReturnValueOnce(true);
    daemon.selectAffectedTasks.mockRejectedValueOnce(
      Object.assign(new Error('graph'), {
        name: 'DaemonProjectGraphError',
        errors: [],
        projectGraph: graph(),
        sourceMaps: {},
      })
    );

    await expect(
      computeAffectedTasks({
        projectGraph: graph(),
        nxJson: {} as any,
        targets: ['test'],
        touchedFiles: [],
      })
    ).rejects.toBeInstanceOf(ProjectGraphError);
  });

  it('selects in-process when the daemon cannot', async () => {
    daemon.enabled.mockReturnValueOnce(true);
    daemon.selectAffectedTasks.mockRejectedValueOnce(
      new Error('socket closed')
    );
    const projectGraph = graph();

    const result = await computeAffectedTasks({
      projectGraph,
      nxJson: {
        namedInputs: { production: ['{projectRoot}/src/**/*'] },
      } as any,
      targets: ['test'],
      touchedFiles: [
        {
          file: 'packages/nx/src/x.ts',
          getChanges: () => [new WholeFileChange()],
        },
      ] as any,
    });

    expect(result.projectGraph).toBe(projectGraph);
    expect([...result.affectedTaskIds].sort()).toEqual([
      'app:test',
      'lib:test',
    ]);
    expect(result.taskSelection.planningContext).toBeDefined();
  });

  // Inside the daemon there is no daemon to ask.
  it('selects in-process when already running inside the daemon', async () => {
    daemon.enabled.mockReturnValueOnce(true);
    onDaemon.isOnDaemon.mockReturnValueOnce(true);

    const result = await computeAffectedTasks({
      explain: true,
      projectGraph: graph(),
      nxJson: {
        namedInputs: { production: ['{projectRoot}/src/**/*'] },
      } as any,
      targets: ['test'],
      touchedFiles: [
        {
          file: 'packages/nx/src/x.ts',
          getChanges: () => [new WholeFileChange()],
        },
      ] as any,
    });

    expect(daemon.selectAffectedTasks).not.toHaveBeenCalled();
    expect(result.taskSelection.planningContext).toBeDefined();
  });

  // Reasons are assembled from native plans, which stay in whichever process
  // planned them, and an explanation runs nothing to share them with.
  // The daemon's selection carries its reasons back, interned.
  it('returns the explanation the daemon selected with', async () => {
    daemon.enabled.mockReturnValueOnce(true);
    const empty = {
      roots: [],
      tasks: {},
      dependencies: {},
      continuousDependencies: {},
    };
    const explanation = {
      inputs: [[{ kind: 'input-file', file: 'x.ts' }]],
      affected: { 'lib:test': [{ kind: 'inputs', inputs: [0] }] },
      upstream: {},
      touched: ['lib:test'],
    };
    daemon.selectAffectedTasks.mockResolvedValueOnce({
      projectGraph: graph(),
      affectedTaskIds: ['lib:test'],
      taskGraph: empty,
      taskSelection: { taskGraph: empty, initiatingTaskIds: [], taskIds: [] },
      explanation,
    });

    const result = await computeAffectedTasks({
      explain: true,
      nxJson: {} as any,
      targets: ['test'],
      touchedFiles: [],
    });

    expect(result.explanation).toEqual({
      affected: { 'lib:test': [{ kind: 'input-file', file: 'x.ts' }] },
      upstream: {},
      touched: ['lib:test'],
    });
  });
});

describe('selectsAffectedTasks', () => {
  const original = process.env.NX_LEGACY_AFFECTED;
  const legacy = (value?: boolean): NxJsonConfiguration =>
    value === undefined ? {} : { affected: { legacy: value } };

  beforeEach(() => {
    delete process.env.NX_LEGACY_AFFECTED;
  });

  afterEach(() => {
    if (original === undefined) {
      delete process.env.NX_LEGACY_AFFECTED;
    } else {
      process.env.NX_LEGACY_AFFECTED = original;
    }
  });

  it('selects tasks when nx.json leaves legacy unset', () => {
    expect(selectsAffectedTasks(legacy())).toBe(true);
  });

  it('follows affected.legacy in nx.json', () => {
    expect(selectsAffectedTasks(legacy(false))).toBe(true);
    expect(selectsAffectedTasks(legacy(true))).toBe(false);
  });

  it('lets NX_LEGACY_AFFECTED override nx.json', () => {
    process.env.NX_LEGACY_AFFECTED = 'true';
    expect(selectsAffectedTasks(legacy(false))).toBe(false);
    process.env.NX_LEGACY_AFFECTED = 'false';
    expect(selectsAffectedTasks(legacy(true))).toBe(true);
  });

  it('ignores other NX_LEGACY_AFFECTED values', () => {
    process.env.NX_LEGACY_AFFECTED = '1';
    expect(selectsAffectedTasks(legacy(true))).toBe(false);
    expect(selectsAffectedTasks(legacy())).toBe(true);
  });
});

describe('taskGranularityRequirement', () => {
  const original = process.env.NX_LEGACY_AFFECTED;

  afterEach(() => {
    if (original === undefined) {
      delete process.env.NX_LEGACY_AFFECTED;
    } else {
      process.env.NX_LEGACY_AFFECTED = original;
    }
  });

  it('points at nx.json unless the variable forces projects', () => {
    delete process.env.NX_LEGACY_AFFECTED;
    expect(taskGranularityRequirement()).toBe(
      'affected.legacy unset or false in nx.json'
    );
    process.env.NX_LEGACY_AFFECTED = 'true';
    expect(taskGranularityRequirement()).toBe(
      'NX_LEGACY_AFFECTED unset or set to false'
    );
  });
});
