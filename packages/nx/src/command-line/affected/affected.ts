import { calculateFileChanges } from '../../project-graph/file-utils';
import {
  runnerInputsForSelection,
  runCommand,
  selectTasksForProjects,
} from '../../tasks-runner/run-command';
import { output } from '../../utils/output';
import { connectToNxCloudIfExplicitlyAsked } from '../nx-cloud/connect/connect-to-nx-cloud';
import type { NxArgs } from '../../utils/command-line-utils';
import {
  parseFiles,
  readGraphFileFromGraphArg,
  splitArgsIntoNxArgsAndOverrides,
} from '../../utils/command-line-utils';
import { performance } from 'perf_hooks';
import { createProjectGraphAsync } from '../../project-graph/project-graph';
import {
  ProjectGraph,
  ProjectGraphProjectNode,
} from '../../config/project-graph';
import { projectHasTarget } from '../../utils/project-graph-utils';
import { filterAffected } from '../../project-graph/affected/affected-project-graph';
import { TargetDependencyConfig } from '../../config/workspace-json-project-json';
import { readNxJson } from '../../config/configuration';
import { findMatchingProjects } from '../../utils/find-matching-projects';
import { generateGraph } from '../graph/graph';
import {
  computeAffectedTasks,
  selectsAffectedTasks,
  taskGranularityRequirement,
} from '../../project-graph/affected/affected-tasks';
import type { TaskSelection } from '../../tasks-runner/run-command';
import {
  explainUnavailable,
  isExplaining,
  type AffectedExplanation,
} from '../../project-graph/affected/affected-reasons';
import { workspaceRoot } from '../../utils/workspace-root';
import { addInputFileLines } from '../../project-graph/affected/input-file-lines';
import { printAffectedExplanation } from '../../project-graph/affected/print-explanation';

export async function affected(
  command: 'graph' | 'print-affected' | 'affected',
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
): Promise<void> {
  performance.mark('code-loading:end');
  performance.measure('code-loading', 'init-local', 'code-loading:end');

  const nxJson = readNxJson();
  const { nxArgs, overrides } = splitArgsIntoNxArgsAndOverrides(
    args,
    'affected',
    {
      printWarnings:
        command !== 'print-affected' && !args.plain && args.graph !== 'stdout',
    },
    nxJson
  );

  await connectToNxCloudIfExplicitlyAsked(nxArgs);

  // Task selection needs a target to select against, so `nx graph --affected`
  // and the deprecated print-affected stay project-grained.
  const targets = nxArgs.targets;
  const useTasks =
    selectsAffectedTasks(nxJson) && command === 'affected' && !!targets?.length;

  if (isExplaining(nxArgs.explain) && !useTasks) {
    throw new Error(
      explainUnavailable(
        [
          !selectsAffectedTasks(nxJson) && taskGranularityRequirement(),
          !nxArgs.targets?.length && 'targets passed with --targets (-t)',
        ].filter((requirement): requirement is string => !!requirement)
      )
    );
  }

  // Outside the try so errors reach handleErrors, as they did from inside runCommand.
  let projectGraph: ProjectGraph;
  let taskSelection: TaskSelection | undefined;
  let projects: ProjectGraphProjectNode[] = [];
  if (useTasks) {
    let explanation: AffectedExplanation | undefined;
    const selectionInputs = runnerInputsForSelection(nxArgs, nxJson);
    const changed = await parseFiles(nxArgs);
    ({ projectGraph, taskSelection, explanation } = await computeAffectedTasks({
      nxJson,
      targets,
      touchedFiles: calculateFileChanges(changed.files, nxArgs),
      changedFileStatuses: changed.statuses,
      fileChangeArgs: {
        base: nxArgs.base,
        head: nxArgs.head,
        files: nxArgs.files,
      },
      configuration: nxArgs.configuration,
      overrides,
      extraTargetDependencies,
      excludeTaskDependencies: extraOptions.excludeTaskDependencies,
      exclude: nxArgs.exclude,
      explain: isExplaining(nxArgs.explain),
      ...selectionInputs,
    }));
    // --explain reports the selection rather than acting on it: someone asking
    // why a task is affected does not also want it to run.
    if (isExplaining(nxArgs.explain)) {
      if (!explanation) {
        throw new Error('Affected task selection returned no explanation.');
      }
      await addInputFileLines(explanation, nxArgs, workspaceRoot);
      printAffectedExplanation(explanation, 'Affected tasks', nxArgs.explain, {
        verbose: args.verbose,
      });
      await output.drain();
      process.exit(0);
    }
  } else {
    projectGraph = await createProjectGraphAsync({ exitOnError: true });
    projects = await getAffectedGraphNodes(nxArgs, projectGraph);
    if (command === 'affected' && !nxArgs.graph) {
      taskSelection = selectTasksForProjects(
        projectGraph,
        projectsWithTarget(projects, nxArgs),
        nxArgs,
        overrides,
        extraTargetDependencies,
        extraOptions.excludeTaskDependencies
      );
      taskSelection.ultracacheSkippedTaskIds = [];
    }
  }

  try {
    switch (command) {
      case 'affected': {
        if (nxArgs.graph) {
          const projectNames =
            useTasks && taskSelection
              ? initiatingProjects(taskSelection)
              : projectsWithTarget(projects, nxArgs);
          const file = readGraphFileFromGraphArg(nxArgs);

          return await generateGraph(
            {
              watch: true,
              open: true,
              view: 'tasks',
              targets: nxArgs.targets,
              all:
                nxArgs.all &&
                (!nxArgs.projects || nxArgs.projects.length === 0),
              projects: projectNames,
              file,
              taskSelection:
                taskSelection ??
                (() =>
                  selectTasksForProjects(
                    projectGraph,
                    projectNames,
                    nxArgs,
                    overrides,
                    extraTargetDependencies,
                    extraOptions.excludeTaskDependencies
                  )),
              configuration: nxArgs.configuration,
            },
            projectNames
          );
        } else {
          if (!taskSelection) {
            throw new Error('No tasks were selected to run.');
          }
          const status = await runCommand(
            taskSelection,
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
        break;
      }
    }
    await output.drain();
  } catch (e) {
    printError(e, args.verbose);
    process.exit(1);
  }
}

export async function getAffectedGraphNodes(
  nxArgs: NxArgs,
  projectGraph: ProjectGraph
): Promise<ProjectGraphProjectNode[]> {
  let affectedGraph = nxArgs.all
    ? projectGraph
    : await filterAffected(
        projectGraph,
        calculateFileChanges((await parseFiles(nxArgs)).files, nxArgs)
      );

  if (nxArgs.exclude) {
    const excludedProjects = new Set(
      findMatchingProjects(nxArgs.exclude, affectedGraph.nodes)
    );

    return Object.entries(affectedGraph.nodes)
      .filter(([projectName]) => !excludedProjects.has(projectName))
      .map(([, project]) => project);
  }

  return Object.values(affectedGraph.nodes);
}

function initiatingProjects(selection: TaskSelection): string[] {
  return [
    ...new Set(
      selection.initiatingTaskIds.map(
        (id) => selection.taskGraph.tasks[id].target.project
      )
    ),
  ];
}

function projectsWithTarget(
  projects: ProjectGraphProjectNode[],
  nxArgs: NxArgs
): string[] {
  const { targets } = nxArgs;
  if (!targets) {
    throw new Error('No targets were passed with --targets (-t).');
  }
  return projects
    .filter((p) => targets.find((target) => projectHasTarget(p, target)))
    .map((p) => p.name);
}

function printError(e: any, verbose?: boolean) {
  const bodyLines = [e.message];
  if (verbose && e.stack) {
    bodyLines.push('');
    bodyLines.push(e.stack);
  }
  output.error({
    title: 'There was a critical error when running your command',
    bodyLines,
  });
}
