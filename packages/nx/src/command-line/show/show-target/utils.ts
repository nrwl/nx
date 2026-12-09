import { relative, resolve } from 'path';
import { calculateDefaultProjectName } from '../../../config/calculate-default-project-name';
import { readNxJson } from '../../../config/configuration';
import type { NxJsonConfiguration } from '../../../config/nx-json';
import type { ProjectGraph } from '../../../config/project-graph';
import type { TargetConfiguration } from '../../../config/workspace-json-project-json';
import {
  createProjectGraphAsync,
  createProjectGraphAndSourceMapsAsync,
  readProjectsConfigurationFromProjectGraph,
} from '../../../project-graph/project-graph';
import type { ConfigurationSourceMaps } from '../../../project-graph/utils/project-configuration/source-maps';
import { findMatchingProjects } from '../../../utils/find-matching-projects';
import { output } from '../../../utils/output';
import { splitTarget } from '../../../utils/split-target';
import { findClosestMatches } from '../../../utils/string-similarity';
import { workspaceRoot } from '../../../utils/workspace-root';
import type {
  ShowTargetBaseOptions,
  ShowTargetInputsOptions,
} from '../command-object';

// ── ResolvedTarget ──────────────────────────────────────────────────

export interface ResolvedTarget {
  graph: ProjectGraph;
  nxJson: NxJsonConfiguration;
  projectName: string;
  targetName: string;
  configuration: string | undefined;
  node: ProjectGraph['nodes'][string];
  targetConfig: TargetConfiguration;
  sourceMaps?: ConfigurationSourceMaps;
}

export async function resolveTarget(
  args: ShowTargetBaseOptions | ShowTargetInputsOptions,
  opts?: { withSourceMaps?: boolean }
): Promise<ResolvedTarget> {
  performance.mark('code-loading:end');
  performance.measure('code-loading', 'init-local', 'code-loading:end');

  let graph: ProjectGraph;
  let sourceMaps: ConfigurationSourceMaps | undefined;

  if (opts?.withSourceMaps) {
    const result = await createProjectGraphAndSourceMapsAsync();
    if (!result) {
      throw new Error('Failed to create the project graph.');
    }
    graph = result.projectGraph;
    sourceMaps = result.sourceMaps;
  } else {
    graph = await createProjectGraphAsync();
  }

  const nxJson = readNxJson();

  const { projectName, targetName, configurationName } =
    resolveTargetIdentifier(args, graph, nxJson);

  // `resolveProjectNode` accepts a pattern specifier (`my-*`), so the concrete
  // name it resolved to is the one everything downstream has to use — it is a
  // lookup key for the task id, not just a label.
  const node = resolveProjectNode(projectName, graph);
  const resolvedProjectName = node.name;

  const targetConfig = node.data.targets?.[targetName];
  if (!targetConfig) {
    reportTargetNotFound(resolvedProjectName, targetName, node);
  }

  const configuration = configurationName ?? args.configuration;
  if (configuration) {
    validateConfiguration(
      resolvedProjectName,
      targetName,
      configuration,
      targetConfig
    );
  }

  return {
    graph,
    nxJson,
    projectName: resolvedProjectName,
    targetName,
    configuration,
    node,
    targetConfig,
    sourceMaps,
  };
}

// ── Target identifier & project resolution ──────────────────────────

function resolveTargetIdentifier(
  args: ShowTargetBaseOptions | ShowTargetInputsOptions,
  graph: ProjectGraph,
  nxJson: NxJsonConfiguration
): { projectName: string; targetName: string; configurationName?: string } {
  if (!args.target) {
    output.error({
      title: 'No target specified.',
      bodyLines: [
        `Please specify a target using:`,
        `  nx show target <project:target>`,
        `  nx show target <target>  (infers project from cwd)`,
      ],
    });
    process.exit(1);
  }

  const defaultProjectName = calculateDefaultProjectName(
    process.cwd(),
    workspaceRoot,
    readProjectsConfigurationFromProjectGraph(graph),
    nxJson
  );

  const [project, target, config] = splitTarget(args.target, graph, {
    currentProject: defaultProjectName,
  });

  if (project && target) {
    return {
      projectName: project,
      targetName: target,
      configurationName: config,
    };
  }

  const targetName = project; // splitTarget returns the string as the first element
  const projectName = defaultProjectName;

  if (!projectName) {
    output.error({
      title: `Could not infer project from the current working directory.`,
      bodyLines: [
        `Please specify the project explicitly:`,
        `  nx show target <project>:${targetName}`,
        ``,
        `Or run this command from within a project directory.`,
      ],
    });
    process.exit(1);
  }

  return { projectName, targetName };
}

function resolveProjectNode(projectName: string, graph: ProjectGraph) {
  let node = graph.nodes[projectName];
  if (!node) {
    const projects = findMatchingProjects([projectName], graph.nodes);
    if (projects.length === 1) {
      node = graph.nodes[projects[0]];
    } else if (projects.length > 1) {
      output.error({
        title: `Multiple projects matched "${projectName}":`,
        bodyLines:
          projects.length > 100 ? [...projects.slice(0, 100), '...'] : projects,
      });
      process.exit(1);
    } else {
      output.error(getProjectNotFoundError(projectName, graph));
      process.exit(1);
    }
  }
  return node;
}

export function getProjectNotFoundError(
  projectName: string,
  graph: ProjectGraph
): { title: string; bodyLines: string[] } {
  const suggestions = findClosestMatches(projectName, Object.keys(graph.nodes));
  return {
    title: `Could not find project "${projectName}".`,
    bodyLines: suggestions.length
      ? ['Did you mean one of these?', ...suggestions.map((p) => `  - ${p}`)]
      : [],
  };
}

function reportTargetNotFound(
  projectName: string,
  targetName: string,
  node: ProjectGraph['nodes'][string]
): never {
  const availableTargets = Object.keys(node.data.targets ?? {});
  output.error({
    title: `Target "${targetName}" not found for project "${projectName}".`,
    bodyLines: availableTargets.length
      ? [`Available targets:`, ...availableTargets.map((t) => `  - ${t}`)]
      : [`This project has no targets configured.`],
  });
  process.exit(1);
}

function validateConfiguration(
  projectName: string,
  targetName: string,
  configuration: string,
  targetConfig: { configurations?: Record<string, unknown> }
): void {
  const availableConfigs = Object.keys(targetConfig.configurations ?? {});
  if (!availableConfigs.includes(configuration)) {
    output.error({
      title: `Configuration "${configuration}" not found for target "${projectName}:${targetName}".`,
      bodyLines: availableConfigs.length
        ? [
            `Available configurations:`,
            ...availableConfigs.map((c) => `  - ${c}`),
          ]
        : [`This target has no configurations.`],
    });
    process.exit(1);
  }
}

// ── Custom hasher detection ──────────────────────────────────────────

// TODO(v25): remove custom hasher support (NXC-5052).
/**
 * Checks whether a target's executor defines a custom hasher.
 * Returns true if the executor has a hasherFactory — meaning the
 * standard input-based hashing is bypassed for this target.
 */
export function hasCustomHasher(
  projectName: string,
  targetName: string,
  graph: ProjectGraph
): boolean {
  // Lazy require avoids a circular dependency with tasks-runner/utils.
  const { getExecutorForTask } = require('../../../tasks-runner/utils');
  try {
    const { projects } = readProjectsConfigurationFromProjectGraph(graph);
    const task = {
      id: `${projectName}:${targetName}`,
      target: { project: projectName, target: targetName },
      overrides: {},
    };
    return !!getExecutorForTask(task, projects).hasherFactory;
  } catch {
    return false;
  }
}

// ── Small helpers shared across slices ───────────────────────────────

export function normalizePath(p: string): string {
  const absolute = resolve(process.cwd(), p);
  return relative(workspaceRoot, absolute).replace(/\\/g, '/');
}

export function deduplicateFolderEntries(items: string[]): string[] {
  const normalized = items.map((item) => ({
    original: item,
    path: normalizePath(item),
  }));

  return normalized
    .filter(({ path }) => {
      const dirPrefix = path.endsWith('/') ? path : path + '/';
      return !normalized.some(
        (other) => other.path !== path && other.path.startsWith(dirPrefix)
      );
    })
    .map(({ original }) => original);
}

let _pc: typeof import('picocolors');
export function pc() {
  return (_pc ??= require('picocolors'));
}

export function printList(header: string, items: unknown[], prefix = '\n') {
  if (items.length === 0) return;
  console.log(`${prefix}${pc().bold(header)}:`);
  for (const item of items) console.log(`  ${item}`);
}

export function printJson(data: Record<string, unknown>) {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (Array.isArray(value) && value.length === 0) continue;
    result[key] = value;
  }
  console.log(JSON.stringify(result, null, 2));
}

/** The paths that live under `dir`. An empty `dir` is the workspace root. */
export function pathsUnder(dir: string, paths: string[]): string[] {
  if (dir === '') return [...paths];
  const prefix = dir.endsWith('/') ? dir : dir + '/';
  return paths.filter((p) => p.startsWith(prefix));
}

// ── --check results ──────────────────────────────────────────────────

export interface CheckResult {
  /** The argument as the user typed it. */
  value: string;
  /** Workspace-relative form of `value`. */
  file: string;
  matched: boolean;
  /** Which rule matched, when the caller can name one. */
  category?: string;
  /** Matches found underneath `value`, when it is a directory. */
  contained: string[];
}

const NOUNS = {
  input: { preposition: 'for', contained: 'input file' },
  output: { preposition: 'of', contained: 'output path' },
} as const;

type CheckNoun = keyof typeof NOUNS;

export function renderCheckResults(
  results: CheckResult[],
  project: string,
  target: string,
  noun: CheckNoun
) {
  if (results.length >= 2) {
    renderBatchCheckResults(results, project, target, noun);
    return;
  }
  for (const result of results) {
    renderCheckResult(result, project, target, noun);
  }
}

export function setCheckExitCode(results: CheckResult[]) {
  for (const result of results) {
    process.exitCode ||= result.matched || result.contained.length ? 0 : 1;
  }
}

function renderCheckResult(
  result: CheckResult,
  project: string,
  target: string,
  noun: CheckNoun
) {
  const c = pc();
  const { preposition, contained } = NOUNS[noun];
  const label = `${c.cyan(project)}:${c.green(target)}`;

  if (result.matched) {
    const category = result.category ? ` (${result.category})` : '';
    console.log(
      `${c.green('✓')} ${c.bold(result.value)} is an ${noun} ${preposition} ${label}${category}`
    );
  } else if (result.contained.length > 0) {
    console.log(
      `${c.yellow('~')} ${c.bold(result.file)} is a directory containing ${c.bold(String(result.contained.length))} ${contained}(s) ${preposition} ${label}`
    );
    for (const item of [...result.contained].sort()) console.log(`  ${item}`);
  } else {
    console.log(
      `${c.red('✗')} ${c.bold(result.value)} is ${c.red('not')} an ${noun} ${preposition} ${label}`
    );
  }
}

function renderBatchCheckResults(
  results: CheckResult[],
  project: string,
  target: string,
  noun: CheckNoun
) {
  const c = pc();
  const { preposition, contained } = NOUNS[noun];
  const label = `${c.cyan(project)}:${c.green(target)}`;

  const matched = results.filter((r) => r.matched);
  const directories = results.filter((r) => !r.matched && r.contained.length);
  const unmatched = results.filter((r) => !r.matched && !r.contained.length);

  if (matched.length > 0 || directories.length > 0) {
    console.log(
      `\n${c.green('✓')} These arguments were ${noun}s ${preposition} ${label}:`
    );
    for (const r of matched) console.log(`  ${r.value}`);
    for (const r of directories) {
      console.log(
        `  ${r.file} (directory containing ${r.contained.length} ${contained}s)`
      );
    }
  }

  if (unmatched.length > 0) {
    console.log(
      `\n${c.red('✗')} These arguments were ${c.red('not')} ${noun}s ${preposition} ${label}:`
    );
    for (const r of unmatched) console.log(`  ${r.value}`);
  }
}
