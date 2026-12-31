import type { NxReleaseDockerConfiguration } from '../../config/nx-json';
import type { ProjectGraph } from '../../config/project-graph';
import { createNxReleaseConfig, type NxReleaseConfig } from './config/config';
import { ReleaseGraph } from './utils/release-graph';
import {
  hasDockerProjectsInScope,
  hasDockerReleaseConfiguration,
} from './version';

describe('hasDockerReleaseConfiguration', () => {
  it('should be false when a project has a docker target but no docker release configuration', () => {
    const releaseGraph = createReleaseGraph(['app']);
    const projectGraph = createProjectGraph({
      app: {
        targets: {
          'docker:build': {
            metadata: {
              technologies: ['docker'],
            },
          },
        },
      },
    });

    expect(
      hasDockerReleaseConfiguration(
        {} as NxReleaseConfig,
        releaseGraph,
        projectGraph
      )
    ).toBe(false);
  });

  it('should be true when docker is configured at the root release level', () => {
    const releaseGraph = createReleaseGraph(['app']);
    const projectGraph = createProjectGraph({
      app: {},
    });

    expect(
      hasDockerReleaseConfiguration(
        { docker: {} } as NxReleaseConfig,
        releaseGraph,
        projectGraph
      )
    ).toBe(true);
  });

  it('should be true when docker is configured at the release group level', () => {
    const releaseGraph = createReleaseGraph(['app'], { docker: {} });
    const projectGraph = createProjectGraph({
      app: {},
    });

    expect(
      hasDockerReleaseConfiguration(
        {} as NxReleaseConfig,
        releaseGraph,
        projectGraph
      )
    ).toBe(true);
  });

  it('should be true when docker is configured at the project level', () => {
    const releaseGraph = createReleaseGraph(['app']);
    const projectGraph = createProjectGraph({
      app: {
        release: {
          docker: {
            repositoryName: 'acme/app',
          },
        },
      },
    });

    expect(
      hasDockerReleaseConfiguration(
        {} as NxReleaseConfig,
        releaseGraph,
        projectGraph
      )
    ).toBe(true);
  });

  it('should ignore project level docker configuration for projects that are not being processed', () => {
    const releaseGraph = createReleaseGraph(['app']);
    const projectGraph = createProjectGraph({
      app: {},
      skipped: {
        release: {
          docker: {
            repositoryName: 'acme/skipped',
          },
        },
      },
    });

    expect(
      hasDockerReleaseConfiguration(
        {} as NxReleaseConfig,
        releaseGraph,
        projectGraph
      )
    ).toBe(false);
  });
});

describe('hasDockerProjectsInScope', () => {
  const dockerBuildTarget = {
    targets: {
      'docker:build': { metadata: { technologies: ['docker'] } },
    },
  };

  async function createFilteredReleaseGraph(
    projectGraph: ProjectGraph,
    rootDocker: NxReleaseDockerConfiguration | true,
    groupName: string
  ): Promise<ReleaseGraph> {
    const result = await createNxReleaseConfig(
      projectGraph,
      {},
      {
        docker: rootDocker,
        groups: {
          docker: { projects: ['api'] },
          plain: { projects: ['app'] },
        },
      }
    );
    if (result.error) {
      throw new Error(result.error.code);
    }
    const group = result.nxReleaseConfig.groups[groupName];
    return createReleaseGraph(group.projects, { ...group, name: groupName });
  }

  it.each<[string, NxReleaseDockerConfiguration | true]>([
    ['versionSchemes', { versionSchemes: { production: '{shortCommitSha}' } }],
    ['true', true],
    ['preVersionCommand', { preVersionCommand: 'echo build' }],
  ])(
    'should be false for a filtered group without docker projects when the root docker config sets %s',
    async (_, rootDocker) => {
      const projectGraph = createProjectGraph({
        app: {},
        api: dockerBuildTarget,
      });
      const releaseGraph = await createFilteredReleaseGraph(
        projectGraph,
        rootDocker,
        'plain'
      );

      expect(hasDockerProjectsInScope(releaseGraph, projectGraph)).toBe(false);
    }
  );

  it('should be true for a filtered group with a docker project', async () => {
    const projectGraph = createProjectGraph({
      app: {},
      api: dockerBuildTarget,
    });
    const releaseGraph = await createFilteredReleaseGraph(
      projectGraph,
      true,
      'docker'
    );

    expect(hasDockerProjectsInScope(releaseGraph, projectGraph)).toBe(true);
  });

  it('should be false when the only docker project is outside the filtered scope', () => {
    const releaseGraph = createReleaseGraph(['app']);
    const projectGraph = createProjectGraph({
      app: {},
      api: dockerBuildTarget,
    });

    expect(hasDockerProjectsInScope(releaseGraph, projectGraph)).toBe(false);
  });
});

function createReleaseGraph(
  projects: string[],
  releaseGroupOverrides: Record<string, unknown> = {}
): ReleaseGraph {
  const releaseGroup = {
    name: 'default',
    projects,
    projectsRelationship: 'independent',
    ...releaseGroupOverrides,
  } as any;
  const releaseGraph = new ReleaseGraph([releaseGroup], {});
  releaseGraph.allProjectsToProcess = new Set(projects);
  releaseGraph.releaseGroupToFilteredProjects.set(
    releaseGroup,
    new Set(projects)
  );
  return releaseGraph;
}

function createProjectGraph(
  projects: Record<string, Record<string, unknown>>
): ProjectGraph {
  return {
    nodes: Object.fromEntries(
      Object.entries(projects).map(([name, data]) => [
        name,
        {
          name,
          type: 'app',
          data: {
            root: name,
            ...data,
          },
        },
      ])
    ),
    dependencies: {},
  };
}
