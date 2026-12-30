import { TempFs } from '../../internal-testing-utils/temp-fs';
import { nativeTaskGraph } from '../../hasher/native-task-hasher-impl';
import { rmSync, writeFileSync } from 'fs';
import { createHash } from 'crypto';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  closeDbConnection,
  connectToNxDb,
  HashPlanner,
  UltracacheConfigurationStore,
  getUltracacheDeferredTaskIds,
  getUltracacheReport,
  TaskHasher,
  testOnlyTransferFileMap,
  transferProjectGraph,
} from '../index';
import { withEnvironmentVariables } from '../../internal-testing-utils/with-environment';
import { ProjectGraphBuilder } from '../../project-graph/project-graph-builder';
import { createTaskGraph } from '../../tasks-runner/create-task-graph';
import { toRustProjectGraph } from '../transform-objects';
import { getUltracacheSettings } from '../../ultracache/overrides';
import { DependencyType } from '../../config/project-graph';

let tempFs = new TempFs('task-planner');

describe('task planner', () => {
  const packageJson = {
    name: 'nrwl',
  };

  const tsConfigBaseJson = JSON.stringify({
    compilerOptions: {
      paths: {
        '@nx/parent': ['libs/parent/src/index.ts'],
        '@nx/child': ['libs/child/src/index.ts'],
        '@nx/grandchild': ['libs/grandchild/src/index.ts'],
      },
    },
  });

  beforeEach(async () => {
    await tempFs.createFiles({
      'tsconfig.base.json': tsConfigBaseJson,
      'yarn.lock': 'content',
      'package.json': JSON.stringify(packageJson),
    });
  });

  afterEach(() => {
    tempFs.reset();
  });

  it('should build a plan', async () => {
    await withEnvironmentVariables({ TESTENV: 'env123' }, async () => {
      const builder = new ProjectGraphBuilder();

      builder.addNode({
        name: 'parent',
        type: 'lib',
        data: {
          root: 'parent',
          targets: {
            build: {
              executor: 'nx:run-commands',
              inputs: [
                'default',
                '^default',
                { runtime: 'echo runtime123' },
                { env: 'TESTENV' },
                { env: 'NONEXISTENTENV' },
                {
                  input: 'default',
                  projects: ['unrelated', 'tag:some-tag'],
                },
              ],
            },
          },
        },
      });
      builder.addNode({
        name: 'unrelated',
        type: 'lib',
        data: {
          root: 'libs/unrelated',
          targets: { build: {} },
        },
      });
      builder.addNode({
        name: 'tagged',
        type: 'lib',
        data: {
          root: 'libs/tagged',
          targets: { build: {} },
          tags: ['some-tag'],
        },
      });
      const projectGraph = builder.getUpdatedProjectGraph();
      const taskGraph = createTaskGraph(
        projectGraph,
        {},
        ['parent'],
        ['build'],
        undefined,
        {},
        false
      );

      let nxJson = {} as any;

      const ref = transferProjectGraph(toRustProjectGraph(projectGraph));
      const planner = new HashPlanner(nxJson as any, ref);

      const plans = planner.getPlans(['parent:build'], taskGraph);
      expect(plans).toMatchInlineSnapshot(`
        {
          "parent:build": [
            "workspace:[{workspaceRoot}/nx.json,{workspaceRoot}/.gitignore,{workspaceRoot}/.nxignore]",
            "runtime:echo runtime123",
            "env:NONEXISTENTENV",
            "env:NX_CLOUD_ENCRYPTION_KEY",
            "env:TESTENV",
            "parent:parent/**/*",
            "tagged:libs/tagged/**/*",
            "unrelated:libs/unrelated/**/*",
            "parent:ProjectConfiguration",
            "tagged:ProjectConfiguration",
            "unrelated:ProjectConfiguration",
            "parent:TsConfig",
            "tagged:TsConfig",
            "unrelated:TsConfig",
            "AllExternalDependencies",
          ],
        }
      `);
    });
  });

  describe('project selections with dependencies', () => {
    function plansFor(e2eInputs: any[]) {
      const builder = new ProjectGraphBuilder(undefined, {
        app: [{ file: 'libs/app/index.ts', hash: 'a.hash' }],
        feature: [{ file: 'libs/feature/index.ts', hash: 'b.hash' }],
      });
      const lib = (name: string, inputs?: any[]) =>
        builder.addNode({
          name,
          type: 'lib',
          data: {
            root: `libs/${name}`,
            targets: { build: { executor: 'nx:run-commands', inputs } },
          },
        });
      builder.addNode({
        name: 'e2e',
        type: 'app',
        data: {
          root: 'apps/e2e',
          targets: { e2e: { executor: 'nx:run-commands', inputs: e2eInputs } },
        },
      });
      lib('app', ['^default']);
      lib('feature');
      lib('util');
      builder.addStaticDependency('app', 'feature', 'libs/app/index.ts');
      builder.addStaticDependency('feature', 'util', 'libs/feature/index.ts');
      const projectGraph = builder.getUpdatedProjectGraph();
      const taskGraph = createTaskGraph(
        projectGraph,
        {},
        ['e2e', 'app'],
        ['e2e', 'build'],
        undefined,
        {},
        false
      );
      const ref = transferProjectGraph(toRustProjectGraph(projectGraph));
      const plans = new HashPlanner({} as any, ref).getPlans(
        ['e2e:e2e', 'app:build'],
        taskGraph
      );
      const fileSets = (plan: string[]) =>
        plan.filter((i) => /^[a-z]+:libs\//.test(i));
      return {
        e2e: fileSets(plans['e2e:e2e']),
        app: fileSets(plans['app:build']),
      };
    }

    it("hashes the selected projects' dependencies as their own ^ input does", () => {
      const { e2e, app } = plansFor([
        { input: 'default', projects: ['app'], dependencies: true },
      ]);
      expect(e2e).toEqual(['feature:libs/feature/**/*', 'util:libs/util/**/*']);
      expect(e2e).toEqual(app);
    });

    it('covers the selected projects too when paired with the plain selection', () => {
      const { e2e } = plansFor([
        { input: 'default', projects: ['app'] },
        { input: 'default', projects: ['app'], dependencies: true },
      ]);
      expect(e2e).toEqual([
        'app:libs/app/**/*',
        'feature:libs/feature/**/*',
        'util:libs/util/**/*',
      ]);
    });
  });

  describe('includeIgnored filesets', () => {
    function planFor(inputs: any[], namedInputs?: Record<string, any[]>) {
      const builder = new ProjectGraphBuilder();
      builder.addNode({
        name: 'parent',
        type: 'lib',
        data: {
          root: 'libs/parent',
          namedInputs,
          targets: { build: { executor: 'nx:run-commands', inputs } },
        },
      });
      const projectGraph = builder.getUpdatedProjectGraph();
      const taskGraph = createTaskGraph(
        projectGraph,
        {},
        ['parent'],
        ['build'],
        undefined,
        {},
        false
      );
      const ref = transferProjectGraph(toRustProjectGraph(projectGraph));
      return new HashPlanner({} as any, ref).getPlans(
        ['parent:build'],
        taskGraph
      )['parent:build'];
    }

    it('aggregates includeIgnored filesets into one disk-backed group with tokens resolved', () => {
      const plan = planFor([
        'default',
        { fileset: '{projectRoot}/dist/**/*.js', includeIgnored: true },
        { fileset: '!{projectRoot}/dist/**/*.map', includeIgnored: true },
        { fileset: '{workspaceRoot}/.env.generated', includeIgnored: true },
      ]);

      expect(plan).toContain(
        'files:[libs/parent/dist/**/*.js,!libs/parent/dist/**/*.map,.env.generated]'
      );
      // The map-backed fileset is untouched by the flag.
      expect(plan).toContain('parent:libs/parent/**/*');
    });

    it('plans a disk-backed group declared through a named input', () => {
      const plan = planFor(['generated'], {
        generated: [
          { fileset: '{projectRoot}/generated', includeIgnored: true },
        ],
      });

      expect(plan).toContain('files:[libs/parent/generated]');
    });

    it('accepts a root brace group of literal file names', () => {
      const plan = planFor([
        {
          fileset: '{workspaceRoot}/{nx,tsconfig.base}.json',
          includeIgnored: true,
        },
      ]);

      expect(plan).toContain('files:[{nx,tsconfig.base}.json]');
    });

    it('plans a glob that walks from the workspace root', () => {
      expect(
        planFor([{ fileset: '{workspaceRoot}/**', includeIgnored: true }])
      ).toContain('files:[**]');
      expect(
        planFor([
          { fileset: '{workspaceRoot}/{nx,*}.json', includeIgnored: true },
        ])
      ).toContain('files:[{nx,*}.json]');
    });

    it('rejects a negation with no positive includeIgnored fileset to filter', () => {
      expect(() =>
        planFor([
          'default',
          { fileset: '!{projectRoot}/dist/**/*.map', includeIgnored: true },
        ])
      ).toThrow(/no positive includeIgnored fileset/);
    });

    function twoConsumersOfShared(aInputs: any[], bInputs: any[]) {
      const builder = new ProjectGraphBuilder();
      builder.addNode({
        name: 'a',
        type: 'lib',
        data: {
          root: 'libs/a',
          targets: { build: { executor: 'nx:run-commands', inputs: aInputs } },
        },
      });
      builder.addNode({
        name: 'b',
        type: 'lib',
        data: {
          root: 'libs/b',
          targets: { build: { executor: 'nx:run-commands', inputs: bInputs } },
        },
      });
      builder.addNode({
        name: 'shared',
        type: 'lib',
        data: {
          root: 'libs/shared',
          targets: { build: { executor: 'nx:run-commands' } },
        },
      });
      builder.addImplicitDependency('a', 'shared');
      builder.addImplicitDependency('b', 'shared');
      const projectGraph = builder.getUpdatedProjectGraph();
      const taskGraph = createTaskGraph(
        projectGraph,
        {},
        ['a', 'b'],
        ['build'],
        undefined,
        {},
        false
      );
      const ref = transferProjectGraph(toRustProjectGraph(projectGraph));
      return (order: string[]) =>
        new HashPlanner({} as any, ref).getPlans(order, taskGraph);
    }

    // A chain, so the group has to be handed on: a depends on shared, which
    // depends on core. Depth one never exercises the re-propagation.
    function chainOfThree(aInputs: any[]) {
      const builder = new ProjectGraphBuilder();
      for (const [name, root] of [
        ['a', 'libs/a'],
        ['shared', 'libs/shared'],
        ['core', 'libs/core'],
      ]) {
        builder.addNode({
          name,
          type: 'lib',
          data: {
            root,
            targets: {
              build: {
                executor: 'nx:run-commands',
                ...(name === 'a' ? { inputs: aInputs } : {}),
              },
            },
          },
        });
      }
      builder.addImplicitDependency('a', 'shared');
      builder.addImplicitDependency('shared', 'core');
      const projectGraph = builder.getUpdatedProjectGraph();
      const taskGraph = createTaskGraph(
        projectGraph,
        {},
        ['a'],
        ['build'],
        undefined,
        {},
        false
      );
      const ref = transferProjectGraph(toRustProjectGraph(projectGraph));
      return new HashPlanner({} as any, ref).getPlans(['a:build'], taskGraph);
    }

    const ignoredDepGroup = [
      {
        fileset: '{projectRoot}/dist/**',
        includeIgnored: true,
        dependencies: true,
      },
      {
        fileset: '!{projectRoot}/dist/**/*.map',
        includeIgnored: true,
        dependencies: true,
      },
    ];

    it('hands the group on to a dependency of a dependency', () => {
      const plans = chainOfThree(ignoredDepGroup);
      // Both dependencies get the whole group, each rooted at its own project.
      expect(plans['a:build']).toContain(
        'files:[libs/shared/dist/**,!libs/shared/dist/**/*.map]'
      );
      expect(plans['a:build']).toContain(
        'files:[libs/core/dist/**,!libs/core/dist/**/*.map]'
      );
      // The negation never leaks across projects.
      expect(plans['a:build']).not.toContain('files:[libs/core/dist/**]');
      expect(plans['a:build']).not.toContain('files:[libs/shared/dist/**]');
    });

    // The group is resolved before the other inputs and shares one cycle
    // scope. Without rolling that scope back, a sibling input finds the
    // dependencies already visited and silently contributes nothing.
    it('leaves the dependencies for the inputs that follow the group', () => {
      const plans = chainOfThree([
        ...ignoredDepGroup,
        { fileset: '{projectRoot}/src/**/*.ts', dependencies: true },
      ]);
      expect(plans['a:build']).toContain(
        'files:[libs/shared/dist/**,!libs/shared/dist/**/*.map]'
      );
      const plan = plans['a:build'] as string[];
      expect(plan.filter((i) => i.includes('src/**/*.ts')).sort()).toEqual([
        'core:libs/core/src/**/*.ts',
        'shared:libs/shared/src/**/*.ts',
      ]);
    });

    it('hands the group on around a cycle without duplicating it', () => {
      const builder = new ProjectGraphBuilder();
      for (const [name, root] of [
        ['a', 'libs/a'],
        ['b', 'libs/b'],
      ]) {
        builder.addNode({
          name,
          type: 'lib',
          data: {
            root,
            targets: {
              build: {
                executor: 'nx:run-commands',
                ...(name === 'a' ? { inputs: ignoredDepGroup } : {}),
              },
            },
          },
        });
      }
      builder.addImplicitDependency('a', 'b');
      builder.addImplicitDependency('b', 'a');
      const projectGraph = builder.getUpdatedProjectGraph();
      const taskGraph = createTaskGraph(
        projectGraph,
        {},
        ['a'],
        ['build'],
        undefined,
        {},
        false
      );
      const ref = transferProjectGraph(toRustProjectGraph(projectGraph));
      const plans = new HashPlanner({} as any, ref).getPlans(
        ['a:build'],
        taskGraph
      );
      const group = 'files:[libs/b/dist/**,!libs/b/dist/**/*.map]';
      expect(plans['a:build']).toContain(group);
      expect(plans['a:build'].filter((i: string) => i === group)).toHaveLength(
        1
      );
    });

    it('resolves a dependency includeIgnored group so a negation filters it', () => {
      const plans = twoConsumersOfShared(
        [
          {
            fileset: '{projectRoot}/dist/**',
            dependencies: true,
            includeIgnored: true,
          },
          {
            fileset: '!{projectRoot}/dist/**/*.map',
            dependencies: true,
            includeIgnored: true,
          },
        ],
        ['default']
      )(['a:build', 'b:build']);

      expect(plans['a:build']).toContain(
        'files:[libs/shared/dist/**,!libs/shared/dist/**/*.map]'
      );
    });

    it('rejects a dependency group that is only negations', () => {
      expect(() =>
        twoConsumersOfShared(
          [
            {
              fileset: '!{projectRoot}/dist/**/*.map',
              dependencies: true,
              includeIgnored: true,
            },
            {
              fileset: '!{projectRoot}/dist/**/*.d.ts',
              dependencies: true,
              includeIgnored: true,
            },
          ],
          ['default']
        )(['a:build'])
      ).toThrow(/no positive includeIgnored fileset/);
    });

    it('keys the dependency memo on the whole group', () => {
      const plansIn = twoConsumersOfShared(
        [
          {
            fileset: '{projectRoot}/dist/**',
            dependencies: true,
            includeIgnored: true,
          },
          {
            fileset: '!{projectRoot}/dist/**/*.map',
            dependencies: true,
            includeIgnored: true,
          },
        ],
        [
          {
            fileset: '{projectRoot}/dist/**',
            dependencies: true,
            includeIgnored: true,
          },
          {
            fileset: '!{projectRoot}/dist/**/*.d.ts',
            dependencies: true,
            includeIgnored: true,
          },
        ]
      );

      // Whichever task is planned first must not hand its group to the other.
      for (const order of [
        ['a:build', 'b:build'],
        ['b:build', 'a:build'],
      ]) {
        const plans = plansIn(order);
        expect(plans['a:build']).toContain(
          'files:[libs/shared/dist/**,!libs/shared/dist/**/*.map]'
        );
        expect(plans['b:build']).toContain(
          'files:[libs/shared/dist/**,!libs/shared/dist/**/*.d.ts]'
        );
      }
    });

    it('keys the dependency subtree memo on the backing store', () => {
      const plansIn = twoConsumersOfShared(
        [
          {
            fileset: '{projectRoot}/dist/**',
            dependencies: true,
            includeIgnored: true,
          },
        ],
        [{ fileset: '{projectRoot}/dist/**', dependencies: true }]
      );

      // Whichever task is planned first must not hand its store to the other.
      for (const order of [
        ['a:build', 'b:build'],
        ['b:build', 'a:build'],
      ]) {
        const plans = plansIn(order);
        expect(plans['a:build']).toContain('files:[libs/shared/dist/**]');
        expect(plans['a:build']).not.toContain('shared:libs/shared/dist/**');
        expect(plans['b:build']).toContain('shared:libs/shared/dist/**');
        expect(plans['b:build']).not.toContain('files:[libs/shared/dist/**]');
      }
    });
  });

  it('should plan the task where the project has dependencies', async () => {
    const projectFileMap = {
      parent: [
        { file: '/filea.ts', hash: 'a.hash' },
        { file: '/filea.spec.ts', hash: 'a.spec.hash' },
      ],
      child: [
        { file: '/fileb.ts', hash: 'b.hash' },
        { file: '/fileb.spec.ts', hash: 'b.spec.hash' },
      ],
      grandchild: [
        { file: '/filec.ts', hash: 'c.hash' },
        { file: '/filec.spec.ts', hash: 'c.spec.hash' },
      ],
    };

    const builder = new ProjectGraphBuilder(undefined, projectFileMap);

    builder.addNode({
      name: 'parent',
      type: 'lib',
      data: {
        root: 'libs/parent',
        targets: { build: { executor: 'unknown' } },
      },
    });

    builder.addNode({
      name: 'child',
      type: 'lib',
      data: {
        root: 'libs/child',
        targets: { build: { executor: 'none' } },
      },
    });
    builder.addNode({
      name: 'grandchild',
      type: 'lib',
      data: {
        root: 'libs/grandchild',
        targets: { build: { executor: 'none' } },
      },
    });
    builder.addStaticDependency('parent', 'child', '/filea.ts');
    builder.addStaticDependency('child', 'grandchild', '/fileb.ts');

    const projectGraph = builder.getUpdatedProjectGraph();

    let taskGraph = createTaskGraph(
      projectGraph,
      { build: ['^build'] },
      ['parent'],
      ['build'],
      undefined,
      {}
    );
    let nxJson = {} as any;
    const planner = new HashPlanner(
      nxJson as any,
      transferProjectGraph(toRustProjectGraph(projectGraph))
    );
    const plans = planner.getPlans(['parent:build'], taskGraph);

    expect(plans).toMatchSnapshot();
  });

  it('should plan non-default filesets', async () => {
    let projectFileMap = {
      parent: [
        { file: 'libs/parent/filea.ts', hash: 'a.hash' },
        { file: 'libs/parent/filea.spec.ts', hash: 'a.spec.hash' },
      ],
      child: [
        { file: 'libs/child/fileb.ts', hash: 'b.hash' },
        { file: 'libs/child/fileb.spec.ts', hash: 'b.spec.hash' },
      ],
    };

    let builder = new ProjectGraphBuilder(undefined, projectFileMap);

    builder.addNode({
      name: 'parent',
      type: 'lib',
      data: {
        root: 'libs/parent',
        targets: {
          build: {
            inputs: ['prod', '^prod'],
            executor: 'nx:run-commands',
          },
        },
      },
    });
    builder.addNode({
      name: 'child',
      type: 'lib',
      data: {
        root: 'libs/child',
        namedInputs: {
          prod: ['default'],
        },
        targets: { build: { executor: 'unknown' } },
      },
    });
    builder.addStaticDependency('parent', 'child', 'libs/parent/filea.ts');

    let projectGraph = builder.getUpdatedProjectGraph();

    let taskGraph = createTaskGraph(
      projectGraph,
      { build: ['^build'] },
      ['parent'],
      ['build'],
      undefined,
      {}
    );
    let nxJson = {
      namedInputs: {
        prod: ['!{projectRoot}/**/*.spec.ts'],
      },
    } as any;
    const planner = new HashPlanner(
      nxJson as any,
      transferProjectGraph(toRustProjectGraph(projectGraph))
    );
    const plans = planner.getPlans(['parent:build'], taskGraph);

    expect(plans).toMatchSnapshot();
  });

  it.each([
    [
      'before production',
      ['default', '^{projectRoot}/tsconfig*.json', '^prod'],
    ],
    ['after production', ['default', '^prod', '^{projectRoot}/tsconfig*.json']],
  ])(
    'should apply multiple dependency inputs to the same dependency when tsconfig inputs are listed %s',
    async (_, targetInputs) => {
      const projectFileMap = {
        parent: [{ file: 'libs/parent/e2e.spec.ts', hash: 'parent.hash' }],
        child: [
          { file: 'libs/child/src/index.ts', hash: 'child.hash' },
          { file: 'libs/child/src/index.spec.ts', hash: 'child.spec.hash' },
          {
            file: 'libs/child/tsconfig.spec.json',
            hash: 'child.tsconfig.hash',
          },
        ],
      };

      const builder = new ProjectGraphBuilder(undefined, projectFileMap);
      builder.addNode({
        name: 'parent',
        type: 'lib',
        data: {
          root: 'libs/parent',
          targets: {
            e2e: {
              inputs: targetInputs,
              executor: 'nx:run-commands',
            },
          },
        },
      });
      builder.addNode({
        name: 'child',
        type: 'lib',
        data: {
          root: 'libs/child',
          targets: {},
        },
      });
      builder.addStaticDependency('parent', 'child', 'libs/parent/e2e.spec.ts');

      const projectGraph = builder.getUpdatedProjectGraph();
      const taskGraph = createTaskGraph(
        projectGraph,
        {},
        ['parent'],
        ['e2e'],
        undefined,
        {}
      );
      const nxJson = {
        namedInputs: {
          prod: [
            '!{projectRoot}/**/*.spec.ts',
            '!{projectRoot}/tsconfig.spec.json',
          ],
        },
      } as any;

      const planner = new HashPlanner(
        nxJson,
        transferProjectGraph(toRustProjectGraph(projectGraph))
      );
      const plans = planner.getPlans(['parent:e2e'], taskGraph);

      expect(plans['parent:e2e']).toEqual(
        expect.arrayContaining([
          'child:libs/child/tsconfig*.json',
          'child:!libs/child/**/*.spec.ts,!libs/child/tsconfig.spec.json',
        ])
      );
    }
  );

  it('should apply multiple dependency inputs to shared transitive dependencies', async () => {
    const projectFileMap = {
      parent: [{ file: 'libs/parent/e2e.spec.ts', hash: 'parent.hash' }],
      left: [{ file: 'libs/left/src/index.ts', hash: 'left.hash' }],
      right: [{ file: 'libs/right/src/index.ts', hash: 'right.hash' }],
      shared: [
        { file: 'libs/shared/src/index.ts', hash: 'shared.hash' },
        { file: 'libs/shared/src/index.spec.ts', hash: 'shared.spec.hash' },
        {
          file: 'libs/shared/tsconfig.spec.json',
          hash: 'shared.tsconfig.hash',
        },
      ],
    };

    const builder = new ProjectGraphBuilder(undefined, projectFileMap);
    builder.addNode({
      name: 'parent',
      type: 'lib',
      data: {
        root: 'libs/parent',
        targets: {
          e2e: {
            inputs: ['default', '^{projectRoot}/tsconfig*.json', '^prod'],
            executor: 'nx:run-commands',
          },
        },
      },
    });
    for (const name of ['left', 'right', 'shared']) {
      builder.addNode({
        name,
        type: 'lib',
        data: {
          root: `libs/${name}`,
          targets: {},
        },
      });
    }
    builder.addStaticDependency('parent', 'left', 'libs/parent/e2e.spec.ts');
    builder.addStaticDependency('parent', 'right', 'libs/parent/e2e.spec.ts');
    builder.addStaticDependency('left', 'shared', 'libs/left/src/index.ts');
    builder.addStaticDependency('right', 'shared', 'libs/right/src/index.ts');

    const projectGraph = builder.getUpdatedProjectGraph();
    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['parent'],
      ['e2e'],
      undefined,
      {}
    );
    const nxJson = {
      namedInputs: {
        prod: [
          '!{projectRoot}/**/*.spec.ts',
          '!{projectRoot}/tsconfig.spec.json',
        ],
      },
    } as any;

    const planner = new HashPlanner(
      nxJson,
      transferProjectGraph(toRustProjectGraph(projectGraph))
    );
    const plans = planner.getPlans(['parent:e2e'], taskGraph);

    expect(plans['parent:e2e']).toEqual(
      expect.arrayContaining([
        'shared:libs/shared/tsconfig*.json',
        'shared:!libs/shared/**/*.spec.ts,!libs/shared/tsconfig.spec.json',
      ])
    );
  });

  it('should apply multiple dependency inputs in circular dependencies', async () => {
    const projectFileMap = {
      parent: [{ file: 'libs/parent/e2e.spec.ts', hash: 'parent.hash' }],
      child: [
        { file: 'libs/child/src/index.ts', hash: 'child.hash' },
        { file: 'libs/child/src/index.spec.ts', hash: 'child.spec.hash' },
        {
          file: 'libs/child/tsconfig.spec.json',
          hash: 'child.tsconfig.hash',
        },
      ],
    };

    const builder = new ProjectGraphBuilder(undefined, projectFileMap);
    builder.addNode({
      name: 'parent',
      type: 'lib',
      data: {
        root: 'libs/parent',
        targets: {
          e2e: {
            inputs: ['default', '^{projectRoot}/tsconfig*.json', '^prod'],
            executor: 'nx:run-commands',
          },
        },
      },
    });
    builder.addNode({
      name: 'child',
      type: 'lib',
      data: {
        root: 'libs/child',
        targets: {},
      },
    });
    builder.addStaticDependency('parent', 'child', 'libs/parent/e2e.spec.ts');
    builder.addStaticDependency('child', 'parent', 'libs/child/src/index.ts');

    const projectGraph = builder.getUpdatedProjectGraph();
    const taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['parent'],
      ['e2e'],
      undefined,
      {}
    );
    const nxJson = {
      namedInputs: {
        prod: [
          '!{projectRoot}/**/*.spec.ts',
          '!{projectRoot}/tsconfig.spec.json',
        ],
      },
    } as any;

    const planner = new HashPlanner(
      nxJson,
      transferProjectGraph(toRustProjectGraph(projectGraph))
    );
    const plans = planner.getPlans(['parent:e2e'], taskGraph);

    expect(plans['parent:e2e']).toEqual(
      expect.arrayContaining([
        'child:libs/child/tsconfig*.json',
        'child:!libs/child/**/*.spec.ts,!libs/child/tsconfig.spec.json',
      ])
    );
  });

  it('should make a plan with multiple filesets of a project', async () => {
    let projectFileMap = {
      parent: [
        { file: 'libs/parent/filea.ts', hash: 'a.hash' },
        { file: 'libs/parent/filea.spec.ts', hash: 'a.spec.hash' },
      ],
    };
    let builder = new ProjectGraphBuilder(undefined, projectFileMap);
    builder.addNode({
      name: 'parent',
      type: 'lib',
      data: {
        root: 'libs/parent',
        targets: {
          build: {
            inputs: ['prod'],
            executor: 'nx:run-commands',
          },
          test: {
            inputs: ['default'],
            dependsOn: ['build'],
            executor: 'nx:run-commands',
          },
        },
      },
    });
    let projectGraph = builder.getUpdatedProjectGraph();

    let taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['parent'],
      ['build', 'test'],
      undefined,
      {}
    );
    let nxJson = {
      namedInputs: {
        prod: ['!{projectRoot}/**/*.spec.ts'],
      },
    } as any;
    const planner = new HashPlanner(
      nxJson as any,
      transferProjectGraph(toRustProjectGraph(projectGraph))
    );
    const taskIds = Object.keys(taskGraph.tasks);

    const plans = planner.getPlans(taskIds, taskGraph);
    expect(plans).toMatchSnapshot();
  });

  it('should be able to handle multiple filesets per project', async () => {
    await withEnvironmentVariables(
      { MY_TEST_HASH_ENV: 'MY_TEST_HASH_ENV_VALUE' },
      async () => {
        let projectFileMap = {
          parent: [
            { file: 'libs/parent/filea.ts', hash: 'a.hash' },
            { file: 'libs/parent/filea.spec.ts', hash: 'a.spec.hash' },
          ],
          child: [
            { file: 'libs/child/fileb.ts', hash: 'b.hash' },
            { file: 'libs/child/fileb.spec.ts', hash: 'b.spec.hash' },
          ],
        };
        const builder = new ProjectGraphBuilder(undefined, projectFileMap);
        builder.addNode({
          name: 'parent',
          type: 'lib',
          data: {
            root: 'libs/parent',
            targets: {
              test: {
                inputs: ['default', '^prod'],
                executor: 'nx:run-commands',
              },
            },
          },
        });
        builder.addNode({
          name: 'child',
          type: 'lib',
          data: {
            root: 'libs/child',
            namedInputs: {
              prod: [
                '!{projectRoot}/**/*.spec.ts',
                '{workspaceRoot}/global2',
                { env: 'MY_TEST_HASH_ENV' },
              ],
            },
            targets: {
              test: {
                inputs: ['default'],
                executor: 'nx:run-commands',
              },
            },
          },
        });
        builder.addStaticDependency('parent', 'child', 'libs/parent/filea.ts');
        let projectGraph = builder.getUpdatedProjectGraph();
        let taskGraph = createTaskGraph(
          projectGraph,
          { build: ['^build'] },
          ['parent'],
          ['test'],
          undefined,
          {}
        );
        let nxJson = {
          namedInputs: {
            default: ['{projectRoot}/**/*', '{workspaceRoot}/global1'],
            prod: ['!{projectRoot}/**/*.spec.ts'],
          },
        };

        const planner = new HashPlanner(
          nxJson as any,
          transferProjectGraph(toRustProjectGraph(projectGraph))
        );
        const taskIds = Object.keys(taskGraph.tasks);

        const plans = planner.getPlans(taskIds, taskGraph);
        expect(plans).toMatchSnapshot();
      }
    );
  });

  it('should hash executors', async () => {
    let projectFileMap = {
      parent: [],
      child: [],
    };
    const builder = new ProjectGraphBuilder(undefined, projectFileMap);
    builder.addNode({
      name: 'proj',
      type: 'lib',
      data: {
        root: 'libs/proj',
        targets: {
          lint: {
            inputs: ['default'],
            executor: '@nx/eslint:lint',
          },
        },
      },
    });
    builder.addExternalNode({
      type: 'npm',
      name: 'npm:@nx/eslint',
      data: {
        packageName: '@nx/eslint',
        hash: 'hash1',
        version: '1.0.0',
      },
    });
    builder.addExternalNode({
      type: 'npm',
      name: 'npm:@nx/devkit',
      data: {
        packageName: '@nx/devkit',
        hash: 'hash2',
        version: '1.0.0',
      },
    });
    builder.addDependency(
      'npm:@nx/eslint',
      'npm:@nx/devkit',
      DependencyType.static
    );
    let projectGraph = builder.getUpdatedProjectGraph();
    let taskGraph = createTaskGraph(
      projectGraph,
      { build: ['^build'] },
      ['proj'],
      ['lint'],
      undefined,
      {}
    );
    let nxJson = {
      namedInputs: {
        default: ['{projectRoot}/**/*', '{workspaceRoot}/global1'],
        prod: ['!{projectRoot}/**/*.spec.ts'],
      },
    };

    const planner = new HashPlanner(
      nxJson as any,
      transferProjectGraph(toRustProjectGraph(projectGraph))
    );
    const taskIds = Object.keys(taskGraph.tasks);

    const plans = planner.getPlans(taskIds, taskGraph);
    expect(plans).toMatchSnapshot();
  });

  it('should build plans where the project graph has circular dependencies', async () => {
    let projectFileMap = {
      parent: [{ file: '/filea.ts', hash: 'a.hash' }],
      child: [{ file: '/fileb.ts', hash: 'b.hash' }],
    };
    let builder = new ProjectGraphBuilder(undefined, projectFileMap);
    builder.addNode({
      name: 'parent',
      type: 'lib',
      data: {
        root: 'libs/parent',
        targets: { build: { executor: 'nx:run-commands' } },
      },
    });
    builder.addNode({
      name: 'child',
      type: 'lib',
      data: {
        root: 'libs/child',
        targets: { build: { executor: 'nx:run-commands' } },
      },
    });
    builder.addStaticDependency('parent', 'child', '/filea.ts');
    builder.addStaticDependency('child', 'parent', '/fileb.ts');
    let projectGraph = builder.getUpdatedProjectGraph();
    let taskGraph = createTaskGraph(
      projectGraph,
      { build: ['^build'] },
      ['parent'],
      ['build'],
      undefined,
      {}
    );
    let nxJson = {} as any;
    const planner = new HashPlanner(
      nxJson as any,
      transferProjectGraph(toRustProjectGraph(projectGraph))
    );
    const taskIds = Object.keys(taskGraph.tasks);

    const plans = planner.getPlans(taskIds, taskGraph);
    expect(plans).toMatchSnapshot();
  });

  it('should build plans where a project specifies no external dependencies', async () => {
    let projectFileMap = {
      proj: [{ file: '/file.ts', hash: 'file.hash' }],
    };
    let builder = new ProjectGraphBuilder(undefined, projectFileMap);
    builder.addNode({
      name: 'proj',
      type: 'lib',
      data: {
        root: 'libs/proj',
        targets: {
          build: {
            executor: 'nx:run-commands',
            inputs: [
              {
                externalDependencies: [],
              },
            ],
          },
        },
      },
    });
    builder.addNode({
      name: 'child',
      type: 'lib',
      data: {
        root: 'libs/child',
        targets: { build: { executor: 'nx:run-commands' } },
      },
    });
    let projectGraph = builder.getUpdatedProjectGraph();
    let taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['proj'],
      ['build'],
      undefined,
      {}
    );
    let nxJson = {} as any;
    const planner = new HashPlanner(
      nxJson,
      transferProjectGraph(toRustProjectGraph(projectGraph))
    );
    const taskIds = Object.keys(taskGraph.tasks);

    const plans = planner.getPlans(taskIds, taskGraph);
    expect(plans['proj:build']).not.toContain('AllExternalDependencies');
  });

  describe('nx version', () => {
    function plan(
      inputs: any[] | undefined,
      { withNx = true }: { withNx?: boolean } = {}
    ) {
      const builder = new ProjectGraphBuilder(undefined, {
        proj: [{ file: '/file.ts', hash: 'file.hash' }],
      });
      builder.addNode({
        name: 'proj',
        type: 'lib',
        data: {
          root: 'libs/proj',
          targets: { lint: { executor: 'nx:run-commands', inputs } },
        },
      });
      builder.addExternalNode({
        name: 'npm:eslint',
        type: 'npm',
        data: { version: '9.0.0', packageName: 'eslint' },
      });
      if (withNx) {
        builder.addExternalNode({
          name: 'npm:nx',
          type: 'npm',
          data: { version: '23.0.0', packageName: 'nx' },
        });
      }
      const projectGraph = builder.getUpdatedProjectGraph();
      const taskGraph = createTaskGraph(
        projectGraph,
        {},
        ['proj'],
        ['lint'],
        undefined,
        {}
      );
      return new HashPlanner(
        {} as any,
        transferProjectGraph(toRustProjectGraph(projectGraph))
      ).getPlans(['proj:lint'], taskGraph)['proj:lint'];
    }

    it('is hashed for a target that declares its external dependencies', () => {
      expect(plan(['default', { externalDependencies: ['eslint'] }])).toEqual(
        expect.arrayContaining(['npm:eslint', 'npm:nx'])
      );
    });

    it('is not hashed twice when every external is hashed', () => {
      const lint = plan(undefined);
      expect(lint).toContain('AllExternalDependencies');
      expect(lint).not.toContain('npm:nx');
    });

    it('is skipped when the graph has no nx package', () => {
      const lint = plan(['default', { externalDependencies: ['eslint'] }], {
        withNx: false,
      });
      expect(lint).toContain('npm:eslint');
      expect(lint).not.toContain('npm:nx');
    });
  });

  it('should include npm projects', async () => {
    let projectFileMap = {
      app: [{ file: '/filea.ts', hash: 'a.hash' }],
    };
    let builder = new ProjectGraphBuilder(undefined, projectFileMap);
    builder.addNode({
      name: 'app',
      type: 'app',
      data: {
        root: 'apps/app',
        targets: { build: { executor: 'nx:run-commands' } },
      },
    });
    builder.addExternalNode({
      name: 'npm:react',
      type: 'npm',
      data: {
        version: '17.0.0',
        packageName: 'react',
      },
    });
    builder.addStaticDependency('app', 'npm:react', '/filea.ts');
    let projectGraph = builder.getUpdatedProjectGraph();
    let taskGraph = createTaskGraph(
      projectGraph,
      { build: ['^build'] },
      ['app'],
      ['build'],
      undefined,
      {}
    );
    let nxJson = {} as any;
    const transformed = transferProjectGraph(toRustProjectGraph(projectGraph));
    const planner = new HashPlanner(nxJson as any, transformed);

    const plans = planner.getPlans(['app:build'], taskGraph);
    expect(plans).toMatchSnapshot();
  });

  it.each(['explicit', 'executor', 'all'])(
    'should hash overlapping external closures once for %s inputs without losing sibling project inputs',
    (mode) => {
      const builder = new ProjectGraphBuilder();
      builder.addNode({
        name: 'app',
        type: 'app',
        data: {
          root: 'apps/app',
          targets: {
            build: {
              executor:
                mode === 'executor' ? '@nx/left:build' : 'nx:run-commands',
              inputs: [
                'default',
                '^prod',
                '^test',
                ...(mode === 'explicit'
                  ? [
                      {
                        externalDependencies: ['@nx/left', 'right', '@nx/left'],
                      },
                    ]
                  : []),
              ],
            },
          },
        },
      });
      builder.addNode({
        name: 'child',
        type: 'lib',
        data: {
          root: 'libs/child',
          namedInputs: {
            prod: ['{projectRoot}/prod.ts'],
            test: ['{projectRoot}/test.ts'],
          },
          targets: {},
        },
      });
      for (const packageName of ['@nx/left', 'right', 'shared', 'leaf']) {
        builder.addExternalNode({
          name: `npm:${packageName}`,
          type: 'npm',
          data: { packageName, version: '1.0.0' },
        });
      }
      builder.addImplicitDependency('app', 'child');
      builder.addImplicitDependency('child', 'app');
      builder.addImplicitDependency('app', 'npm:@nx/left');
      builder.addImplicitDependency('child', 'npm:@nx/left');
      builder.addImplicitDependency('child', 'npm:right');
      builder.addStaticDependency('npm:@nx/left', 'npm:shared');
      builder.addStaticDependency('npm:right', 'npm:shared');
      builder.addStaticDependency('npm:shared', 'npm:leaf');
      builder.addStaticDependency('npm:leaf', 'npm:shared');
      const graph = builder.getUpdatedProjectGraph();
      const tasks = createTaskGraph(
        graph,
        {},
        ['app'],
        ['build'],
        undefined,
        {}
      );
      const planner = new HashPlanner(
        {},
        transferProjectGraph(toRustProjectGraph(graph))
      );
      const plan = planner.getPlans(['app:build'], tasks)['app:build'];
      expect(
        plan.filter((instruction) => instruction.startsWith('npm:'))
      ).toEqual(
        mode === 'all'
          ? []
          : ['npm:@nx/left', 'npm:leaf', 'npm:right', 'npm:shared']
      );
      expect(plan).toContain('child:libs/child/prod.ts');
      expect(plan).toContain('child:libs/child/test.ts');
      expect(plan.includes('AllExternalDependencies')).toBe(mode === 'all');
      const hashGraph = (
        reverse: boolean,
        changes: {
          leafVersion?: string;
          prodHash?: string;
          ignoredHash?: string;
          acyclic?: boolean;
        } = {}
      ) => {
        const files = testOnlyTransferFileMap(
          {
            app: [],
            child: [
              {
                file: 'libs/child/prod.ts',
                hash: changes.prodHash ?? 'prod-hash',
              },
              { file: 'libs/child/test.ts', hash: 'test-hash' },
              {
                file: 'libs/child/ignored.ts',
                hash: changes.ignoredHash ?? 'ignored-hash',
              },
            ],
          },
          [{ file: 'nx.json', hash: 'nx-json-hash' }]
        );
        const transformed = toRustProjectGraph(graph);
        if (changes.acyclic) {
          transformed.dependencies.child =
            transformed.dependencies.child.filter((dep) => dep !== 'app');
        }
        if (changes.leafVersion)
          transformed.externalNodes['npm:leaf'].version = changes.leafVersion;
        if (reverse) {
          transformed.nodes = Object.fromEntries(
            Object.entries(transformed.nodes).reverse()
          );
          transformed.externalNodes = Object.fromEntries(
            Object.entries(transformed.externalNodes).reverse()
          );
          transformed.dependencies = Object.fromEntries(
            Object.entries(transformed.dependencies)
              .reverse()
              .map(([name, deps]) => [name, [...deps].reverse()])
          );
        }
        const ref = transferProjectGraph(transformed);
        const reorderedPlanner = new HashPlanner({}, ref);
        expect(
          reorderedPlanner.getPlans(['app:build'], tasks)['app:build']
        ).toEqual(plan);
        const hasher = new TaskHasher(
          tempFs.tempDir,
          ref,
          files.projectFiles,
          files.allWorkspaceFiles,
          Buffer.from('{}'),
          {},
          undefined,
          { selectivelyHashTsConfig: false },
          files.ignoredIndex,
          reorderedPlanner
        );
        return hasher.hashPlans(
          reorderedPlanner.getPlansReference(
            ['app:build'],
            nativeTaskGraph(tasks)
          ),
          { 'app:build': {} },
          tempFs.tempDir,
          true
        )['app:build'];
      };
      const hash = hashGraph(false);
      expect(hash).toMatchSnapshot(`overlapping external ${mode} hash`);
      expect(hashGraph(true)).toEqual(hash);
      expect(hashGraph(false, { leafVersion: '2.0.0' }).value).not.toBe(
        hash.value
      );
      expect(hashGraph(false, { prodHash: 'changed' }).value).not.toBe(
        hash.value
      );
      expect(hashGraph(false, { ignoredHash: 'changed' })).toEqual(hash);
      // Removing the back-edge enables subtree memoization. The same inputs
      // must survive both the initial plan and the subsequent cached call.
      expect(hashGraph(false, { acyclic: true })).toEqual(hash);
      expect(hashGraph(true, { acyclic: true })).toEqual(hash);
      expect(
        hashGraph(false, { acyclic: true, leafVersion: '2.0.0' }).value
      ).not.toBe(hash.value);
      expect(
        hashGraph(false, { acyclic: true, prodHash: 'changed' }).value
      ).not.toBe(hash.value);
    }
  );

  it.each([
    {
      name: 'a third-party executor with declared externals',
      executor: 'nx:run-commands',
      declared: ['declared'],
      expected: ['npm:declared', 'npm:declared-dep'],
    },
    {
      name: 'a third-party executor without declared externals',
      executor: 'nx:run-commands',
      expected: ['AllExternalDependencies'],
    },
    {
      name: 'a third-party executor declaring no externals',
      executor: 'nx:run-commands',
      declared: [],
      expected: [],
    },
    {
      name: 'an installed @nx executor with declared externals',
      executor: '@nx/installed:build',
      declared: ['declared'],
      expected: [
        'npm:@nx/installed',
        'npm:declared',
        'npm:declared-dep',
        'npm:installed-dep',
      ],
    },
    {
      name: 'an installed @nx executor without declared externals',
      executor: '@nx/installed:build',
      expected: ['npm:@nx/installed', 'npm:installed-dep'],
    },
    {
      name: 'a local @nx executor named after its project',
      executor: '@nx/local:build',
      expected: ['@nx/local:libs/local/**/*', 'AllExternalDependencies'],
    },
    {
      name: 'a local @nx executor found by package name',
      executor: '@nrwl/packaged:build',
      expected: [
        'packaged-plugin:libs/packaged/**/*',
        'AllExternalDependencies',
      ],
    },
    {
      name: 'a local @nx executor found by tsconfig path alias',
      executor: '@nx/aliased:build',
      expected: [
        'differently-named:libs/differently-named/**/*',
        'AllExternalDependencies',
      ],
    },
    {
      name: 'a local @nx executor with declared externals',
      executor: '@nx/local:build',
      declared: ['declared'],
      expected: [
        '@nx/local:libs/local/**/*',
        'npm:declared',
        'npm:declared-dep',
      ],
    },
    {
      name: 'an @nx executor that is neither installed nor a project',
      executor: '@nx/missing:build',
      expected: ['AllExternalDependencies'],
    },
  ])(
    'should plan executor inputs for $name',
    ({ executor, declared, expected }) => {
      const builder = new ProjectGraphBuilder();
      builder.addNode({
        name: 'app',
        type: 'app',
        data: {
          root: 'apps/app',
          targets: {
            build: {
              executor,
              inputs: [
                '{projectRoot}/**/*',
                ...(declared ? [{ externalDependencies: declared }] : []),
              ],
            },
          },
        },
      });
      builder.addNode({
        name: '@nx/local',
        type: 'lib',
        data: { root: 'libs/local', targets: {} },
      });
      builder.addNode({
        name: 'packaged-plugin',
        type: 'lib',
        data: {
          root: 'libs/packaged',
          metadata: { js: { packageName: '@nrwl/packaged' } },
          targets: {},
        },
      });
      builder.addNode({
        name: 'differently-named',
        type: 'lib',
        data: { root: 'libs/differently-named', targets: {} },
      });
      tempFs.createFileSync(
        'tsconfig.base.json',
        JSON.stringify({
          compilerOptions: {
            paths: {
              '@nx/aliased': ['libs/differently-named/src/index.ts'],
            },
          },
        })
      );
      for (const packageName of [
        '@nx/installed',
        'installed-dep',
        'declared',
        'declared-dep',
        'unrelated',
      ]) {
        builder.addExternalNode({
          name: `npm:${packageName}`,
          type: 'npm',
          data: { packageName, version: '1.0.0' },
        });
      }
      builder.addStaticDependency('npm:@nx/installed', 'npm:installed-dep');
      builder.addStaticDependency('npm:declared', 'npm:declared-dep');
      const graph = builder.getUpdatedProjectGraph();
      const tasks = createTaskGraph(
        graph,
        {},
        ['app'],
        ['build'],
        undefined,
        {}
      );
      const planner = new HashPlanner(
        {},
        transferProjectGraph(toRustProjectGraph(graph, tempFs.tempDir))
      );
      const plan = planner.getPlans(['app:build'], tasks)['app:build'];

      expect(
        plan.filter(
          (instruction) =>
            instruction.startsWith('npm:') ||
            instruction === 'AllExternalDependencies' ||
            (!instruction.startsWith('app:') && instruction.includes(':libs/'))
        )
      ).toEqual(expected);
    }
  );

  it('should invalidate a task when its tsconfig-aliased local executor changes', () => {
    tempFs.createFileSync(
      'tsconfig.base.json',
      JSON.stringify({
        compilerOptions: {
          paths: { '@nx/aliased': ['libs/plugin-src/src/index.ts'] },
        },
      })
    );
    const builder = new ProjectGraphBuilder();
    builder.addNode({
      name: 'app',
      type: 'app',
      data: {
        root: 'apps/app',
        targets: {
          build: {
            executor: '@nx/aliased:build',
            inputs: ['{projectRoot}/**/*'],
          },
        },
      },
    });
    builder.addNode({
      name: 'plugin-src',
      type: 'lib',
      data: { root: 'libs/plugin-src', targets: {} },
    });
    const graph = builder.getUpdatedProjectGraph();
    const tasks = createTaskGraph(graph, {}, ['app'], ['build'], undefined, {});
    const ref = transferProjectGraph(toRustProjectGraph(graph, tempFs.tempDir));
    const planner = new HashPlanner({}, ref);

    const hashWithExecutorSource = (executorHash: string) => {
      const files = testOnlyTransferFileMap(
        {
          app: [{ file: 'apps/app/main.ts', hash: 'app-hash' }],
          'plugin-src': [
            { file: 'libs/plugin-src/src/index.ts', hash: executorHash },
          ],
        },
        []
      );
      const hasher = new TaskHasher(
        tempFs.tempDir,
        ref,
        files.projectFiles,
        files.allWorkspaceFiles,
        Buffer.from('{}'),
        {},
        undefined,
        { selectivelyHashTsConfig: false },
        files.ignoredIndex,
        planner
      );
      return hasher.hashPlans(
        planner.getPlansReference(['app:build'], nativeTaskGraph(tasks)),
        { 'app:build': {} },
        tempFs.tempDir,
        true
      )['app:build'].value;
    };

    expect(hashWithExecutorSource('changed')).not.toBe(
      hashWithExecutorSource('original')
    );
  });

  it('should interpolate {projectRoot} and {projectName} in {workspaceRoot} input patterns', async () => {
    let projectFileMap = {
      parent: [
        { file: 'libs/parent/file.go', hash: 'go.hash' },
        { file: 'libs/parent/file.ts', hash: 'ts.hash' },
      ],
    };
    let builder = new ProjectGraphBuilder(undefined, projectFileMap);
    builder.addNode({
      name: 'parent',
      type: 'lib',
      data: {
        root: 'libs/parent',
        targets: {
          build: {
            inputs: ['goSource'],
            executor: 'nx:run-commands',
          },
        },
      },
    });
    let projectGraph = builder.getUpdatedProjectGraph();
    let taskGraph = createTaskGraph(
      projectGraph,
      {},
      ['parent'],
      ['build'],
      undefined,
      {}
    );
    let nxJson = {
      namedInputs: {
        goSource: ['{workspaceRoot}/{projectRoot}/**/*.go'],
      },
    };
    const planner = new HashPlanner(
      nxJson as any,
      transferProjectGraph(toRustProjectGraph(projectGraph))
    );
    const plans = planner.getPlans(['parent:build'], taskGraph);
    // {projectRoot} should be interpolated to 'libs/parent', so the workspace fileset
    // should have '{projectRoot}' replaced in the instruction ('{workspaceRoot}/' is stripped later during hashing)
    expect(plans['parent:build']).toContain(
      'workspace:[{workspaceRoot}/libs/parent/**/*.go]'
    );
    // The original pattern with uninterpolated {projectRoot} should NOT be present
    expect(plans['parent:build']).not.toContain(
      'workspace:[{workspaceRoot}/{projectRoot}/**/*.go]'
    );
  });

  describe('dependentTasksOutputFiles', () => {
    it('should depend on dependent tasks output files', async () => {
      const projectFileMap = {
        parent: [
          { file: 'libs/parent/filea.ts', hash: 'a.hash' },
          { file: 'libs/parent/filea.spec.ts', hash: 'a.spec.hash' },
        ],
        child: [
          { file: 'libs/child/fileb.ts', hash: 'b.hash' },
          { file: 'libs/child/fileb.spec.ts', hash: 'b.spec.hash' },
        ],
        grandchild: [
          { file: 'libs/grandchild/filec.ts', hash: 'c.hash' },
          { file: 'libs/grandchild/filec.spec.ts', hash: 'c.spec.hash' },
        ],
      };

      let builder = new ProjectGraphBuilder(undefined, projectFileMap);
      builder.addNode({
        name: 'parent',
        type: 'lib',
        data: {
          root: 'libs/parent',
          targets: {
            build: {
              dependsOn: ['^build'],
              inputs: ['prod', 'deps'],
              executor: 'nx:run-commands',
              outputs: ['{workspaceRoot}/dist/{projectRoot}'],
            },
          },
        },
      });
      builder.addNode({
        name: 'child',
        type: 'lib',
        data: {
          root: 'libs/child',
          targets: {
            build: {
              dependsOn: ['^build'],
              inputs: ['prod', 'deps'],
              executor: 'nx:run-commands',
              outputs: ['{workspaceRoot}/dist/{projectRoot}'],
            },
          },
        },
      });

      builder.addNode({
        name: 'grandchild',
        type: 'lib',
        data: {
          root: 'libs/grandchild',
          targets: {
            build: {
              dependsOn: ['^build'],
              inputs: ['prod', 'deps'],
              executor: 'nx:run-commands',
              outputs: ['{workspaceRoot}/dist/{projectRoot}'],
            },
          },
        },
      });

      builder.addStaticDependency('parent', 'child', 'libs/parent/filea.ts');
      builder.addStaticDependency('child', 'grandchild', 'libs/child/fileb.ts');

      let projectGraph = builder.getUpdatedProjectGraph();
      let taskGraph = createTaskGraph(
        projectGraph,
        { build: ['^build'] },
        ['parent'],
        ['build'],
        undefined,
        {}
      );

      let nxJson = {
        namedInputs: {
          prod: ['!{projectRoot}/**/*.spec.ts'],
          deps: [{ dependentTasksOutputFiles: '**/*.d.ts', transitive: true }],
        },
        targetDefaults: {
          build: {
            dependsOn: ['^build'],
            inputs: ['prod', 'deps'],
            executor: 'nx:run-commands',
            options: {
              outputPath: 'dist/libs/{projectRoot}',
            },
            outputs: ['{options.outputPath}'],
          },
        },
      } as any;

      await tempFs.createFiles({
        'dist/libs/child/index.d.ts': '',
        'dist/libs/grandchild/index.d.ts': '',
      });

      const transformed = transferProjectGraph(
        toRustProjectGraph(projectGraph)
      );
      const planner = new HashPlanner(nxJson, transformed);

      const plans = planner.getPlans(['parent:build'], taskGraph);
      expect(plans).toMatchSnapshot();
    });
  });
  describe('continuous dependencies', () => {
    it("hashes a continuous dependency's inputs into the task it serves", () => {
      const builder = new ProjectGraphBuilder(undefined, {
        parent: [{ file: 'libs/parent/filea.ts', hash: 'a.hash' }],
        child: [{ file: 'libs/child/fileb.ts', hash: 'b.hash' }],
      });
      builder.addNode({
        name: 'child',
        type: 'lib',
        data: {
          root: 'libs/child',
          targets: {
            serve: { executor: 'nx:run-commands', continuous: true },
          },
        },
      });
      builder.addNode({
        name: 'parent',
        type: 'lib',
        data: {
          root: 'libs/parent',
          targets: {
            test: {
              executor: 'nx:run-commands',
              inputs: ['{projectRoot}/**/*'],
              dependsOn: [{ projects: 'child', target: 'serve' }],
            },
          },
        },
      });
      const projectGraph = builder.getUpdatedProjectGraph();
      const taskGraph = createTaskGraph(
        projectGraph,
        {},
        ['parent'],
        ['test'],
        undefined,
        {}
      );
      const planner = new HashPlanner(
        {} as any,
        transferProjectGraph(toRustProjectGraph(projectGraph))
      );

      // The dependency serving this task runs in its own process, so only its
      // declared inputs can stand in for what it reads.
      expect(taskGraph.continuousDependencies['parent:test']).toContainEqual({
        id: 'child:serve',
      });
      expect(
        planner.getPlans(['parent:test'], taskGraph)['parent:test']
      ).toContain('child:libs/child/**/*');
    });

    it('follows the servers that serve a continuous dependency', () => {
      const builder = new ProjectGraphBuilder(undefined, {
        parent: [{ file: 'libs/parent/filea.ts', hash: 'a.hash' }],
        child: [{ file: 'libs/child/fileb.ts', hash: 'b.hash' }],
        grandchild: [{ file: 'libs/grandchild/filec.ts', hash: 'c.hash' }],
      });
      // grandchild serves child over the network: no project dependency, so
      // only the task graph links them.
      builder.addNode({
        name: 'grandchild',
        type: 'lib',
        data: {
          root: 'libs/grandchild',
          targets: {
            serve: { executor: 'nx:run-commands', continuous: true },
          },
        },
      });
      builder.addNode({
        name: 'child',
        type: 'lib',
        data: {
          root: 'libs/child',
          targets: {
            serve: {
              executor: 'nx:run-commands',
              continuous: true,
              dependsOn: [{ projects: 'grandchild', target: 'serve' }],
            },
          },
        },
      });
      builder.addNode({
        name: 'parent',
        type: 'lib',
        data: {
          root: 'libs/parent',
          targets: {
            test: {
              executor: 'nx:run-commands',
              inputs: ['{projectRoot}/**/*'],
              dependsOn: [{ projects: 'child', target: 'serve' }],
            },
          },
        },
      });
      const projectGraph = builder.getUpdatedProjectGraph();
      const taskGraph = createTaskGraph(
        projectGraph,
        {},
        ['parent'],
        ['test'],
        undefined,
        {}
      );
      const planner = new HashPlanner(
        {} as any,
        transferProjectGraph(toRustProjectGraph(projectGraph))
      );

      expect(taskGraph.continuousDependencies['child:serve']).toContainEqual({
        id: 'grandchild:serve',
      });
      const plan = planner.getPlans(['parent:test'], taskGraph)['parent:test'];
      expect(plan).toContain('child:libs/child/**/*');
      expect(plan).toContain('grandchild:libs/grandchild/**/*');
    });

    // Builds the served/server pair the tests below vary: parent:test depends
    // on child:serve, a continuous target with the given configuration.
    function servedBy(
      serve: Record<string, unknown>,
      extraTargets: Record<string, unknown> = {},
      externals: string[] = [],
      testInputs: unknown[] = ['{projectRoot}/**/*']
    ) {
      const builder = new ProjectGraphBuilder(undefined, {
        parent: [{ file: 'libs/parent/filea.ts', hash: 'a.hash' }],
        child: [{ file: 'libs/child/fileb.ts', hash: 'b.hash' }],
      });
      for (const name of externals) {
        builder.addExternalNode({
          name: `npm:${name}`,
          type: 'npm',
          data: { packageName: name, version: '1.0.0', hash: `${name}.hash` },
        });
      }
      builder.addNode({
        name: 'child',
        type: 'lib',
        data: {
          root: 'libs/child',
          targets: {
            serve: { executor: 'nx:run-commands', continuous: true, ...serve },
            ...extraTargets,
          },
        },
      });
      builder.addNode({
        name: 'parent',
        type: 'lib',
        data: {
          root: 'libs/parent',
          targets: {
            test: {
              executor: 'nx:run-commands',
              inputs: testInputs,
              dependsOn: [{ projects: 'child', target: 'serve' }],
            },
          },
        },
      });
      const projectGraph = builder.getUpdatedProjectGraph();
      const taskGraph = createTaskGraph(
        projectGraph,
        {},
        ['parent'],
        ['test'],
        undefined,
        {}
      );
      const planner = new HashPlanner(
        {} as any,
        transferProjectGraph(toRustProjectGraph(projectGraph))
      );
      return { planner, taskGraph };
    }

    it("hashes a continuous dependency's external dependencies", () => {
      const { planner, taskGraph } = servedBy(
        { inputs: ['{projectRoot}/**/*', { externalDependencies: ['vite'] }] },
        {},
        ['vite', 'cypress'],
        ['{projectRoot}/**/*', { externalDependencies: ['cypress'] }]
      );

      const plan = planner.getPlans(['parent:test'], taskGraph)['parent:test'];
      expect(plan).toContain('npm:cypress');
      expect(plan).toContain('npm:vite');
      expect(plan).not.toContain('AllExternalDependencies');
    });

    it('hashes all external dependencies for a continuous dependency that declares none', () => {
      // The served task declares its own, so the fallback can only be the server's.
      const { planner, taskGraph } = servedBy(
        {},
        {},
        ['cypress'],
        ['{projectRoot}/**/*', { externalDependencies: ['cypress'] }]
      );

      const plan = planner.getPlans(['parent:test'], taskGraph)['parent:test'];
      expect(plan).not.toContain('npm:cypress');
      expect(plan).toContain('AllExternalDependencies');
    });

    it("hashes the outputs of a continuous dependency's own dependencies", () => {
      const { planner, taskGraph } = servedBy(
        {
          dependsOn: ['build'],
          inputs: [
            '{projectRoot}/**/*',
            { dependentTasksOutputFiles: '**/*.d.ts', transitive: true },
          ],
        },
        {
          build: {
            executor: 'nx:run-commands',
            outputs: ['{workspaceRoot}/dist/libs/child'],
          },
        }
      );

      // parent:test has no task dependency of its own; the TaskOutput entry
      // is what makes hash_plans_upfront hold it back until child:build ran.
      expect(taskGraph.dependencies['parent:test']).toEqual([]);
      const plan = planner.getPlans(['parent:test'], taskGraph)['parent:test'];
      expect(plan).toContain('child:libs/child/**/*');
      expect(plan).toContain('**/*.d.ts:dist/libs/child');
    });

    it('terminates on a cycle of continuous dependencies and hashes each server once', () => {
      const { planner, taskGraph } = servedBy({});
      // child:serve is (nonsensically) served by parent:test, closing a loop.
      taskGraph.continuousDependencies['child:serve'] = [{ id: 'parent:test' }];

      const plan = planner.getPlans(['parent:test'], taskGraph)['parent:test'];
      expect(
        plan.filter((entry) => entry === 'child:libs/child/**/*')
      ).toHaveLength(1);
      expect(
        plan.filter((entry) => entry === 'parent:libs/parent/**/*')
      ).toHaveLength(1);
    });

    it('hashes a server shared by two continuous dependencies once', () => {
      const builder = new ProjectGraphBuilder(undefined, {
        parent: [{ file: 'libs/parent/filea.ts', hash: 'a.hash' }],
        left: [{ file: 'libs/left/fileb.ts', hash: 'b.hash' }],
        right: [{ file: 'libs/right/filec.ts', hash: 'c.hash' }],
        shared: [{ file: 'libs/shared/filed.ts', hash: 'd.hash' }],
      });
      const serve = (dependsOn?: unknown[]) => ({
        executor: 'nx:run-commands',
        continuous: true,
        ...(dependsOn ? { dependsOn } : {}),
      });
      builder.addNode({
        name: 'shared',
        type: 'lib',
        data: { root: 'libs/shared', targets: { serve: serve() } },
      });
      for (const name of ['left', 'right']) {
        builder.addNode({
          name,
          type: 'lib',
          data: {
            root: `libs/${name}`,
            targets: {
              serve: serve([{ projects: 'shared', target: 'serve' }]),
            },
          },
        });
      }
      builder.addNode({
        name: 'parent',
        type: 'lib',
        data: {
          root: 'libs/parent',
          targets: {
            test: {
              executor: 'nx:run-commands',
              inputs: ['{projectRoot}/**/*'],
              dependsOn: [
                { projects: 'left', target: 'serve' },
                { projects: 'right', target: 'serve' },
              ],
            },
          },
        },
      });
      const projectGraph = builder.getUpdatedProjectGraph();
      const taskGraph = createTaskGraph(
        projectGraph,
        {},
        ['parent'],
        ['test'],
        undefined,
        {}
      );
      const planner = new HashPlanner(
        {} as any,
        transferProjectGraph(toRustProjectGraph(projectGraph))
      );

      const plan = planner.getPlans(['parent:test'], taskGraph)['parent:test'];
      for (const name of ['left', 'right', 'shared']) {
        expect(
          plan.filter((entry) => entry === `${name}:libs/${name}/**/*`)
        ).toHaveLength(1);
      }
    });
  });
  describe('ultracache configurations', () => {
    // Tracked reads only, unless a test turns unstable files back on.
    function excludeUnstableFiles(
      taskGraph: ReturnType<typeof createTaskGraph>
    ) {
      for (const task of Object.values(taskGraph.tasks)) {
        task.ultracache = { includeUnstableFiles: false };
      }
    }

    function fixture(
      opts: {
        cyclic?: boolean;
        extraParentInputs?: unknown[];
      } = {}
    ) {
      const builder = new ProjectGraphBuilder(undefined, {
        parent: [
          { file: 'libs/parent/filea.ts', hash: 'a.hash' },
          { file: 'libs/parent/package.json', hash: 'p.hash' },
        ],
        child: [{ file: 'libs/child/fileb.ts', hash: 'b.hash' }],
      });
      builder.addNode({
        name: 'parent',
        type: 'lib',
        data: {
          root: 'libs/parent',
          targets: {
            build: {
              executor: 'nx:run-commands',
              inputs: [
                'prod',
                '^prod',
                { env: 'TESTENV' },
                { runtime: 'echo runtime123' },
                { json: '{projectRoot}/package.json', fields: ['version'] },
                { fileset: '{projectRoot}/generated', includeIgnored: true },
                ...(opts.extraParentInputs ?? []),
              ],
              outputs: ['{workspaceRoot}/dist/libs/parent'],
            },
          },
        },
      });
      builder.addNode({
        name: 'child',
        type: 'lib',
        data: {
          root: 'libs/child',
          namedInputs: { prod: ['default', '!{workspaceRoot}/**/*.md'] },
          targets: {
            build: {
              executor: 'nx:run-commands',
              outputs: ['{workspaceRoot}/dist/libs/child'],
            },
          },
        },
      });
      builder.addStaticDependency('parent', 'child', 'libs/parent/filea.ts');
      if (opts.cyclic) {
        builder.addStaticDependency('child', 'parent', 'libs/child/fileb.ts');
      }
      const projectGraph = builder.getUpdatedProjectGraph();
      const taskGraph = createTaskGraph(
        projectGraph,
        { build: ['^build'] },
        ['parent'],
        ['build'],
        undefined,
        {}
      );
      excludeUnstableFiles(taskGraph);
      const nxJson = {
        namedInputs: { prod: ['default', '!{projectRoot}/**/*.spec.ts'] },
      } as any;
      const planner = new HashPlanner(
        nxJson,
        transferProjectGraph(toRustProjectGraph(projectGraph))
      );
      return { planner, taskGraph, projectGraph };
    }

    /** The task graph a continuous dependency produces, e.g. an e2e on a serve. */
    function withContinuousDependency(taskGraph: any) {
      return {
        ...taskGraph,
        tasks: {
          ...taskGraph.tasks,
          'child:build': {
            ...taskGraph.tasks['child:build'],
            continuous: true,
          },
        },
        continuousDependencies: { 'parent:build': [{ id: 'child:build' }] },
      };
    }

    const configurationDbDir = join(
      tmpdir(),
      `nx-planner-ultracache-${process.pid}-${Date.now()}`
    );
    const configurationDb = connectToNxDb(configurationDbDir, 'ultracache');
    afterAll(() => {
      closeDbConnection(configurationDb);
      rmSync(configurationDbDir, { recursive: true, force: true });
    });
    let setCount = 0;
    /** Stores a set with the given entries and loads it as the daemon would. */
    function configurationsFor(
      entries: Record<
        string,
        {
          inputs?: string[];
          outputs?: string[];
          includeUnstableFiles?: boolean;
        }
      >
    ) {
      const commit = `c${setCount++}`.padEnd(40, 'c');
      new UltracacheConfigurationStore(configurationDb).import({
        requestedCommit: commit,
        configurationsJson: JSON.stringify(
          Object.fromEntries(
            Object.entries(entries).map(([id, e]) => [
              id,
              {
                commit,
                inputs: e.inputs ?? [],
                outputs: e.outputs ?? [],
                includeUnstableFiles: e.includeUnstableFiles,
              },
            ])
          )
        ),
      });
      return new UltracacheConfigurationStore(configurationDb).get(commit);
    }

    it.each([null, undefined])(
      'treats a nullish includeUnstableFiles (%s) as absent on JS import',
      (includeUnstableFiles) => {
        const { planner, taskGraph } = fixture();
        const id = 'parent:build';
        delete taskGraph.tasks[id].ultracache;
        const store = new UltracacheConfigurationStore(configurationDb);
        const entry = {
          commit: 'head',
          inputs: ['dist/libs/child/report.json'],
        };
        const omitted = store.importEntries('omitted', { [id]: entry });
        // Untyped JS clients can also send null for a missing boolean.
        const imported = store.importEntries('nullish', {
          [id]: { ...entry, includeUnstableFiles } as typeof entry,
        });
        expect(planner.getPlans([id], taskGraph, imported)).toEqual(
          planner.getPlans([id], taskGraph, omitted)
        );
        expect(getUltracacheDeferredTaskIds(imported, taskGraph)).toEqual([id]);
      }
    );

    it('keeps task hashes, exclusions, diagnostics and deferral identical across import formats', async () => {
      const { planner, taskGraph, projectGraph } = fixture();
      // The files are written after the file map is built, so read the disk.
      delete taskGraph.tasks['parent:build'].ultracache;
      delete taskGraph.tasks['child:build'].ultracache;
      const taskIds = ['parent:build', 'child:build'];
      const parent = {
        inputs: [
          'libs/parent/src/**/*.ts',
          '!libs/parent/src/**/*.spec.ts',
          'dist/libs/child/report.json',
          'libs/child/fileb.ts',
        ],
        outputs: ['dist/parent/log.txt'],
        includeUnstableFiles: true,
      };
      const child = {
        inputs: ['libs/child/fileb.ts'],
        outputs: ['dist/libs/child/report.json'],
        includeUnstableFiles: false,
      };
      const configs = { 'parent:build': parent, 'child:build': child };
      const sha = (bytes: string) =>
        createHash('sha256').update(bytes).digest('hex');
      const writeObject = (value: unknown) => {
        const bytes = JSON.stringify(value);
        const id = sha(bytes);
        writeFileSync(join(configurationDbDir, id + '.json'), bytes);
        return { id, sizeBytes: Buffer.byteLength(bytes) };
      };
      const globs = [...parent.inputs, ...parent.outputs];
      const page = writeObject(
        Object.fromEntries(globs.map((glob, id) => [glob, id]))
      );
      const compact = writeObject({
        inputs: parent.inputs.map((g) => globs.indexOf(g)),
        outputs: parent.outputs.map((g) => globs.indexOf(g)),
        includeUnstableFiles: parent.includeUnstableFiles,
      });
      const v2 = writeObject(child);
      const parentId = sha(JSON.stringify(parent));
      const manifestPath = join(configurationDbDir, 'manifest.json');
      writeFileSync(
        manifestPath,
        JSON.stringify({
          enabled: true,
          updatedAt: 7,
          tasks: {
            'parent:build': {
              commit: 'ancestor',
              project: 'parent',
              artifactId: parentId,
            },
            'child:build': {
              commit: 'head',
              project: 'child',
              artifactId: v2.id,
            },
          },
          artifacts: {
            [parentId]: {
              sizeBytes: compact.sizeBytes,
              storageVersion: 3,
              objectChecksum: compact.id,
              dictionaryPageIds: [page.id],
            },
            [v2.id]: { sizeBytes: v2.sizeBytes },
          },
          dictionaryPages: { [page.id]: { sizeBytes: page.sizeBytes } },
        })
      );
      const db = new UltracacheConfigurationStore(configurationDb);
      const legacy = configurationsFor(configs);
      const fromObject = db.importEntries(
        'legacy-object',
        Object.fromEntries(
          Object.entries(configs).map(([id, config]) => [
            id,
            { commit: 'head', ...config },
          ])
        )
      );
      const imported = db.importFiles('head', manifestPath, configurationDbDir);
      const pinned = db.getVersion('head', imported.resolution.fetchedAt);
      await tempFs.createFiles({
        'libs/parent/src/file.ts': 'included',
        'libs/parent/src/ignored.spec.ts': 'excluded',
        'libs/child/fileb.ts': 'shared',
        'dist/libs/child/report.json': '{}',
        'dist/parent/log.txt': 'recorded output',
      });
      const files = testOnlyTransferFileMap({ parent: [], child: [] }, []);
      const hasher = new TaskHasher(
        tempFs.tempDir,
        transferProjectGraph(toRustProjectGraph(projectGraph)),
        files.projectFiles,
        files.allWorkspaceFiles,
        Buffer.from('{}'),
        {},
        undefined,
        { selectivelyHashTsConfig: false },
        files.ignoredIndex,
        planner
      );
      const hash = (handle: typeof legacy) =>
        hasher.hashPlans(
          planner.getPlansReference(
            taskIds,
            nativeTaskGraph(taskGraph),
            handle
          ),
          { 'parent:build': {}, 'child:build': {} },
          tempFs.tempDir,
          true
        );
      const expected = hash(legacy);
      expect(expected['child:build'].inputs.files).not.toContain(
        'libs/child/fileb.ts'
      );
      expect(expected['parent:build'].inputs.files).toContain(
        'libs/parent/src/file.ts'
      );
      expect(expected['parent:build'].inputs.files).not.toContain(
        'libs/parent/src/ignored.spec.ts'
      );
      expect(expected['parent:build'].inputs.files).not.toContain(
        'dist/parent/log.txt'
      );
      for (const handle of [fromObject, imported, pinned]) {
        expect(hash(handle)).toEqual(expected);
        const report = getUltracacheReport(handle, {
          ...getUltracacheSettings(taskGraph),
          'missing:task': null,
        });
        expect(report.used).toEqual(['child:build', 'parent:build']);
        expect(report.diagnostics).toEqual([
          expect.objectContaining({
            taskId: 'missing:task',
            reason: 'missing',
          }),
        ]);
        expect(getUltracacheDeferredTaskIds(handle, taskGraph)).toEqual([
          'parent:build',
        ]);
      }
    });

    it('leaves plans byte-identical when no task has an Ultracache configuration', () => {
      const { planner, taskGraph } = fixture();
      const plain = planner.getPlans(['parent:build'], taskGraph);
      expect(plain['parent:build']).toEqual(
        expect.arrayContaining([
          'parent:libs/parent/**/*,!libs/parent/**/*.spec.ts',
          'child:libs/child/**/*',
          'workspace:[!{workspaceRoot}/**/*.md]',
          'parent:TsConfig',
          'parent:json:libs/parent/package.json[version]',
          'files:[libs/parent/generated]',
        ])
      );
      expect(
        planner.getPlans(['parent:build'], taskGraph, configurationsFor({}))
      ).toEqual(plain);
      expect(
        planner.getPlans(
          ['parent:build'],
          taskGraph,
          configurationsFor({ 'child:build': {} })
        )['parent:build']
      ).toEqual(plain['parent:build']);
      expect(plain['parent:build']).not.toContainEqual(
        expect.stringMatching(/^io-snapshot:/)
      );
    });

    it('marks a task by its own ultracache settings, so no configuration moves it', () => {
      const { planner, taskGraph } = fixture();
      const planFor = (configurations: ReturnType<typeof configurationsFor>) =>
        planner.getPlans(['parent:build'], taskGraph, configurations)[
          'parent:build'
        ];
      const marker = (configurations: ReturnType<typeof configurationsFor>) =>
        planFor(configurations).find((i) => i.startsWith('io-snapshot:'));
      const base = {
        'parent:build': {
          inputs: ['libs/parent/filea.ts'],
          outputs: ['dist/parent/a.js'],
        },
        'child:build': { inputs: ['libs/child/fileb.ts'] },
      };
      const same = marker(configurationsFor(base));
      const childChanged = marker(
        configurationsFor({
          ...base,
          'child:build': { inputs: ['libs/child/other.ts'] },
        })
      );
      const parentWroteMore = marker(
        configurationsFor({
          ...base,
          'parent:build': {
            ...base['parent:build'],
            outputs: ['dist/parent/a.js', 'dist/parent/b.js'],
          },
        })
      );
      const parentReadOther = configurationsFor({
        ...base,
        'parent:build': {
          ...base['parent:build'],
          inputs: ['libs/parent/other.ts'],
        },
      });

      expect(same).toMatch(/^io-snapshot:\d+$/);
      expect(childChanged).toBe(same);
      // Outputs come from the declaration, so recorded writes don't count.
      expect(parentWroteMore).toBe(same);
      // The reads are hashed as the file group they become, so they move the
      // plan without moving the digest — hashing them here too would make a
      // read the plan drops, or one naming a missing file, move the key.
      expect(marker(parentReadOther)).toBe(same);
      expect(planFor(parentReadOther)).not.toEqual(
        planFor(configurationsFor(base))
      );
    });

    it('hashes observed reads that declared negations exclude', () => {
      const { planner, taskGraph } = fixture();
      const plan = planner.getPlans(
        ['parent:build'],
        taskGraph,
        configurationsFor({
          'parent:build': {
            inputs: ['libs/child/readme.md', 'libs/parent/a.spec.ts'],
          },
        })
      )['parent:build'];
      expect(plan).toContain('child:libs/child/readme.md');
      expect(plan).toContain('parent:libs/parent/a.spec.ts');
    });

    it("keeps an always input's declared files", () => {
      const read = configurationsFor({
        'parent:build': { inputs: ['libs/parent/filea.ts'] },
      });
      const planWith = (always: boolean) => {
        const { planner, taskGraph } = fixture({
          extraParentInputs: [{ input: 'prod', projects: ['child'], always }],
        });
        return planner.getPlans(['parent:build'], taskGraph, read)[
          'parent:build'
        ];
      };

      expect(planWith(false)).not.toContain('child:libs/child/**/*');
      expect(planWith(true)).toContain('child:libs/child/**/*');
    });

    it("keeps a continuous dependency's inputs in the task it serves", () => {
      const { planner, taskGraph } = fixture();
      const plan = planner.getPlans(
        ['parent:build'],
        withContinuousDependency(taskGraph),
        configurationsFor({
          'parent:build': { inputs: ['libs/parent/filea.ts'] },
        })
      )['parent:build'];

      // The task keeps its own configuration's precision and additionally hashes what
      // the dependency serving it reads, which no trace of this task can see.
      expect(plan).toContainEqual(expect.stringMatching(/^io-snapshot:/));
      expect(plan).toContain('child:libs/child/**/*');
    });

    it('hashes a continuous dependency from its declared inputs even when it has a configuration', () => {
      const { planner, taskGraph } = fixture();
      const plan = planner.getPlans(
        ['parent:build'],
        withContinuousDependency(taskGraph),
        configurationsFor({
          'parent:build': { inputs: ['libs/parent/filea.ts'] },
          'child:build': { inputs: ['libs/child/src/index.ts'] },
        })
      )['parent:build'];

      expect(plan).toContain('child:libs/child/**/*');
      expect(plan).not.toContainEqual(
        expect.stringMatching(/^child:libs\/child\/src\/index\.ts(,|$)/)
      );
      expect(
        plan.filter((entry) => entry.startsWith('io-snapshot:'))
      ).toHaveLength(1);
    });

    it('keeps the declared inputs of a continuous dependency of a task whose ultracache mode is not on', () => {
      const { planner, taskGraph } = fixture();
      const graph = withContinuousDependency(taskGraph);
      graph.tasks['parent:build'].ultracache = { mode: 'warn' };
      const plan = planner.getPlans(
        ['parent:build'],
        graph,
        configurationsFor({
          'parent:build': { inputs: ['libs/parent/filea.ts'] },
          'child:build': { inputs: ['libs/child/src/index.ts'] },
        })
      )['parent:build'];

      expect(plan).toContain('child:libs/child/**/*');
      expect(plan).not.toContainEqual(expect.stringMatching(/^io-snapshot:/));
    });

    it('replaces declared filesets (self and dependency) with one files group per owning project', () => {
      const { planner, taskGraph } = fixture();
      const plan = planner.getPlans(
        ['parent:build'],
        taskGraph,
        configurationsFor({
          'parent:build': {
            inputs: [
              'docs/readme.md',
              'libs/child/src/index.ts',
              'libs/parent/src/**/*.ts',
            ],
          },
        })
      )['parent:build'];
      expect(plan).toEqual(
        expect.arrayContaining([
          'child:libs/child/src/index.ts',
          // A read under no project root is a workspace fileset.
          'workspace:[{workspaceRoot}/docs/readme.md]',
          'parent:libs/parent/src/**/*.ts',
          'parent:ProjectConfiguration',
          'child:ProjectConfiguration',
          'env:TESTENV',
          'runtime:echo runtime123',
          'env:NX_CLOUD_ENCRYPTION_KEY',
          'workspace:[{workspaceRoot}/nx.json,{workspaceRoot}/.gitignore,{workspaceRoot}/.nxignore]',
          'AllExternalDependencies',
          expect.stringMatching(/^io-snapshot:\d+$/),
        ])
      );
      // The declared filesets are gone: only the reads are left.
      expect(
        plan.filter((entry) => /^(parent|child):libs\//.test(entry))
      ).toEqual([
        'child:libs/child/src/index.ts',
        'parent:libs/parent/src/**/*.ts',
      ]);
      expect(plan).not.toContain('parent:TsConfig');
      expect(plan).not.toContain('child:TsConfig');
      expect(plan).not.toContain(
        'parent:json:libs/parent/package.json[version]'
      );
    });

    it('keeps TsConfig and JsonFileSet only when the trace read those files', () => {
      const { planner, taskGraph } = fixture();
      const plan = planner.getPlans(
        ['parent:build'],
        taskGraph,
        configurationsFor({
          'parent:build': {
            inputs: ['libs/parent/package.json', 'tsconfig.base.json'],
          },
        })
      )['parent:build'];
      expect(plan).toEqual(
        expect.arrayContaining([
          'parent:TsConfig',
          'child:TsConfig',
          'parent:json:libs/parent/package.json[version]',
          // Both files are hashed whole too: the native instructions cover
          // only selected fields and a stripped tsconfig.
          'parent:libs/parent/package.json',
          'workspace:[{workspaceRoot}/tsconfig.base.json]',
        ])
      );
    });

    it('drops node_modules reads and keeps the rest, including the root package.json and lockfile', () => {
      const { planner, taskGraph } = fixture();
      const plan = planner.getPlans(
        ['parent:build'],
        taskGraph,
        configurationsFor({
          'parent:build': {
            inputs: [
              'node_modules/foo/index.js',
              'package.json',
              'tools/x.ts',
              'yarn.lock',
            ],
          },
        })
      )['parent:build'];
      // Externals hash resolved versions, not package.json scripts or the
      // rest of the lockfile.
      expect(plan).toContain(
        'workspace:[{workspaceRoot}/package.json,{workspaceRoot}/tools/x.ts,{workspaceRoot}/yarn.lock]'
      );
      expect(plan).toContain('AllExternalDependencies');
      expect(plan).not.toContainEqual(expect.stringMatching(/node_modules/));
    });

    describe('with externals narrowed to a few packages', () => {
      function narrowedFixture(target: Record<string, unknown>) {
        const builder = new ProjectGraphBuilder(undefined, {
          tools: [{ file: 'tools/audit-deps.js', hash: 'a.hash' }],
        });
        builder.addNode({
          name: 'tools',
          type: 'lib',
          data: { root: 'tools', targets: { audit: target } },
        });
        for (const name of ['semver', 'lodash', '@nx/js']) {
          builder.addExternalNode({
            type: 'npm',
            name: `npm:${name}`,
            data: { packageName: name, hash: `${name}.hash`, version: '1.0.0' },
          });
        }
        const projectGraph = builder.getUpdatedProjectGraph();
        const taskGraph = createTaskGraph(
          projectGraph,
          {},
          ['tools'],
          ['audit'],
          undefined,
          {}
        );
        excludeUnstableFiles(taskGraph);
        const planner = new HashPlanner(
          {} as any,
          transferProjectGraph(toRustProjectGraph(projectGraph))
        );
        return { planner, taskGraph };
      }

      it.each([
        [
          'an externalDependencies input',
          {
            executor: 'nx:run-commands',
            inputs: [
              '{projectRoot}/audit-deps.js',
              '{workspaceRoot}/package-lock.json',
              { externalDependencies: ['semver'] },
            ],
          },
          'npm:semver',
        ],
        [
          'an @nx executor',
          {
            executor: '@nx/js:tsc',
            inputs: ['default', '{workspaceRoot}/package-lock.json'],
          },
          'npm:@nx/js',
        ],
      ])(
        'hashes a lockfile the task read when it has %s',
        (_, target, external) => {
          const { planner, taskGraph } = narrowedFixture(target);
          const plan = planner.getPlans(
            ['tools:audit'],
            taskGraph,
            configurationsFor({
              'tools:audit': {
                inputs: ['package-lock.json', 'tools/audit-deps.js'],
              },
            })
          )['tools:audit'];
          // lodash is neither hashed as an external nor covered some other
          // way, so a bump to it reaches the hash only through the lockfile.
          expect(plan).toContain(external);
          expect(plan).not.toContain('npm:lodash');
          expect(plan).not.toContain('AllExternalDependencies');
          expect(plan).toContain('tools:tools/audit-deps.js');
          expect(plan).toContain(
            'workspace:[{workspaceRoot}/package-lock.json]'
          );
        }
      );

      it('leaves out a declared lockfile the task never read', () => {
        const { planner, taskGraph } = narrowedFixture({
          executor: 'nx:run-commands',
          inputs: [
            '{projectRoot}/audit-deps.js',
            '{workspaceRoot}/package-lock.json',
            { externalDependencies: ['semver'] },
          ],
        });
        const plan = planner.getPlans(
          ['tools:audit'],
          taskGraph,
          configurationsFor({
            'tools:audit': { inputs: ['tools/audit-deps.js'] },
          })
        )['tools:audit'];
        expect(plan).toContain('tools:tools/audit-deps.js');
        expect(plan).not.toContainEqual(
          expect.stringMatching(/package-lock\.json/)
        );
      });
    });

    it('keeps the non-file inputs of a project-selected input and replaces its filesets', () => {
      const { taskGraph, projectGraph } = fixture();
      (projectGraph.nodes.parent.data.targets.build as any).inputs.push(
        { input: 'selected', projects: ['child'] },
        { dependentTasksOutputFiles: '**/*.d.ts' }
      );
      (projectGraph.nodes.child.data as any).namedInputs.selected = [
        '{projectRoot}/**/*',
        { env: 'MODE' },
      ];
      const planner = new HashPlanner(
        {
          namedInputs: { prod: ['default', '!{projectRoot}/**/*.spec.ts'] },
        } as any,
        transferProjectGraph(toRustProjectGraph(projectGraph))
      );
      expect(
        planner.getPlans(['parent:build'], taskGraph)['parent:build']
      ).toEqual(
        expect.arrayContaining(['env:MODE', '**/*.d.ts:dist/libs/child'])
      );

      const plan = planner.getPlans(
        ['parent:build'],
        taskGraph,
        configurationsFor({
          'parent:build': { inputs: ['libs/parent/filea.ts'] },
        })
      )['parent:build'];
      expect(plan).toContain('env:MODE');
      expect(plan).not.toContain('child:libs/child/**/*');
      expect(plan).toContain('**/*.d.ts:dist/libs/child');
    });

    it("keeps a selected project's read that its declared negation excludes", () => {
      const { taskGraph, projectGraph } = fixture();
      (projectGraph.nodes.parent.data.targets.build as any).inputs.push({
        input: 'selected',
        projects: ['child'],
      });
      (projectGraph.nodes.child.data as any).namedInputs.selected = [
        '{projectRoot}/**/*',
        '!{projectRoot}/**/*.gen.ts',
      ];
      const planner = new HashPlanner(
        {
          namedInputs: { prod: ['default', '!{projectRoot}/**/*.spec.ts'] },
        } as any,
        transferProjectGraph(toRustProjectGraph(projectGraph))
      );
      const plan = planner.getPlans(
        ['parent:build'],
        taskGraph,
        configurationsFor({
          'parent:build': {
            inputs: ['libs/child/a.gen.ts', 'libs/child/fileb.ts'],
          },
        })
      )['parent:build'];
      const childGroup = plan.find((entry) =>
        entry.includes('libs/child/fileb.ts')
      );
      expect(childGroup).toBe('child:libs/child/a.gen.ts,libs/child/fileb.ts');
    });

    it.each([
      [
        'a dependency input',
        (projectGraph: any) =>
          projectGraph.nodes.child.data.namedInputs.prod.push({
            json: '{projectRoot}/package.json',
            fields: ['version'],
          }),
      ],
      [
        'a project-selected input',
        (projectGraph: any) => {
          projectGraph.nodes.parent.data.targets.build.inputs.push({
            input: 'selected',
            projects: ['child'],
          });
          projectGraph.nodes.child.data.namedInputs.selected = [
            { json: '{projectRoot}/package.json', fields: ['version'] },
          ];
        },
      ],
    ])('keeps a JSON input from %s only when the trace read it', (_, add) => {
      const { taskGraph, projectGraph } = fixture();
      add(projectGraph);
      const planner = new HashPlanner(
        {
          namedInputs: { prod: ['default', '!{projectRoot}/**/*.spec.ts'] },
        } as any,
        transferProjectGraph(toRustProjectGraph(projectGraph))
      );
      const json = 'child:json:libs/child/package.json[version]';
      const planReading = (inputs: string[]) =>
        planner.getPlans(
          ['parent:build'],
          taskGraph,
          configurationsFor({ 'parent:build': { inputs } })
        )['parent:build'];

      expect(
        planner.getPlans(['parent:build'], taskGraph)['parent:build']
      ).toContain(json);
      expect(planReading(['libs/parent/filea.ts'])).not.toContain(json);
      expect(
        planReading(['libs/parent/filea.ts', 'libs/child/package.json'])
      ).toContain(json);
    });

    it.each([
      [
        'own',
        (graph: any) =>
          graph.nodes.parent.data.targets.build.inputs.push({
            fileset: '{workspaceRoot}/libs/child/gen/**',
            includeIgnored: true,
          }),
      ],
      [
        'dependency',
        (graph: any) =>
          graph.nodes.parent.data.targets.build.inputs.push({
            fileset: '{projectRoot}/gen/**',
            includeIgnored: true,
            dependencies: true,
          }),
      ],
      [
        'project-selected',
        (graph: any) => {
          graph.nodes.parent.data.targets.build.inputs.push({
            input: 'selected',
            projects: ['child'],
          });
          graph.nodes.child.data.namedInputs.selected = [
            { fileset: '{projectRoot}/gen/**', includeIgnored: true },
          ];
        },
      ],
    ])(
      'replaces a declared includeIgnored group from a %s input with the reads when the target includes unstable files',
      (_, declare) => {
        const { taskGraph, projectGraph } = fixture();
        declare(projectGraph);
        const planner = new HashPlanner(
          {
            namedInputs: { prod: ['default', '!{projectRoot}/**/*.spec.ts'] },
          } as any,
          transferProjectGraph(toRustProjectGraph(projectGraph))
        );
        const declared = planner
          .getPlans(['parent:build'], taskGraph)
          ['parent:build'].find((entry) => entry.includes('libs/child/gen/**'));
        expect(declared).toBeDefined();

        const configurations = configurationsFor({
          'parent:build': { inputs: ['libs/child/gen/used.json'] },
        });
        // Recorded reads match tracked files only, so the declared group stays.
        expect(
          planner.getPlans(['parent:build'], taskGraph, configurations)[
            'parent:build'
          ]
        ).toContain(declared);

        taskGraph.tasks['parent:build'].ultracache = {
          includeUnstableFiles: true,
        };
        const plan = planner.getPlans(
          ['parent:build'],
          taskGraph,
          configurations
        )['parent:build'];
        // An unread ignored file no longer reaches the hash; a read one does.
        expect(plan).not.toContain(declared);
        expect(plan).toContainEqual(
          expect.stringContaining('libs/child/gen/used.json')
        );
      }
    );

    it("moves the configuration marker when the task's ignoreReads change, and only then", () => {
      const { planner, taskGraph } = fixture();
      const configurations = configurationsFor({
        'parent:build': { inputs: ['libs/parent/filea.ts'] },
      });
      const markerWith = (ultracache: object | undefined) => {
        taskGraph.tasks['parent:build'].ultracache = ultracache;
        return planner
          .getPlans(['parent:build'], taskGraph, configurations)
          ['parent:build'].find((entry) => entry.startsWith('io-snapshot:'));
      };

      const none = markerWith(undefined);
      const reads = markerWith({ ignoreReads: ['tmp/**', 'cache/**'] });
      expect(reads).not.toBe(none);
      // Order means nothing; an empty list is no exclusion.
      expect(markerWith({ ignoreReads: ['cache/**', 'tmp/**'] })).toBe(reads);
      expect(markerWith({ ignoreReads: [] })).toBe(none);
      // Recorded writes are never used, so their exclusions don't count.
      expect(markerWith({ ignoreWrites: ['tmp/**', 'cache/**'] })).toBe(none);
      // It decides whether the recording holds unstable files, as it does by default.
      expect(markerWith({ includeUnstableFiles: true })).toBe(none);
      expect(markerWith({ includeUnstableFiles: false })).not.toBe(none);
    });

    it.each([false, true])(
      'uses the effective includeUnstableFiles value in the hash marker (recorded %s)',
      (recorded) => {
        const { planner, taskGraph } = fixture();
        const id = 'parent:build';
        const configurations = configurationsFor({
          [id]: { includeUnstableFiles: recorded },
        });
        const marker = (override?: boolean) => {
          taskGraph.tasks[id].ultracache = { includeUnstableFiles: override };
          return planner
            .getPlans([id], taskGraph, configurations)
            [id].find((entry) => entry.startsWith('io-snapshot:'));
        };
        const inherited = marker();
        expect(inherited).toBeDefined();
        expect(marker(recorded)).toBe(inherited);
        expect(marker(!recorded)).not.toBe(inherited);
      }
    );

    it("leaves a task that read a producer's outputs undeferred when the target excludes unstable files", () => {
      const { taskGraph } = fixture();
      const configurations = configurationsFor({
        'parent:build': {
          inputs: ['dist/libs/child/index.js'],
        },
      });
      expect(getUltracacheDeferredTaskIds(configurations, taskGraph)).toEqual(
        []
      );
    });

    // Unset follows the default.
    it.each([undefined, {}, { includeUnstableFiles: true }])(
      "hashes reads of a producer task's outputs from disk and defers the task when its ultracache is %j",
      (ultracache) => {
        const { planner, taskGraph } = fixture();
        taskGraph.tasks['parent:build'].ultracache = ultracache;
        const configurations = configurationsFor({
          'parent:build': {
            inputs: ['dist/libs/child/index.js'],
          },
        });
        const plan = planner.getPlans(
          ['parent:build'],
          taskGraph,
          configurations
        )['parent:build'];
        expect(plan).toContain('files:[dist/libs/child/index.js]');
        expect(plan).not.toContainEqual(
          expect.stringMatching(/^dist\/libs\/child\/index\.js:/)
        );
        expect(getUltracacheDeferredTaskIds(configurations, taskGraph)).toEqual(
          ['parent:build']
        );
      }
    );

    it('reports eligibility the same way it plans', () => {
      const { planner, taskGraph } = fixture();
      const withheld = configurationsFor({
        'parent:build': { inputs: ['libs/./parent/*.gen'] },
      });
      const report = getUltracacheReport(
        withheld,
        getUltracacheSettings(taskGraph),
        {
          customHasherTaskIds: ['child:build'],
        }
      );
      expect(report.used).toEqual([]);
      expect(report.diagnostics.map((d) => [d.reason, d.taskId])).toEqual([
        ['custom-hasher', 'child:build'],
        ['invalid-glob', 'parent:build'],
      ]);
      expect(getUltracacheDeferredTaskIds(withheld, taskGraph)).toEqual([]);

      const plain = planner.getPlans(['parent:build'], taskGraph);
      for (const negation of ['!', '!libs/parent/[']) {
        const negated = configurationsFor({
          'parent:build': { inputs: ['libs/parent/filea.ts', negation] },
        });
        expect(
          getUltracacheReport(negated, getUltracacheSettings(taskGraph))
            .diagnostics
        ).toContainEqual(
          expect.objectContaining({
            reason: 'invalid-glob',
            taskId: 'parent:build',
            glob: negation,
          })
        );
        expect(planner.getPlans(['parent:build'], taskGraph, negated)).toEqual(
          plain
        );
      }
      expect(
        planner.getPlans(['parent:build'], taskGraph, withheld, {
          customHasherTaskIds: ['child:build'],
        })
      ).toEqual(plain);
    });

    it.each([
      [{ mode: 'off' }, 'disabled'],
      [{ mode: 'warn' }, 'autofix-disabled'],
      [{ mode: 'error' }, 'autofix-disabled'],
    ])(
      'withholds the configuration from a task whose ultracache is %j',
      (ultracache, reason) => {
        const { planner, taskGraph } = fixture();
        // Read off the task, where the task graph resolved target defaults.
        taskGraph.tasks['parent:build'].ultracache = ultracache;
        const configurations = configurationsFor({
          'parent:build': { inputs: ['libs/parent/filea.ts'] },
        });
        const plain = planner.getPlans(['parent:build'], taskGraph);
        expect(
          planner.getPlans(['parent:build'], taskGraph, configurations)
        ).toEqual(plain);
        expect(
          getUltracacheReport(configurations, getUltracacheSettings(taskGraph))
            .diagnostics
        ).toContainEqual(
          expect.objectContaining({ reason, taskId: 'parent:build' })
        );
      }
    );

    it('hashes a configuration glob that reads from the workspace root', () => {
      const { planner, taskGraph } = fixture();
      const configurations = configurationsFor({
        'parent:build': { inputs: ['**/*.gen', 'libs/parent/a.ts'] },
      });
      const plan = planner.getPlans(
        ['parent:build'],
        taskGraph,
        configurations
      )['parent:build'];
      expect(plan).toContain('workspace:[{workspaceRoot}/**/*.gen]');
      expect(
        getUltracacheReport(configurations, getUltracacheSettings(taskGraph))
          .used
      ).toContain('parent:build');
    });

    it('hashes a task that read nothing from native instructions plus the marker', () => {
      const { planner, taskGraph } = fixture();
      const plan = planner.getPlans(
        ['parent:build'],
        taskGraph,
        configurationsFor({ 'parent:build': {} })
      )['parent:build'];
      expect(plan).toEqual(
        expect.arrayContaining([
          'parent:ProjectConfiguration',
          'child:ProjectConfiguration',
          'env:TESTENV',
          'runtime:echo runtime123',
          expect.stringMatching(/^io-snapshot:\d+$/),
        ])
      );
      expect(plan).not.toContainEqual(
        expect.stringMatching(/^(parent|child):libs\//)
      );
      expect(plan).not.toContainEqual(expect.stringMatching(/TsConfig$/));
      // Nothing read, so the declared includeIgnored fileset is the only group.
      expect(plan.filter((i) => i.startsWith('files:'))).toEqual([
        'files:[libs/parent/generated]',
      ]);
    });

    it('replaces dependency filesets on cyclic graphs too (non-memo traversal)', () => {
      const { planner, taskGraph } = fixture({ cyclic: true });
      const plan = planner.getPlans(
        ['parent:build'],
        taskGraph,
        configurationsFor({
          'parent:build': { inputs: ['libs/child/src/index.ts'] },
        })
      )['parent:build'];
      expect(plan).toContain('child:libs/child/src/index.ts');
      expect(plan).not.toContain('child:libs/child/**/*');
    });

    it("defers a task that includes unstable files when its reads sit under a producer's declared outputs", () => {
      const { taskGraph } = fixture();
      taskGraph.tasks['parent:build'].ultracache = {
        includeUnstableFiles: true,
      };
      const configurations = configurationsFor({
        'parent:build': { inputs: ['dist/libs/child/index.js'] },
      });
      expect(getUltracacheDeferredTaskIds(configurations, taskGraph)).toEqual([
        'parent:build',
      ]);
      expect(
        getUltracacheReport(configurations, getUltracacheSettings(taskGraph))
          .used
      ).toEqual(['parent:build']);
    });

    it('refuses configuration globs that leave the workspace and plans natively', () => {
      const { planner, taskGraph } = fixture();
      const plain = planner.getPlans(['parent:build'], taskGraph);
      for (const glob of ['../secret.txt', 'libs/../../x', '/etc/passwd']) {
        const configurations = configurationsFor({
          'parent:build': { inputs: ['libs/parent/a.ts', glob] },
        });
        expect(
          planner.getPlans(['parent:build'], taskGraph, configurations)
        ).toEqual(plain);
        expect(
          getUltracacheReport(
            configurations,
            getUltracacheSettings(taskGraph)
          ).diagnostics.find((d) => d.taskId === 'parent:build')
        ).toMatchObject({ reason: 'escapes-workspace', glob });
      }
    });

    function lonelyParent(inputs: { fileset: string; includeIgnored: true }[]) {
      const builder = new ProjectGraphBuilder(undefined, {
        parent: [{ file: 'libs/parent/filea.ts', hash: 'a.hash' }],
      });
      builder.addNode({
        name: 'parent',
        type: 'lib',
        data: {
          root: 'libs/parent',
          targets: { build: { executor: 'nx:run-commands', inputs } },
        },
      });
      const projectGraph = builder.getUpdatedProjectGraph();
      const taskGraph = createTaskGraph(
        projectGraph,
        {},
        ['parent'],
        ['build'],
        undefined,
        {}
      );
      excludeUnstableFiles(taskGraph);
      const planner = new HashPlanner(
        {} as any,
        transferProjectGraph(toRustProjectGraph(projectGraph))
      );
      const configurations = configurationsFor({
        'parent:build': { inputs: ['libs/parent/filea.ts'] },
      });
      return { planner, taskGraph, configurations };
    }

    it('rejects an invalid declared includeIgnored group with a configuration too', () => {
      // A well-formed negation with nothing to filter: native planning throws,
      // and a configuration must not turn it into a plan.
      const { planner, taskGraph, configurations } = lonelyParent([
        { fileset: '!{projectRoot}/dist/**/*.map', includeIgnored: true },
      ]);
      expect(() =>
        planner.getPlans(['parent:build'], taskGraph, configurations)
      ).toThrow(/no positive includeIgnored fileset/);
    });

    it('keeps the configuration when a declared includeIgnored negation has a positive fileset to filter', () => {
      const { planner, taskGraph, configurations } = lonelyParent([
        { fileset: '{projectRoot}/dist/**', includeIgnored: true },
        { fileset: '!{projectRoot}/dist/**/*.map', includeIgnored: true },
      ]);
      const plan = planner.getPlans(
        ['parent:build'],
        taskGraph,
        configurations
      )['parent:build'];
      // Validated, and kept: the reads match tracked files only.
      expect(plan).toContainEqual(expect.stringMatching(/^io-snapshot:\d+$/));
      expect(plan).toContain(
        'files:[libs/parent/dist/**,!libs/parent/dist/**/*.map]'
      );
    });
  });
});
