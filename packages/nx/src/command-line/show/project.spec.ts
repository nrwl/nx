import type {
  ProjectGraph,
  ProjectGraphProjectNode,
} from '../../config/project-graph';
import type { ProjectConfiguration } from '../../config/workspace-json-project-json';
import { output } from '../../utils/output';
import { showProjectHandler } from './project';

let graph: ProjectGraph = {
  nodes: {},
  dependencies: {},
  externalNodes: {},
};

let mockCwd = '/workspace';

vi.mock('../../project-graph/project-graph', async () => ({
  ...((await vi.importActual(
    '../../project-graph/project-graph'
  )) as typeof import('../../project-graph/project-graph')),
  createProjectGraphAsync: vi
    .fn()
    .mockImplementation(() => Promise.resolve(graph)),
}));

vi.mock('../../utils/workspace-root', () => ({
  workspaceRoot: '/workspace',
}));

vi.mock('../../utils/output', () => ({
  output: {
    error: vi.fn(),
    drain: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock('../../config/configuration', () => ({
  readNxJson: vi.fn().mockReturnValue({}),
}));

const originalCwd = process.cwd;

performance.mark = vi.fn();
performance.measure = vi.fn();

describe('show project', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(process, 'exit').mockImplementation((() => {}) as any);
    performance.mark('init-local');
    mockCwd = '/workspace';
    process.cwd = vi.fn().mockReturnValue(mockCwd);
  });

  afterEach(() => {
    vi.clearAllMocks();
    process.cwd = originalCwd;
  });

  it('should show project when projectName is provided', async () => {
    graph = new GraphBuilder()
      .addProjectConfiguration(
        {
          root: 'apps/my-app',
          name: 'my-app',
          targets: {
            build: { executor: '@nx/web:build' },
            test: { executor: '@nx/jest:jest' },
          },
        },
        'app'
      )
      .build();

    await showProjectHandler({
      projectName: 'my-app',
      json: true,
    });

    expect(console.log).toHaveBeenCalledWith(
      JSON.stringify(graph.nodes['my-app'].data)
    );
  });

  it('should infer project from cwd when no projectName is provided', async () => {
    graph = new GraphBuilder()
      .addProjectConfiguration(
        {
          root: 'apps/my-app',
          name: 'my-app',
          targets: {
            build: { executor: '@nx/web:build' },
          },
        },
        'app'
      )
      .addProjectConfiguration(
        {
          root: 'libs/my-lib',
          name: 'my-lib',
          targets: {
            build: { executor: '@nx/js:tsc' },
          },
        },
        'lib'
      )
      .build();

    // Simulate being in the my-app directory
    process.cwd = vi.fn().mockReturnValue('/workspace/apps/my-app');

    await showProjectHandler({
      json: true,
    });

    expect(console.log).toHaveBeenCalledWith(
      JSON.stringify(graph.nodes['my-app'].data)
    );
  });

  it('should infer project from nested subdirectory in cwd', async () => {
    graph = new GraphBuilder()
      .addProjectConfiguration(
        {
          root: 'apps/my-app',
          name: 'my-app',
          targets: {
            build: { executor: '@nx/web:build' },
          },
        },
        'app'
      )
      .build();

    // Simulate being in a subdirectory of my-app
    process.cwd = vi.fn().mockReturnValue('/workspace/apps/my-app/src/lib');

    await showProjectHandler({
      json: true,
    });

    expect(console.log).toHaveBeenCalledWith(
      JSON.stringify(graph.nodes['my-app'].data)
    );
  });

  it('should show error when cwd is not within a project and no projectName provided', async () => {
    const { output } = await import('../../utils/output');

    // Make process.exit throw to stop execution
    vi.spyOn(process, 'exit').mockImplementation((code) => {
      throw new Error(`process.exit: ${code}`);
    });

    graph = new GraphBuilder()
      .addProjectConfiguration(
        {
          root: 'apps/my-app',
          name: 'my-app',
        },
        'app'
      )
      .build();

    // Simulate being at workspace root (not in any project)
    process.cwd = vi.fn().mockReturnValue('/workspace');

    await expect(
      showProjectHandler({
        json: true,
      })
    ).rejects.toThrow('process.exit: 1');

    expect(output.error).toHaveBeenCalledWith({
      title: 'Could not find a project in the current working directory.',
      bodyLines: expect.arrayContaining([
        expect.stringContaining('nx show project'),
      ]),
    });
  });

  it.each([
    {
      projectName: 'my-ap',
      error: {
        title: 'Could not find project "my-ap".',
        bodyLines: ['Did you mean one of these?', '  - my-app'],
      },
    },
    {
      projectName: 'my-*',
      error: {
        title: 'Multiple projects matched:',
        bodyLines: ['my-app', 'my-lib'],
      },
    },
  ])(
    'should report $projectName on stderr only',
    async ({ projectName, error }) => {
      vi.spyOn(process, 'exit').mockImplementation((code) => {
        throw new Error(`process.exit: ${code}`);
      });
      graph = new GraphBuilder()
        .addProjectConfiguration({ root: 'apps/my-app', name: 'my-app' }, 'app')
        .addProjectConfiguration({ root: 'libs/my-lib', name: 'my-lib' }, 'lib')
        .build();

      await expect(
        showProjectHandler({ projectName, json: true })
      ).rejects.toThrow('process.exit: 1');

      expect(output.error).toHaveBeenCalledWith(error);
      expect(console.log).not.toHaveBeenCalled();
    }
  );

  it('should handle project at workspace root', async () => {
    graph = new GraphBuilder()
      .addProjectConfiguration(
        {
          root: '.',
          name: 'root-project',
          targets: {
            build: { executor: '@nx/web:build' },
          },
        },
        'app'
      )
      .build();

    // Simulate being at workspace root
    process.cwd = vi.fn().mockReturnValue('/workspace');

    await showProjectHandler({
      json: true,
    });

    expect(console.log).toHaveBeenCalledWith(
      JSON.stringify(graph.nodes['root-project'].data)
    );
  });
});

class GraphBuilder {
  nodes: Record<string, ProjectGraphProjectNode> = {};

  addProjectConfiguration(
    project: ProjectConfiguration,
    type: ProjectGraph['nodes'][string]['type']
  ) {
    this.nodes[project.name] = {
      name: project.name,
      type,
      data: { ...project },
    };
    return this;
  }

  build(): ProjectGraph {
    return {
      nodes: this.nodes,
      dependencies: {},
      externalNodes: {},
    };
  }
}
