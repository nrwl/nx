import { ProjectGraph } from '../config/project-graph';
import type { ProjectConfiguration } from '../config/workspace-json-project-json';
import {
  createLocalPluginLookup,
  findNxProjectForImportPath,
  LocalPluginLookup,
} from '../project-graph/plugins/local-plugin-project';
import { workspaceRoot } from '../utils/workspace-root';
import {
  ExternalNode,
  ExternalObject,
  Project,
  projectGraphForHashing,
  Target,
  ProjectGraph as RustProjectGraph,
  transferProjectGraph,
} from './index';

/**
 * Keyed by graph identity, but weak so a replaced graph is collectable. A run's
 * hasher reuses what affected's planner already copied.
 */
const transferred = new WeakMap<
  ProjectGraph,
  ExternalObject<RustProjectGraph>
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

/**
 * The graph in Rust, once per graph: built from the native daemon client's
 * copy when it has one, else copied from JS.
 */
export function transformProjectGraphForRust(
  graph: ProjectGraph
): ExternalObject<RustProjectGraph> {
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

/** The project each local executor package loads from, by package name. */
function executorProjects(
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
  ExternalObject<RustProjectGraph>
>();

/**
 * Only what the touched-project locators read: project roots, named inputs and
 * target inputs. Copying target options and every edge costs several times
 * what the locators themselves do on a large workspace.
 */
export function transformProjectGraphForLocators(
  graph: ProjectGraph
): ExternalObject<RustProjectGraph> {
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
  ExternalObject<RustProjectGraph>
>();

/** Only what project patterns match against: names, roots and tags. */
export function transformProjectGraphForProjectMatching(
  graph: ProjectGraph
): ExternalObject<RustProjectGraph> {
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

const transferredForOrchestrator = new WeakMap<
  ProjectGraph,
  ExternalObject<RustProjectGraph>
>();

/**
 * Only what the task orchestrator reads: each target's executor and
 * `readyWhen`, which the hasher's copy leaves out, and the edges between projects.
 */
export function transformProjectGraphForOrchestrator(
  graph: ProjectGraph
): ExternalObject<RustProjectGraph> {
  let ref = transferredForOrchestrator.get(graph);
  if (!ref) {
    const nodes: Record<string, Project> = {};
    const dependencies: Record<string, string[]> = {};
    for (const [name, node] of Object.entries(graph.nodes)) {
      const targets: Record<string, Target> = {};
      for (const [target, config] of Object.entries(node.data.targets ?? {})) {
        const nonAtomizedTarget = config.metadata?.nonAtomizedTarget;
        targets[target] = {
          executor: config.executor,
          readyWhen: config.readyWhen,
          nonAtomizedTarget:
            typeof nonAtomizedTarget === 'string'
              ? nonAtomizedTarget
              : undefined,
        };
      }
      const targetGroups = node.data.metadata?.targetGroups;
      nodes[name] = {
        root: node.data.root,
        targets,
        targetGroups: targetGroups && Object.values(targetGroups),
      };
      dependencies[name] = [];
      for (const dep of graph.dependencies[name] ?? []) {
        if (graph.nodes[dep.target]) dependencies[name].push(dep.target);
      }
    }
    ref = transferProjectGraph({ nodes, externalNodes: {}, dependencies });
    transferredForOrchestrator.set(graph, ref);
  }
  return ref;
}

/** The graph in Rust's shape, still a JS object. Uncached, so safe to edit. */
export function toRustProjectGraph(
  graph: ProjectGraph,
  root = workspaceRoot
): RustProjectGraph {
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
        parallelism: targetConfig.parallelism,
        executorProject: findExecutorProject(targetConfig.executor),
      };
    }
    nodes[projectName] = {
      root: projectNode.data.root,
      namedInputs: projectNode.data.namedInputs,
      targets,
      tags: projectNode.data.tags,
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
