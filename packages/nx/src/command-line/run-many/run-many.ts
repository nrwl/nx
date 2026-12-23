import {
  runCommand,
  selectTasksForProjects,
  startUltracacheConfigurationsLoad,
} from '../../tasks-runner/run-command';
import {
  NxArgs,
  readGraphFileFromGraphArg,
  splitArgsIntoNxArgsAndOverrides,
} from '../../utils/command-line-utils';
import { runnableForTarget } from '../../utils/project-graph-utils';
import { connectToNxCloudIfExplicitlyAsked } from '../nx-cloud/connect/connect-to-nx-cloud';
import { performance } from 'perf_hooks';
import {
  ProjectGraph,
  ProjectGraphProjectNode,
} from '../../config/project-graph';
import { createProjectGraphAsync } from '../../project-graph/project-graph';
import { TargetDependencyConfig } from '../../config/workspace-json-project-json';
import { readNxJson } from '../../config/configuration';
import { output } from '../../utils/output';
import { findMatchingProjects } from '../../utils/find-matching-projects';
import { generateGraph } from '../graph/graph';

export async function runMany(
  args: { [k: string]: any },
  extraTargetDependencies: Record<
    string,
    (TargetDependencyConfig | string)[]
  > = {},
  extraOptions = {
    excludeTaskDependencies: args.excludeTaskDependencies,
    loadDotEnvFiles: process.env.NX_LOAD_DOT_ENV_FILES !== 'false',
  } as {
    excludeTaskDependencies: boolean;
    loadDotEnvFiles: boolean;
  }
) {
  performance.mark('code-loading:end');
  performance.measure('code-loading', 'init-local', 'code-loading:end');
  const nxJson = readNxJson();
  const { nxArgs, overrides } = splitArgsIntoNxArgsAndOverrides(
    args,
    'run-many',
    { printWarnings: args.graph !== 'stdout' },
    nxJson
  );
  if (nxArgs.verbose) {
    process.env.NX_VERBOSE_LOGGING = 'true';
  }

  await connectToNxCloudIfExplicitlyAsked(nxArgs);

  const ultracacheConfigurationOutcome = nxArgs.graph
    ? undefined
    : startUltracacheConfigurationsLoad(nxArgs, nxJson);
  const projectGraph = await createProjectGraphAsync({ exitOnError: true });
  const projects = projectsToRun(nxArgs, projectGraph);

  // --graph's file output draws this selection; the live graph builds its own.
  const selectTasks = () =>
    selectTasksForProjects(
      projectGraph,
      projects.map((p) => p.name),
      nxArgs,
      overrides,
      extraTargetDependencies,
      extraOptions.excludeTaskDependencies
    );

  if (nxArgs.graph) {
    const file = readGraphFileFromGraphArg(nxArgs);
    const projectNames = projects.map((t) => t.name);
    return await generateGraph(
      {
        watch: true,
        open: true,
        view: 'tasks',
        all: nxArgs.all && (!nxArgs.projects || nxArgs.projects.length === 0),
        targets: nxArgs.targets,
        projects: projectNames,
        file,
        taskSelection: selectTasks,
        configuration: nxArgs.configuration,
      },
      projectNames
    );
  } else {
    const status = await runCommand(
      {
        ...selectTasks(),
        ultracacheConfigurationOutcome: await ultracacheConfigurationOutcome,
      },
      projectGraph,
      { nxJson },
      nxArgs,
      overrides,
      null,
      extraTargetDependencies,
      extraOptions
    );
    await output.drain();
    process.exit(status);
  }
}

export function projectsToRun(
  nxArgs: NxArgs,
  projectGraph: ProjectGraph
): ProjectGraphProjectNode[] {
  const { targets } = nxArgs;
  if (!targets) {
    throw new Error('No targets were passed with --targets (-t).');
  }
  const selectedProjects: Record<string, ProjectGraphProjectNode> = {};
  const validProjects = runnableForTarget(projectGraph.nodes, targets);
  const invalidProjects: string[] = [];

  // --all is default now, if --projects is provided, it'll override the --all
  if (nxArgs.all && !nxArgs.projects?.length) {
    for (const projectName of validProjects) {
      selectedProjects[projectName] = projectGraph.nodes[projectName];
    }
  } else {
    const unmatchedPatterns = (nxArgs.projects ?? []).filter(
      (pattern) =>
        pattern.length > 0 &&
        !pattern.startsWith('!') &&
        findMatchingProjects([pattern], projectGraph.nodes).length === 0
    );
    if (unmatchedPatterns.length > 0) {
      throw new Error(
        `The following --projects patterns did not match any projects in the workspace:\n${unmatchedPatterns
          .map((pattern) => `- ${pattern}`)
          .join('\n')}`
      );
    }

    const matchingProjects = findMatchingProjects(
      nxArgs.projects,
      projectGraph.nodes
    );
    for (const project of matchingProjects) {
      if (!validProjects.has(project)) {
        invalidProjects.push(project);
      } else {
        selectedProjects[project] = projectGraph.nodes[project];
      }
    }

    if (invalidProjects.length > 0) {
      output.warn({
        title: `The following projects do not have a configuration for any of the provided targets ("${targets.join(
          ', '
        )}")`,
        bodyLines: invalidProjects.map((name) => `- ${name}`),
      });
    }
  }

  const excludedProjects = findMatchingProjects(
    nxArgs.exclude,
    selectedProjects
  );

  for (const excludedProject of excludedProjects) {
    delete selectedProjects[excludedProject];
  }

  return Object.values(selectedProjects);
}
