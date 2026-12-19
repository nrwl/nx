import { output } from '../../utils/output';
import { NxJsonConfiguration, readNxJson } from '../../config/nx-json';
import {
  ProjectGraph,
  ProjectGraphProjectNode,
} from '../../config/project-graph';
import { workspaceRoot } from '../../utils/workspace-root';
import { addInputFileLines } from '../../project-graph/affected/input-file-lines';
import { printAffectedExplanation } from '../../project-graph/affected/print-explanation';
import {
  explainUnavailable,
  isExplaining,
} from '../../project-graph/affected/affected-reasons';
import {
  FileChange,
  calculateFileChanges,
} from '../../project-graph/file-utils';
import { filterNodes } from '../../project-graph/operators';
import { createProjectGraphAsync } from '../../project-graph/project-graph';
import {
  NxArgs,
  parseFiles,
  splitArgsIntoNxArgsAndOverrides,
} from '../../utils/command-line-utils';
import { findMatchingProjects } from '../../utils/find-matching-projects';
import { ShowProjectsOptions } from './command-object';

export async function showProjectsHandler(
  args: ShowProjectsOptions
): Promise<void> {
  performance.mark('code-loading:end');
  performance.measure('code-loading', 'init-local', 'code-loading:end');
  let graph = await createProjectGraphAsync();
  const nxJson = readNxJson();
  // The affected mode resolves --base to a merge-base, which spawns git; only
  // pay for that when the projects are actually being filtered by it.
  const { nxArgs } = splitArgsIntoNxArgsAndOverrides(
    args,
    args.affected ? 'affected' : 'run-one',
    {
      printWarnings: false,
    },
    nxJson
  );

  const explainsTasks =
    args.affected &&
    (await affectedTasksModule()).selectsAffectedTasks(nxJson) &&
    !!args.withTarget?.length &&
    !args.projects;
  if (isExplaining(nxArgs.explain) && !explainsTasks) {
    const affectedTasks = await affectedTasksModule();
    throw new Error(
      explainUnavailable(
        [
          !affectedTasks.selectsAffectedTasks(nxJson) &&
            affectedTasks.taskGranularityRequirement(),
          !args.affected && '--affected',
          !args.withTarget?.length && 'targets passed with --withTarget (-t)',
        ].filter((requirement): requirement is string => !!requirement),
        args.projects ? ['--projects'] : []
      )
    );
  }

  // Affected touches dependencies so it needs to be processed first.
  if (args.affected) {
    const { computeAffectedTasks, selectsAffectedTasks } =
      await affectedTasksModule();
    const touchedFiles = await getTouchedFiles(nxArgs);

    // With a target, list projects owning an affected task for it, matching `affected -t`.
    if (
      selectsAffectedTasks(nxJson) &&
      args.withTarget?.length &&
      !args.projects
    ) {
      const affectedTasks = await computeAffectedTasks({
        projectGraph: graph,
        nxJson,
        targets: args.withTarget,
        touchedFiles,
        fileChangeArgs: {
          base: nxArgs.base,
          head: nxArgs.head,
          files: nxArgs.files,
        },
        explain: isExplaining(nxArgs.explain),
        ...(await runCommandModule().runnerInputsForSelection(nxArgs, nxJson)),
      });
      if (isExplaining(nxArgs.explain)) {
        if (!affectedTasks.explanation) {
          throw new Error('Affected task selection returned no explanation.');
        }
        await addInputFileLines(
          affectedTasks.explanation,
          nxArgs,
          workspaceRoot
        );
        printAffectedExplanation(
          affectedTasks.explanation,
          'Affected tasks',
          // show projects declares its own --json, which has no executor to
          // pass through to.
          args.json ? 'stdout' : nxArgs.explain,
          { verbose: args.verbose }
        );
        await output.drain();
        return;
      }
      const { taskGraph, initiatingTaskIds } = affectedTasks.taskSelection;
      const owning = new Set(
        initiatingTaskIds.map((id) => taskGraph.tasks[id].target.project)
      );
      // The graph selection ran against: with the daemon on, the daemon's, not `graph`.
      graph = {
        ...affectedTasks.projectGraph,
        nodes: Object.fromEntries(
          Object.entries(affectedTasks.projectGraph.nodes).filter(([name]) =>
            owning.has(name)
          )
        ),
      };
    } else {
      graph = await getAffectedGraph(touchedFiles, nxJson, graph);
    }
  }

  const filter = filterNodes((node) => {
    if (args.type && node.type !== args.type) {
      return false;
    }
    return true;
  });
  graph = filter(graph);

  // Apply projects filter and get resultant graph
  if (args.projects) {
    graph.nodes = getGraphNodesMatchingPatterns(graph, args.projects);
  }

  // Grab only the nodes with the specified target
  const { withTarget } = args;
  if (withTarget) {
    graph.nodes = Object.entries(graph.nodes).reduce(
      (acc, [name, node]) => {
        if (withTarget.some((target) => node.data.targets?.[target])) {
          acc[name] = node;
        }
        return acc;
      },
      {} as ProjectGraph['nodes']
    );
  }

  const selectedProjects = new Set(Object.keys(graph.nodes));

  if (args.exclude) {
    const excludedProjects = findMatchingProjects(nxArgs.exclude, graph.nodes);
    for (const excludedProject of excludedProjects) {
      selectedProjects.delete(excludedProject);
    }
  }

  if (args.json) {
    console.log(JSON.stringify(Array.from(selectedProjects)));
  } else if (args.sep) {
    console.log(Array.from(selectedProjects.values()).join(args.sep));
  } else {
    for (const project of selectedProjects) {
      console.log(project);
    }
  }

  // TODO: Find a better fix for this
  await new Promise((res) => setImmediate(res));
  await output.drain();
}

function getGraphNodesMatchingPatterns(
  graph: ProjectGraph,
  patterns: string[]
): ProjectGraph['nodes'] {
  const nodes: Record<string, ProjectGraphProjectNode> = {};
  const matches = findMatchingProjects(patterns, graph.nodes);
  for (const match of matches) {
    nodes[match] = graph.nodes[match];
  }
  return nodes;
}

async function getAffectedGraph(
  touchedFiles: FileChange[],
  nxJson: NxJsonConfiguration<'*' | string[]>,
  graph: ProjectGraph
) {
  const { filterAffected } =
    await import('../../project-graph/affected/affected-project-graph.js');
  return filterAffected(graph, touchedFiles, nxJson);
}

/** Loaded only for --affected: a plain listing never uses its 30 modules. */
function affectedTasksModule() {
  return import('../../project-graph/affected/affected-tasks.js');
}

async function getTouchedFiles(nxArgs: NxArgs): Promise<FileChange[]> {
  return calculateFileChanges((await parseFiles(nxArgs)).files, nxArgs);
}

/** Loaded only when task selection needs it. */
function runCommandModule(): typeof import('../../tasks-runner/run-command') {
  return require('../../tasks-runner/run-command');
}
