import * as pc from 'picocolors';
import { readNxJson } from '../../config/nx-json';
import type { Task, TaskGraph } from '../../config/task-graph';
import {
  createOutput,
  type DynamicOutput,
  type TerminalOutput,
  type TuiSummary,
} from '../../native-bindings';
import { cacheDir } from '../../utils/cache-directory';
import { isNxCloudUsed } from '../../utils/nx-cloud-utils';
import { printsFullTaskOutput } from '../../utils/output';
import { getLeafTasks } from '../task-graph-utils';
import { getPrintableCommandArgsForTask } from '../utils';
import { formatFlags, formatTargetsAndProjects } from './formatting-utils';

const EXTENDED_LEFT_PAD = `      `;

export type NativeOutputKind =
  | 'runOne'
  | 'runMany'
  | 'summary'
  | 'invokeRunner'
  | 'dynamic'
  | 'tui';

type NativeOutputOf<K extends NativeOutputKind> = K extends 'dynamic'
  ? DynamicOutput
  : K extends 'tui'
    ? TuiSummary
    : TerminalOutput;

/** The native renderer for a run's output style */
export function createNativeOutput<K extends NativeOutputKind>(
  kind: K,
  {
    tasks,
    projectNames = [],
    initiatingProject,
    args = {},
    overrides = {},
    taskGraph,
  }: {
    tasks: Task[];
    projectNames?: string[];
    initiatingProject?: string | null;
    args?: { targets?: string[]; parallel?: number; outputStyle?: string };
    overrides?: Record<string, unknown>;
    taskGraph?: TaskGraph;
  }
): NativeOutputOf<K> {
  const isStatic = kind !== 'dynamic' && kind !== 'tui';
  // Static output reads the run's args, and only run-many lists overrides
  if (isStatic && kind !== 'runOne' && kind !== 'runMany') {
    args = {};
    projectNames = [];
  }
  if (isStatic && kind !== 'runOne') initiatingProject = undefined;
  if (isStatic && kind !== 'runMany') overrides = {};
  const pad = isStatic ? '' : EXTENDED_LEFT_PAD;
  const overrideLines = Object.entries(overrides)
    // nx release's data for the publish executor: large, and internal
    .filter(([flag]) => flag !== 'nxReleaseVersionData')
    .map(([flag, value]) => formatFlags(pad, flag, value));
  const runOne =
    kind === 'tui'
      ? !!initiatingProject && args.targets?.length === 1
      : initiatingProject != null;
  const target =
    kind === 'tui' ? args.targets?.[0] : runOne ? tasks[0]?.target.target : '';
  return createOutput({
    kind,
    tasks: tasks.map((task) => ({
      id: task.id,
      project: task.target.project,
      continuous: !!task.continuous,
      command: isStatic ? getPrintableCommandArgsForTask(task).join(' ') : '',
    })),
    projectNames: kind === 'dynamic' && runOne ? [] : projectNames,
    initiatingProject: initiatingProject ?? undefined,
    overrideLines,
    printsFullOutput: isStatic && printsFullTaskOutput(args),
    runOne,
    target,
    targets:
      kind === 'dynamic'
        ? runOne
          ? formatTargetsAndProjects([initiatingProject!], [target!], tasks)
          : formatTargetsAndProjects(projectNames, args.targets, tasks)
        : (kind === 'runOne' || kind === 'runMany') && tasks.length > 0
          ? formatTargetsAndProjects(projectNames, args.targets, tasks)
          : undefined,
    cacheDir,
    verbose: overrides.verbose === true,
    parallel: Number.isInteger(args.parallel) ? args.parallel : undefined,
    viewLogs: !isStatic && !isNxCloudUsed(readNxJson()),
    continuousLeaf:
      !!taskGraph &&
      [...getLeafTasks(taskGraph)].some((t) => taskGraph.tasks[t]?.continuous),
    colors: pc.isColorSupported,
    columns: process.stdout.columns,
  }) as NativeOutputOf<K>;
}
