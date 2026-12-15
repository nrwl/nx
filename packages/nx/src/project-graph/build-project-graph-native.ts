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
  buildProjectGraphNative as buildNative,
  type GraphHookSettled,
  IS_WASM,
  type NativeCreateNodesPrefetch,
  type NativeGraphPlugin,
  type NativePluginWorkerHost,
  nativeExperimentEnabled,
  type NxWorkspaceFilesExternals,
  readNativeSourceMaps,
} from '../native';
import { LOCKFILES } from '../plugins/js/lock-file/lock-file-names';
import { isTypeScriptResolvable } from '../plugins/js/utils/typescript';
import { DelayedSpinner } from '../utils/delayed-spinner';
import { NX_PREFIX } from '../utils/logger';
import { output } from '../utils/output';
import { formatPluginProgressText } from '../utils/plugin-progress-text';
import { ProgressTopics } from '../utils/progress-topics';
import { nxVersion } from '../utils/versions';
import {
  getReadyWorkspaceContext,
  hashWithWorkspaceContext,
} from '../utils/workspace-context';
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
import type { CreateNodesHandoff } from './plugins/create-nodes-handoff';
import {
  NativeIsolatedPlugin,
  toPluginError,
} from './plugins/isolation/native-isolated-plugin';
import type { LoadedNxPlugin } from './plugins/loaded-nx-plugin';
import {
  isNativeCorePlugin,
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
    lockFileHash: string;
    typescriptResolvable: boolean;
    catalogsHash: string;
  };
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

type NativeBuild = Awaited<ReturnType<typeof buildNative>>;
export type NativeGraphState = NonNullable<NativeBuild['state']>;

/** A plugin the Rust build runs: hosted in a worker, or a Rust core plugin. */
export type NativeGraphPluginSource = NativeIsolatedPlugin | LoadedNxPlugin;

export interface NativeGraphPlugins {
  specifiedPlugins: NativeGraphPluginSource[];
  defaultPlugins: NativeGraphPluginSource[];
  /** createNodes calls made while loading plugins, for the build to take. */
  createNodesHandoff?: CreateNodesHandoff;
}

export type NativeGraphOutput = NativeBuild['output'];

export interface NativeGraphBuild {
  projectGraph: ProjectGraph;
  /** Converted from Rust on first read. */
  readonly sourceMaps: ConfigurationSourceMaps;
  /** The source maps and serialized graph, held in Rust. */
  output: NativeGraphOutput;
  rustReferences: NxWorkspaceFilesExternals;
  /** Set only without errors; persist it with `writeCache`. */
  projectFileMapCache: NativeFileMapCache | null;
  /** Set only without errors; where a daemon's next build starts from. */
  state: NativeGraphState | null;
  errors: ProjectGraphErrorTypes[];
}

/**
 * Whether Rust can build the graph from createNodes on: it calls hooks only
 * through the Rust plugin host, so every plugin must be hosted there.
 */
export function canBuildProjectGraphNatively(
  plugins: LoadedNxPlugin[]
): boolean {
  return (
    !IS_WASM &&
    nativeExperimentEnabled() &&
    plugins.every(
      (plugin) =>
        plugin instanceof NativeIsolatedPlugin || isNativeCorePlugin(plugin)
    )
  );
}

/**
 * Builds the project graph in Rust from the loaded plugins: createNodes,
 * merging project configurations, workspace files and assembly. A daemon
 * passes the previous build's `state` and the files changed since.
 */
export async function buildProjectGraphNative(
  plugins: NativeGraphPlugins,
  nxJson: NxJsonConfiguration,
  previous: {
    /** A daemon's previous build, and the files changed since. */
    state?: NativeGraphState;
    changes?: { updatedFiles: Record<string, string>; deletedFiles: string[] };
    /** The file map cache read from disk, when there is no state. */
    fileMapCache?: NativeFileMapCache | null;
  } = {}
): Promise<NativeGraphBuild> {
  if (nxJson.implicitDependencies) {
    output.warn({
      title:
        'Using `implicitDependencies` for global implicit dependencies configuration is no longer supported.',
      bodyLines: [
        'Use "namedInputs" instead. You can run "nx repair" to automatically migrate your configuration.',
        'For more information about the usage of "namedInputs" see https://nx.dev/deprecated/global-implicit-dependencies#global-implicit-dependencies',
      ],
    });
  }

  const context = await getReadyWorkspaceContext(workspaceRoot);
  const ordered = [
    ...plugins.specifiedPlugins.map((plugin) => ({ plugin, isDefault: false })),
    ...plugins.defaultPlugins.map((plugin) => ({ plugin, isDefault: true })),
  ];
  const configFiles = globConfigFiles(context, ordered);
  const nxJsonKey = JSON.stringify(nxJson);
  const handoff = plugins.createNodesHandoff;

  let build: NativeBuild;
  const prefetches: NativeCreateNodesPrefetch[] = [];
  try {
    const nativePlugins = ordered.map(({ plugin, isDefault }, i) => {
      const { host, plugin: graphPlugin } = graphPluginOf(plugin);
      const files = configFiles[i];
      const held =
        isDefault && files
          ? handoff?.take(plugin, files, nxJsonKey)
          : undefined;
      const prefetch =
        !isDefault && files
          ? handoff?.takePrefetch(plugin, files, nxJsonKey)
          : undefined;
      if (prefetch) prefetches.push(prefetch);
      return {
        host,
        prefetch: prefetch ?? null,
        plugin: {
          ...graphPlugin,
          isDefault,
          createNodesFiles: files ?? undefined,
          heldCreateNodes: held,
        } satisfies NativeGraphPlugin,
      };
    });

    const progress = trackGraphHooks(
      nativePlugins.map(({ plugin }) => ({
        name: plugin.name,
        hasCreateNodes: !!plugin.createNodesFiles,
        hasCreateDependencies: plugin.hasCreateDependencies,
        hasCreateMetadata: plugin.hasCreateMetadata,
      }))
    );
    try {
      build = await buildNative(
        await readNativeGraphInput(nxJson),
        context,
        nativePlugins.map(({ host }) => host),
        nativePlugins.map(({ plugin }) => plugin),
        nativePlugins.map(({ prefetch }) => prefetch),
        previous.state ?? null,
        previous.changes ?? null,
        previous.fileMapCache ?? null,
        resolveContinuousExecutors,
        progress.settled
      );
    } finally {
      progress.cleanup();
    }
  } finally {
    handoff?.release();
    // Only a call the build never reached is still held.
    for (const prefetch of prefetches) prefetch.release();
  }

  return toNativeGraphBuild(build);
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
      lockFileHash: await hashWithWorkspaceContext(workspaceRoot, LOCKFILES),
      typescriptResolvable: isTypeScriptResolvable(),
      catalogsHash: hashCatalogDefinitions(),
    },
  };
}

/** A Rust build's result as the graph's callers receive it. */
export function toNativeGraphBuild(build: NativeBuild): NativeGraphBuild {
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
    state: build.state ?? null,
    errors: [
      ...build.configurationErrors.map((error) =>
        toConfigurationError(error, projectGraph)
      ),
      ...build.errors.map(toGraphError),
    ],
  };
}

/** Each plugin's createNodes config files, or `null` without createNodes. */
/** A core plugin runs in Rust, so it has no host. */
function graphPluginOf(plugin: NativeGraphPluginSource): {
  host: NativePluginWorkerHost | null;
  plugin: Omit<NativeGraphPlugin, 'isDefault' | 'createNodesFiles'>;
} {
  if (!isNativeCorePlugin(plugin)) {
    return (plugin as NativeIsolatedPlugin).graphPlugin();
  }
  return {
    host: null,
    plugin: {
      name: plugin.name,
      index: plugin.index,
      hasCreateDependencies: false,
      hasCreateMetadata: false,
    },
  };
}

function globConfigFiles(
  context: Awaited<ReturnType<typeof getReadyWorkspaceContext>>,
  ordered: Array<{ plugin: NativeGraphPluginSource; isDefault: boolean }>
): Array<string[] | null> {
  const files: Array<string[] | null> = ordered.map(() => null);
  // Globbed per set, as `retrieveProjectConfigurations` does.
  for (const isDefault of [false, true]) {
    const withNodes = ordered
      .map((entry, i) => ({ ...entry, i }))
      .filter((entry) => entry.isDefault === isDefault)
      .filter(({ plugin }) => !!plugin.createNodes?.[0]);
    const globbed = context.globPluginFiles(
      withNodes.map(({ plugin }) => ({
        pattern: plugin.createNodes![0],
        include: plugin.include,
        exclude: plugin.exclude,
        name: plugin.name,
        index: plugin.index,
      }))
    );
    withNodes.forEach(({ i }, j) => (files[i] = globbed[j] ?? []));
  }
  return files;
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

/**
 * The spinner and performance measures the TS path reports for plugin
 * hooks, driven by the hooks Rust reports as they settle.
 */
/** A plugin a Rust build runs, and which graph hooks it has. */
export interface GraphHookPlugin {
  name: string;
  hasCreateNodes: boolean;
  hasCreateDependencies: boolean;
  hasCreateMetadata: boolean;
}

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
