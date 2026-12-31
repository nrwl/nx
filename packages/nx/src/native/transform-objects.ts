import type { NxJsonConfiguration } from '../config/nx-json';
import { ProjectGraph } from '../config/project-graph';
import type { ProjectConfiguration } from '../config/workspace-json-project-json';
import {
  createLocalPluginLookup,
  findNxProjectForImportPath,
  LocalPluginLookup,
} from '../project-graph/plugins/local-plugin-project';
import { workspaceRoot } from '../utils/workspace-root';
import {
  buildGlobalTaskHasher,
  buildGlobalTaskHasherOverDaemonGraph,
  ExternalNode,
  ExternalObject,
  type GlobalTaskHasherOptions,
  type HashPlanner,
  Project,
  prepareProjectGraphForHashing,
  projectGraphForHashing,
  type RootTsConfig,
  Target,
  type TaskHasher,
  HashingProjectGraph,
  transferProjectGraph,
  type UltracacheConfigurations,
} from './index';

/**
 * Keyed by graph identity, but weak so a replaced graph is collectable. A run's
 * hasher reuses what affected's planner already copied.
 */
const transferred = new WeakMap<
  ProjectGraph,
  ExternalObject<HashingProjectGraph>
>();

type DaemonGraphHandle = Parameters<typeof projectGraphForHashing>[0];

/** Graphs the native daemon client received, which Rust already holds. */
const fromDaemon = new WeakMap<ProjectGraph, DaemonGraphHandle>();

export function adoptDaemonProjectGraph(
  graph: ProjectGraph,
  handle: DaemonGraphHandle
): void {
  fromDaemon.set(graph, handle);
}

const preparing = new WeakSet<ProjectGraph>();

/**
 * Starts building the daemon's graph in Rust off the JS thread, so a later
 * `transformProjectGraphForRust` finds it built.
 */
export function prepareProjectGraphForRust(graph: ProjectGraph): void {
  const handle = fromDaemon.get(graph);
  if (handle && !transferred.has(graph) && !preparing.has(graph)) {
    preparing.add(graph);
    prepareProjectGraphForHashing(handle, executorProjects(graph));
  }
}

/**
 * The graph in Rust, once per graph: built from the native daemon client's
 * copy when it has one, else copied from JS.
 */
export function transformProjectGraphForRust(
  graph: ProjectGraph
): ExternalObject<HashingProjectGraph> {
  let ref = transferred.get(graph);
  if (!ref) {
    const handle = fromDaemon.get(graph);
    ref = handle
      ? projectGraphForHashing(handle, executorProjects(graph))
      : transferProjectGraph(toRustProjectGraph(graph));
    transferred.set(graph, ref);
  }
  return ref;
}

/**
 * `buildGlobalTaskHasher` over `graph`. Where the daemon hashes, Rust reads the native daemon
 * client's copy when it first needs it, so a graph still building is not waited on here.
 */
export function buildGlobalTaskHasherOverGraph(
  options: GlobalTaskHasherOptions,
  graph: ProjectGraph,
  readRootTsConfig: () => RootTsConfig,
  ultracacheConfigurations?: UltracacheConfigurations,
  planner?: HashPlanner
): TaskHasher | null {
  const handle = fromDaemon.get(graph);
  return handle
    ? buildGlobalTaskHasherOverDaemonGraph(
        options,
        handle,
        executorProjects(graph),
        readRootTsConfig,
        ultracacheConfigurations,
        planner
      )
    : buildGlobalTaskHasher(
        options,
        transformProjectGraphForRust(graph),
        readRootTsConfig,
        ultracacheConfigurations,
        planner
      );
}

const executorProjectsOf = new WeakMap<ProjectGraph, Record<string, string>>();

/** `findExecutorProjects`, once per graph: preparing, keeping and transferring it each ask. */
function executorProjects(graph: ProjectGraph): Record<string, string> {
  let projects = executorProjectsOf.get(graph);
  if (!projects) {
    projects = findExecutorProjects(graph);
    executorProjectsOf.set(graph, projects);
  }
  return projects;
}

/** The project each local executor package loads from, by package name. */
function findExecutorProjects(
  graph: ProjectGraph,
  root = workspaceRoot
): Record<string, string> {
  const findExecutorProject = createExecutorProjectFinder(graph, root);
  const projects: Record<string, string> = {};
  for (const node of Object.values(graph.nodes)) {
    for (const { executor } of Object.values(node.data.targets ?? {})) {
      const project = findExecutorProject(executor);
      if (project) {
        projects[executor!.split(':')[0]] = project;
      }
    }
  }
  return projects;
}

/** Per graph like `transferred`: `nx release` runs the locators once per commit. */
const transferredForLocators = new WeakMap<
  ProjectGraph,
  ExternalObject<HashingProjectGraph>
>();

/**
 * Only what the touched-project locators read: project roots, named inputs and
 * target inputs. Copying target options and every edge costs several times
 * what the locators themselves do on a large workspace.
 */
export function transformProjectGraphForLocators(
  graph: ProjectGraph
): ExternalObject<HashingProjectGraph> {
  let ref = transferredForLocators.get(graph);
  if (!ref) {
    const nodes: Record<string, Project> = {};
    for (const [name, node] of Object.entries(graph.nodes)) {
      const targets: Record<string, Target> = {};
      for (const [target, config] of Object.entries(node.data.targets ?? {})) {
        targets[target] = { inputs: config.inputs };
      }
      nodes[name] = {
        root: node.data.root,
        namedInputs: node.data.namedInputs,
        targets,
      };
    }
    ref = transferProjectGraph({ nodes, externalNodes: {}, dependencies: {} });
    transferredForLocators.set(graph, ref);
  }
  return ref;
}

const transferredForProjectMatching = new WeakMap<
  ProjectGraph,
  ExternalObject<HashingProjectGraph>
>();

/** Only what project patterns match against: names, roots and tags. */
export function transformProjectGraphForProjectMatching(
  graph: ProjectGraph
): ExternalObject<HashingProjectGraph> {
  let ref = transferredForProjectMatching.get(graph);
  if (!ref) {
    const nodes: Record<string, Project> = {};
    for (const [name, node] of Object.entries(graph.nodes)) {
      nodes[name] = { root: node.data.root, tags: node.data.tags, targets: {} };
    }
    ref = transferProjectGraph({ nodes, externalNodes: {}, dependencies: {} });
    transferredForProjectMatching.set(graph, ref);
  }
  return ref;
}

/** The graph in Rust's shape, still a JS object. Uncached, so safe to edit. */
export function toRustProjectGraph(
  graph: ProjectGraph,
  root = workspaceRoot
): HashingProjectGraph {
  const dependencies: Record<string, string[]> = {};
  const nodes: Record<string, Project> = {};
  const externalNodes: Record<string, ExternalNode> = {};
  const findExecutorProject = createExecutorProjectFinder(graph, root);
  for (const [projectName, projectNode] of Object.entries(graph.nodes)) {
    const targets: Record<string, Target> = {};
    for (const [targetName, targetConfig] of Object.entries(
      projectNode.data.targets ?? {}
    )) {
      targets[targetName] = {
        executor: targetConfig.executor,
        inputs: targetConfig.inputs,
        outputs: targetConfig.outputs,
        options: JSON.stringify(
          targetConfig.executor === 'nx:run-script' &&
            typeof targetConfig.metadata?.scriptContent === 'string' &&
            targetConfig.metadata.scriptContent !== ''
            ? [targetConfig.options, targetConfig.metadata.scriptContent]
            : targetConfig.options
        ),
        configurations: JSON.stringify(targetConfig.configurations),
        defaultConfiguration: stringOrUndefined(
          targetConfig.defaultConfiguration
        ),
        parallelism: targetConfig.parallelism,
        executorProject: findExecutorProject(targetConfig.executor),
        // Validated only where tasks read it
        readyWhen:
          targetConfig.continuous === true
            ? knownReadyWhenKeys(targetConfig.readyWhen)
            : undefined,
        nonAtomizedTarget: stringOrUndefined(
          targetConfig.metadata?.nonAtomizedTarget
        ),
      };
    }
    nodes[projectName] = {
      root: projectNode.data.root,
      namedInputs: projectNode.data.namedInputs,
      targets,
      tags: projectNode.data.tags,
      targetGroups: stringArrays(projectNode.data.metadata?.targetGroups),
    };
    if (graph.dependencies[projectName]) {
      dependencies[projectName] = [];
      for (const dep of graph.dependencies[projectName]) {
        dependencies[projectName].push(dep.target);
      }
    }
  }
  for (const [projectName, externalNode] of Object.entries(
    graph.externalNodes ?? {}
  )) {
    externalNodes[projectName] = {
      type: externalNode.type,
      packageName: externalNode.data.packageName,
      hash: externalNode.data.hash,
      version: externalNode.data.version,
    };
    if (graph.dependencies[projectName]) {
      dependencies[projectName] = [];
      for (const dep of graph.dependencies[projectName]) {
        dependencies[projectName].push(dep.target);
      }
    }
  }

  return {
    nodes,
    externalNodes,
    dependencies,
  };
}

const READY_WHEN_KEYS = [
  'url',
  'port',
  'host',
  'command',
  'logMatches',
  'signal',
  'timeout',
  'interval',
] as const;

/**
 * The graph validated these keys' types when it was built, but `host` only
 * beside `port`; any other key is dropped so copying it into Rust cannot throw.
 */
function knownReadyWhenKeys(readyWhen: unknown): Target['readyWhen'] {
  if (readyWhen === null) {
    return null;
  }
  if (typeof readyWhen !== 'object' || Array.isArray(readyWhen)) {
    return undefined;
  }
  const config = readyWhen as Record<string, unknown>;
  const known: Record<string, unknown> = {};
  for (const key of READY_WHEN_KEYS) {
    const value = config[key];
    if (value !== undefined && (key !== 'host' || typeof value === 'string')) {
      known[key] = value;
    }
  }
  return known as Target['readyWhen'];
}

/** Plugins write `targetGroups`, so a malformed group is dropped, not thrown on */
function stringArrays(groups: unknown): string[][] | undefined {
  if (typeof groups !== 'object' || groups === null) {
    return undefined;
  }
  return Object.values(groups)
    .filter(Array.isArray)
    .map((group) => group.filter((t) => typeof t === 'string'));
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/**
 * Finds the project an `@nx/*` executor loads from when its package is not
 * installed, using the executor loader's local plugin rules, then falling back
 * to a project whose package name or project name matches.
 */
function createExecutorProjectFinder(graph: ProjectGraph, root: string) {
  const found = new Map<string, string | undefined>();
  let installed: Set<string>;
  let projects: Record<string, ProjectConfiguration>;
  let lookup: LocalPluginLookup;

  return (executor: string | undefined): string | undefined => {
    if (!executor?.startsWith('@nx/') && !executor?.startsWith('@nrwl/')) {
      return undefined;
    }
    const packageName = executor.split(':')[0];
    if (found.has(packageName)) {
      return found.get(packageName);
    }

    installed ??= new Set(
      Object.entries(graph.externalNodes ?? {}).flatMap(([name, node]) => [
        name,
        node.data.packageName,
      ])
    );
    let project: string | undefined;
    if (!installed.has(packageName) && !installed.has(`npm:${packageName}`)) {
      projects ??= Object.fromEntries(
        Object.values(graph.nodes).map((node) => [
          node.data.root,
          { ...node.data, name: node.name },
        ])
      );
      lookup ??= createLocalPluginLookup(projects, root);
      project =
        findNxProjectForImportPath(packageName, projects, lookup, root)
          ?.projectConfig.name ??
        Object.values(graph.nodes).find(
          (node) => node.data.metadata?.js?.packageName === packageName
        )?.name ??
        graph.nodes[packageName]?.name;
    }
    found.set(packageName, project);
    return project;
  };
}
