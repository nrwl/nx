import type { NxJsonConfiguration } from '../config/nx-json';
import type { ProjectGraph } from '../config/project-graph';
import type { ProjectConfiguration } from '../config/workspace-json-project-json';
import { performance } from 'perf_hooks';
import { customDimensions, PERF_SPAN_SAMPLE_RATE } from '../analytics';
import {
  getExecutorInformation,
  parseExecutor,
} from '../command-line/run/executor-utils';
import {
  type GraphHookSettled,
  type NativeProjectGraphBuild,
  type NxWorkspaceFilesExternals,
  readNativeSourceMaps,
} from '../native-bindings';
import { LOCKFILES } from '../plugins/js/lock-file/lock-file-names';
import { isTypeScriptResolvable } from '../plugins/js/utils/typescript';
import { DelayedSpinner } from '../utils/delayed-spinner';
import { NX_PREFIX } from '../utils/logger';
import { formatPluginProgressText } from '../utils/plugin-progress-text';
import { ProgressTopics } from '../utils/progress-topics';
import { nxVersion } from '../utils/versions';
import { workspaceRoot } from '../utils/workspace-root';
import {
  hashCatalogDefinitions,
  hydrateFileMapReferences,
  readCombinedDeps,
  readRootTsConfig,
} from './build-project-graph';
import {
  AggregateCreateNodesError,
  coerceToError,
  CreateMetadataError,
  formatAggregateCreateNodesError,
  isAggregateCreateNodesError,
  MergeNodesError,
  MultipleProjectsWithSameNameError,
  ProcessDependenciesError,
  type ProjectGraphErrorTypes,
  ProjectsWithNoNameError,
  WorkspaceValidityError,
} from './error-types';
import type { NativeFileMapCache } from './nx-deps-cache';
import { getDefaultPlugins } from './plugins/get-plugins';
import { toPluginError } from './plugins/isolation/native-isolated-plugin';
import {
  isNativeCorePluginPath,
  type PackageJsonEnvironment,
  readPackageJsonEnvironment,
} from './plugins/native-core-plugins';
import type { ConfigurationSourceMaps } from './utils/project-configuration/source-maps';

export interface NativeProjectGraphBuildInput {
  nxJson: NxJsonConfiguration;
  workspaceRoot: string;
  cacheInputs: {
    nxVersion: string;
    packageJsonDeps: Record<string, string>;
    pathMappings: Record<string, unknown>;
    typescriptResolvable: boolean;
    catalogsHash: string;
  };
  /** Hashed in Rust from the build's files, as `cacheInputs.lockFileHash`. */
  lockFiles: string[];
  /** Those that run in a worker; the workspace's files decide which apply. */
  defaultPlugins: string[];
  packageJson: PackageJsonEnvironment;
}

type NativeErrorCause =
  | { kind: 'thrown'; value: unknown }
  | {
      kind: 'host';
      code: string;
      message: string;
      exitCode: number | null;
      signal: string | null;
    }
  | { kind: 'message'; message: string };

export type NativeProjectGraphError =
  | { type: 'workspaceValidity'; message: string }
  | { type: 'processDependencies'; plugin: string; cause: NativeErrorCause }
  | { type: 'createMetadata'; plugin: string; cause: NativeErrorCause };

export type NativeConfigurationError =
  | {
      type: 'createNodes';
      pluginName: string;
      pluginIndex: number | null;
      cause: NativeErrorCause;
    }
  | {
      type: 'mergeNodes';
      file: string;
      pluginName: string;
      pluginIndex: number | null;
      cause: { name: string; message: string; nxPrefixed: boolean };
    }
  | {
      type: 'projectsWithNoName';
      projectRoots: string[];
      projects: Record<string, string>;
    }
  | {
      type: 'multipleProjectsWithSameName';
      conflicts: Array<[string, string[]]>;
      projects: Record<string, string>;
      worktreeAdvice: {
        ignoreTargets: string[];
        explainsAllConflicts: boolean;
      } | null;
    }
  | { type: 'workspaceValidity'; message: string };

export type NativeGraphOutput = NativeProjectGraphBuild['output'];

export interface NativeGraphBuild {
  projectGraph: ProjectGraph;
  /** Converted from Rust on first read. */
  readonly sourceMaps: ConfigurationSourceMaps;
  /** The source maps and serialized graph, held in Rust. */
  output: NativeGraphOutput;
  rustReferences: NxWorkspaceFilesExternals;
  /** Set only without errors; persist it with `writeNativeCache`. */
  projectFileMapCache: NativeFileMapCache | null;
  errors: ProjectGraphErrorTypes[];
}

/** What a Rust graph build reads besides the plugins and the files. */
export async function readNativeGraphInput(
  nxJson: NxJsonConfiguration
): Promise<NativeProjectGraphBuildInput> {
  return {
    nxJson,
    workspaceRoot,
    packageJson: readPackageJsonEnvironment(workspaceRoot),
    cacheInputs: {
      nxVersion,
      packageJsonDeps: readCombinedDeps(),
      pathMappings: readRootTsConfig()?.compilerOptions?.paths || {},
      typescriptResolvable: isTypeScriptResolvable(),
      catalogsHash: hashCatalogDefinitions(),
    },
    lockFiles: LOCKFILES,
    defaultPlugins: getDefaultPlugins(workspaceRoot).filter(
      (path) => !isNativeCorePluginPath(path)
    ),
  };
}

/** A Rust build's result as the graph's callers receive it. */
export function toNativeGraphBuild(
  build: NativeProjectGraphBuild
): NativeGraphBuild {
  hydrateFileMapReferences(build.fileReferences);
  const projectGraph = build.projectGraph;
  const graphOutput = build.output;
  let sourceMaps: ConfigurationSourceMaps | undefined;
  return {
    projectGraph,
    get sourceMaps() {
      return (sourceMaps ??= readNativeSourceMaps(graphOutput));
    },
    output: graphOutput,
    rustReferences: build.fileReferences,
    projectFileMapCache: build.fileMapCache ?? null,
    errors: [
      ...build.configurationErrors.map((error) =>
        toConfigurationError(error, projectGraph)
      ),
      ...build.errors.map(toGraphError),
    ],
  };
}

/**
 * Whether each executor's schema marks it `continuous`, resolved against the
 * merged projects as TS normalization does.
 */
export async function resolveContinuousExecutors({
  executors,
  projects,
}: {
  executors: string[];
  projects: Record<string, ProjectConfiguration>;
}): Promise<Record<string, boolean>> {
  const answers: Record<string, boolean> = {};
  for (const executor of executors) {
    try {
      const [nodeModule, name] = parseExecutor(executor);
      const { schema } = getExecutorInformation(
        nodeModule,
        name,
        workspaceRoot,
        projects
      );
      // Only a truthy `continuous` is copied onto the target.
      if (schema.continuous) {
        answers[executor] = true;
      }
    } catch {
      // An executor that cannot be resolved is not continuous.
    }
  }
  return answers;
}

/** A plugin a Rust build runs, and which graph hooks it has. */
export interface GraphHookPlugin {
  name: string;
  hasCreateNodes: boolean;
  hasCreateDependencies: boolean;
  hasCreateMetadata: boolean;
}

/**
 * The spinner and performance measures the TS path reports for plugin
 * hooks, driven by the hooks Rust reports as they settle.
 */
export function trackGraphHooks(plugins: GraphHookPlugin[]) {
  type Hook = 'createNodes' | 'createDependencies' | 'createMetadata';
  const order: Hook[] = ['createNodes', 'createDependencies', 'createMetadata'];
  // Counted, since nx.json may configure one plugin more than once.
  const pending: Record<Hook, Map<string, number>> = {
    createNodes: new Map(),
    createDependencies: new Map(),
    createMetadata: new Map(),
  };
  for (const plugin of plugins) {
    for (const [hook, has] of [
      ['createNodes', plugin.hasCreateNodes],
      ['createDependencies', plugin.hasCreateDependencies],
      ['createMetadata', plugin.hasCreateMetadata],
    ] as const) {
      if (has) {
        pending[hook].set(
          plugin.name,
          (pending[hook].get(plugin.name) ?? 0) + 1
        );
      }
    }
  }
  const titles: Record<Hook, string> = {
    createNodes: 'Creating project graph nodes',
    createDependencies: 'Creating project graph dependencies',
    createMetadata: 'Creating project metadata',
  };
  const progressText = (hook: Hook) =>
    formatPluginProgressText(titles[hook], new Set(pending[hook].keys()));
  // From the first hook's start, as the TS path measures its Promise.all.
  const firstStart: Partial<Record<Hook, number>> = {};
  let open: Hook | undefined;
  let spinner: DelayedSpinner | undefined;

  const start = (hook: Hook) => {
    open = hook;
    // The TS path shows no metadata spinner without metadata hooks.
    if (hook !== 'createMetadata' || pending[hook].size) {
      spinner = new DelayedSpinner(progressText(hook), {
        progressTopic: ProgressTopics.GraphConstruction,
      });
    }
  };
  const finish = (hook: Hook) => {
    open = undefined;
    spinner?.cleanup();
    spinner = undefined;
    // createNodes reports its own measure, `build-project-configs`, in TS.
    if (hook !== 'createNodes') {
      const end = performance.now();
      performance.measure(hook, { start: firstStart[hook] ?? end, end });
    }
  };
  const settle = (hook: Hook) => {
    if (pending[hook].size) {
      return;
    }
    finish(hook);
    const next = order[order.indexOf(hook) + 1];
    if (next) {
      start(next);
      settle(next);
    }
  };

  start('createNodes');
  settle('createNodes');

  return {
    settled({ hook, plugin, durationMs }: GraphHookSettled) {
      const end = performance.now();
      const settledHook = hook as Hook;
      if (settledHook !== 'createNodes') {
        performance.measure(`${plugin}:${hook}`, {
          start: end - durationMs,
          end,
          detail: {
            track: true,
            ...(customDimensions && {
              [customDimensions.sampleRate]: PERF_SPAN_SAMPLE_RATE,
            }),
          },
        });
      }
      firstStart[settledHook] = Math.min(
        firstStart[settledHook] ?? Infinity,
        end - durationMs
      );
      const left = (pending[settledHook].get(plugin) ?? 1) - 1;
      if (left > 0) {
        pending[settledHook].set(plugin, left);
      } else {
        pending[settledHook].delete(plugin);
      }
      spinner?.setMessage(progressText(settledHook));
      settle(settledHook);
    },
    /** Closes a phase the build left open, as when it failed. */
    cleanup() {
      if (open) {
        finish(open);
      }
    },
  };
}

/** The JS errors a native build's error outputs stand for. */
export function toProjectGraphErrors(
  configurationErrors: NativeConfigurationError[],
  errors: NativeProjectGraphError[],
  graph: ProjectGraph
) {
  return [
    ...configurationErrors.map((error) => toConfigurationError(error, graph)),
    ...errors.map(toGraphError),
  ];
}

function toConfigurationError(
  error: NativeConfigurationError,
  graph: ProjectGraph
): ProjectGraphErrorTypes {
  const projects = (names: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(names).map(([name, root]) => [
        name,
        graph.nodes[name]?.data ?? ({ root } as ProjectConfiguration),
      ])
    );
  switch (error.type) {
    case 'createNodes': {
      // As `createProjectConfigurationsWithPlugins` catches a plugin's error.
      const thrown = toThrown(error.cause);
      const aggregate: AggregateCreateNodesError = isAggregateCreateNodesError(
        thrown
      )
        ? thrown
        : new AggregateCreateNodesError([[null, thrown as Error]], []);
      if (error.pluginIndex !== null) {
        aggregate.pluginIndex = error.pluginIndex;
      }
      formatAggregateCreateNodesError(aggregate, error.pluginName);
      return aggregate;
    }
    case 'mergeNodes': {
      const message = error.cause.nxPrefixed
        ? `${NX_PREFIX} ${error.cause.message}`
        : error.cause.message;
      const cause =
        error.cause.name === 'TypeError'
          ? new TypeError(message)
          : Object.assign(new Error(message), { name: error.cause.name });
      return new MergeNodesError({
        file: error.file,
        pluginName: error.pluginName,
        error: cause,
        pluginIndex: error.pluginIndex ?? undefined,
      });
    }
    case 'projectsWithNoName':
      return new ProjectsWithNoNameError(
        error.projectRoots,
        projects(error.projects)
      );
    case 'multipleProjectsWithSameName':
      return new MultipleProjectsWithSameNameError(
        new Map(error.conflicts),
        projects(error.projects),
        error.worktreeAdvice ?? undefined
      );
    case 'workspaceValidity':
      return new WorkspaceValidityError(error.message);
  }
}

function toGraphError(
  error: NativeProjectGraphError
): WorkspaceValidityError | ProcessDependenciesError | CreateMetadataError {
  switch (error.type) {
    case 'workspaceValidity':
      return new WorkspaceValidityError(error.message);
    case 'processDependencies':
      return new ProcessDependenciesError(error.plugin, {
        cause: toCause(error.cause),
      });
    case 'createMetadata':
      return new CreateMetadataError(toCause(error.cause), error.plugin);
  }
}

/** What a hook rejected with on the TS path, before the caller coerced it. */
function toThrown(cause: NativeErrorCause): unknown {
  switch (cause.kind) {
    case 'thrown':
      return cause.value;
    case 'host':
      return toPluginError(
        Object.assign(new Error(cause.message), {
          code: cause.code,
          exitCode: cause.exitCode,
          signal: cause.signal,
        })
      );
    case 'message':
      return new Error(cause.message);
  }
}

/** The error the TS assembler would have caught for the same failure. */
function toCause(cause: NativeErrorCause): Error {
  return coerceToError(toThrown(cause));
}
