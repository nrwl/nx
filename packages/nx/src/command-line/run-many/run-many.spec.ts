import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  calls: [] as string[],
  runCommand: vi.fn(async () => 0),
  startUltracacheConfigurationsLoad: vi.fn(),
}));
vi.mock('../../tasks-runner/run-command', () => ({
  runCommand: mocks.runCommand,
  selectTasksForProjects: () => ({ taskIds: [] }),
  startUltracacheConfigurationsLoad: mocks.startUltracacheConfigurationsLoad,
}));
vi.mock('../../project-graph/project-graph', () => ({
  createProjectGraphAsync: async () => {
    mocks.calls.push('graph');
    return {
      nodes: {
        app: {
          name: 'app',
          type: 'app',
          data: { root: 'app', targets: { build: {} } },
        },
      },
      dependencies: {},
    };
  },
}));
vi.mock('../../config/configuration', () => ({ readNxJson: () => ({}) }));
vi.mock('../nx-cloud/connect/connect-to-nx-cloud', () => ({
  connectToNxCloudIfExplicitlyAsked: async () => {},
}));
vi.mock('../../utils/command-line-utils', async (importOriginal) => ({
  ...((await importOriginal()) as object),
  splitArgsIntoNxArgsAndOverrides: (args: object) => ({
    nxArgs: args,
    overrides: {},
  }),
}));

import { projectsToRun, runMany } from './run-many';
import { performance } from 'perf_hooks';
import { ProjectGraph } from '../../config/project-graph';

describe('run-many', () => {
  describe('projectsToRun', () => {
    let projectGraph: ProjectGraph;
    beforeEach(() => {
      projectGraph = {
        nodes: {
          proj1: {
            name: 'proj1',
            type: 'lib',
            data: {
              root: 'proj1',
              tags: ['api', 'theme1'],
              targets: {
                build: {},
                test: {},
              },
            },
          },
          proj2: {
            name: 'proj2',
            type: 'lib',
            data: {
              root: 'proj2',
              tags: ['ui', 'theme2'],
              targets: {
                test: {},
              },
            },
          },
        } as any,
        dependencies: {},
      };
    });

    it('should select all projects with a target', () => {
      const projects = projectsToRun(
        {
          all: true,
          targets: ['test'],
          projects: [],
        },
        projectGraph
      ).map(({ name }) => name);
      expect(projects).toContain('proj1');
      expect(projects).toContain('proj2');
    });

    it('should select a project with a target', () => {
      const projects = projectsToRun(
        {
          targets: ['test'],
          projects: ['proj1'],
        },
        projectGraph
      ).map(({ name }) => name);
      expect(projects).toContain('proj1');
      expect(projects).not.toContain('proj2');
    });

    it('should filter projects with a pattern', () => {
      const projects = projectsToRun(
        {
          targets: ['test'],
          projects: ['proj*'],
        },
        projectGraph
      ).map(({ name }) => name);
      expect(projects).toContain('proj1');
      expect(projects).toContain('proj2');
    });

    it('should filter projects by tag', () => {
      const projects = projectsToRun(
        {
          targets: ['test'],
          projects: ['tag:api'],
        },
        projectGraph
      ).map(({ name }) => name);
      expect(projects).toContain('proj1');
      expect(projects).not.toContain('proj2');
    });

    it('should filter projects by tag pattern', () => {
      const projects = projectsToRun(
        {
          targets: ['test'],
          projects: ['tag:theme*'],
        },
        projectGraph
      ).map(({ name }) => name);
      expect(projects).toContain('proj1');
      expect(projects).toContain('proj2');
    });

    it('should filter projects by name and tag', () => {
      let projects = projectsToRun(
        {
          targets: ['test'],
          projects: ['proj1', 'tag:ui'],
        },
        projectGraph
      ).map(({ name }) => name);
      expect(projects).toContain('proj1');
      expect(projects).toContain('proj2');
      projects = projectsToRun(
        {
          targets: ['test'],
          projects: ['proj1', 'tag:a*'],
        },
        projectGraph
      ).map(({ name }) => name);
      expect(projects).toContain('proj1');
    });

    it('should throw for patterns that match no project', () => {
      expect(() =>
        projectsToRun(
          {
            targets: ['test'],
            projects: ['proj3', 'proj1', 'nomatch*', 'tag:nomatch'],
          },
          projectGraph
        )
      ).toThrow(
        'The following --projects patterns did not match any projects in the workspace:\n- proj3\n- nomatch*\n- tag:nomatch'
      );
    });

    it('should not throw for a project without the target', () => {
      const projects = projectsToRun(
        {
          targets: ['build'],
          projects: ['proj2'],
        },
        projectGraph
      );
      expect(projects).toEqual([]);
    });

    it('should not throw for exclusions and empty patterns', () => {
      const projects = projectsToRun(
        {
          targets: ['test'],
          projects: ['!proj*', 'proj1', ''],
        },
        projectGraph
      ).map(({ name }) => name);
      expect(projects).toEqual(['proj1']);
    });

    it('should exclude projects', () => {
      const projects = projectsToRun(
        {
          all: true,
          targets: ['test'],
          projects: [],
          exclude: ['proj1'],
        },
        projectGraph
      ).map(({ name }) => name);
      expect(projects).not.toContain('proj1');
      expect(projects).toContain('proj2');
    });

    it('should exclude projects with a pattern', () => {
      const projects = projectsToRun(
        {
          all: true,
          targets: ['test'],
          projects: [],
          exclude: ['proj*'],
        },
        projectGraph
      ).map(({ name }) => name);
      expect(projects).not.toContain('proj1');
      expect(projects).not.toContain('proj2');
    });

    it('should exclude projects by tag', () => {
      const projects = projectsToRun(
        {
          all: true,
          targets: ['test'],
          projects: [],
          exclude: ['tag:ui'],
        },
        projectGraph
      ).map(({ name }) => name);
      expect(projects).toContain('proj1');
      expect(projects).not.toContain('proj2');
    });

    it('should exclude projects with a tag pattern', () => {
      const projects = projectsToRun(
        {
          all: true,
          targets: ['test'],
          projects: [],
          exclude: ['tag:theme*'],
        },
        projectGraph
      ).map(({ name }) => name);
      expect(projects).not.toContain('proj1');
      expect(projects).not.toContain('proj2');
    });

    describe('perf testing', () => {
      beforeEach(() => {
        for (let i = 0; i < 1000000; i++) {
          projectGraph.nodes['proj' + i] = {
            name: 'proj' + i,
            type: 'lib',
            data: {
              root: 'proj' + i,
              targets: {
                test: {},
              },
            } as any,
          };
        }
      });

      it('should be able to select and exclude via patterns', () => {
        const start = performance.now();
        projectsToRun(
          {
            targets: ['test'],
            projects: ['proj1*'],
            exclude: ['proj12*'],
          },
          projectGraph
        );
        const end = performance.now();
        expect(end - start).toBeLessThan(10000);
      });
    });
  });
});

describe('runMany', () => {
  afterEach(() => vi.restoreAllMocks());

  it('starts loading the Ultracache configurations before building the graph', async () => {
    vi.spyOn(performance, 'mark').mockImplementation(() => undefined as any);
    vi.spyOn(performance, 'measure').mockImplementation(() => undefined as any);
    vi.spyOn(process, 'exit').mockImplementation((() => undefined) as any);
    const outcome = { status: 'cached' } as any;
    mocks.startUltracacheConfigurationsLoad.mockImplementation(() => {
      mocks.calls.push('load');
      return Promise.resolve(outcome);
    });

    await runMany({ targets: ['build'], all: true });

    expect(mocks.calls).toEqual(['load', 'graph']);
    expect(mocks.runCommand.mock.calls[0][0]).toMatchObject({
      ultracacheConfigurationOutcome: outcome,
    });
  });
});
