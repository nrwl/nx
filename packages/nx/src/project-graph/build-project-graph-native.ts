import type { NxJsonConfiguration } from '../config/nx-json';
import { readNxJson } from '../config/configuration';
import type {
  ProjectGraph,
  ProjectGraphExternalNode,
} from '../config/project-graph';
import type { ProjectConfiguration } from '../config/workspace-json-project-json';
import { performance } from 'perf_hooks';
import { customDimensions, PERF_SPAN_SAMPLE_RATE } from '../analytics';
import {
  buildProjectGraphNative as buildNative,
  type GraphHookSettled,
  IS_WASM,
  type NativeGraphPlugin,
  nativeExperimentEnabled,
  type NxWorkspaceFilesExternals,
} from '../native';
import { LOCKFILES } from '../plugins/js/lock-file/lock-file-names';
import { isTypeScriptResolvable } from '../plugins/js/utils/typescript';
import { DelayedSpinner } from '../utils/delayed-spinner';
import { output } from '../utils/output';
import { formatPluginProgressText } from '../utils/plugin-progress-text';
import { ProgressTopics } from '../utils/progress-topics';
import { nxVersion } from '../utils/versions';
import { hashWithWorkspaceContext } from '../utils/workspace-context';
import { workspaceRoot } from '../utils/workspace-root';
import {
  hashCatalogDefinitions,
  hydrateFileMapReferences,
  readCombinedDeps,
  readRootTsConfig,
} from './build-project-graph';
import {
  AggregateProjectGraphError,
  coerceToError,
  CreateMetadataError,
  ProcessDependenciesError,
  WorkspaceValidityError,
} from './error-types';
import type { NativeFileMapCache } from './nx-deps-cache';
import {
  NativeIsolatedPlugin,
  toPluginError,
} from './plugins/isolation/native-isolated-plugin';
import type { LoadedNxPlugin } from './plugins/loaded-nx-plugin';
import type { ConfigurationSourceMaps } from './utils/project-configuration/source-maps';

export interface NativeProjectGraphBuildInput {
  projectRootMap: Record<string, ProjectConfiguration>;
  externalNodes: Record<string, ProjectGraphExternalNode>;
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

/**
 * Whether the Rust assembler can build the graph: it calls hooks only
 * through the Rust plugin host, so every plugin must be hosted there.
 */
export function canBuildProjectGraphNatively(
  plugins: LoadedNxPlugin[],
  projectRootMap: Record<string, ProjectConfiguration>
): plugins is NativeIsolatedPlugin[] {
  if (IS_WASM || !nativeExperimentEnabled()) {
    return false;
  }
  if (!plugins.every((plugin) => plugin instanceof NativeIsolatedPlugin)) {
    return false;
  }
  // Rust reads implicitDependencies as an array; the TS check reports the rest.
  return Object.values(projectRootMap).every(
    (project) =>
      !project.implicitDependencies ||
      Array.isArray(project.implicitDependencies)
  );
}

/**
 * `buildProjectGraphUsingProjectFileMap` run by the Rust assembler, which
 * reads the workspace files behind `rustReferences` where they already are.
 * Its file map cache is a Rust handle; persist it with `writeCache`.
 */
export async function buildProjectGraphNative(
  projectRootMap: Record<string, ProjectConfiguration>,
  externalNodes: Record<string, ProjectGraphExternalNode>,
  rustReferences: NxWorkspaceFilesExternals | null,
  fileMapCache: NativeFileMapCache | null,
  plugins: NativeIsolatedPlugin[],
  sourceMap: ConfigurationSourceMaps
): Promise<{
  projectGraph: ProjectGraph;
  projectFileMapCache: NativeFileMapCache;
}> {
  hydrateFileMapReferences(rustReferences);

  const nxJson = readNxJson();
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

  const input: NativeProjectGraphBuildInput = {
    projectRootMap,
    externalNodes,
    nxJson,
    workspaceRoot,
    cacheInputs: {
      nxVersion,
      packageJsonDeps: readCombinedDeps(),
      pathMappings: readRootTsConfig()?.compilerOptions?.paths || {},
      lockFileHash: await hashWithWorkspaceContext(workspaceRoot, LOCKFILES),
      typescriptResolvable: isTypeScriptResolvable(),
      catalogsHash: hashCatalogDefinitions(),
    },
  };
  const graphPlugins = plugins.map((plugin) => plugin.graphPlugin());
  const progress = trackGraphHooks(graphPlugins.map(({ plugin }) => plugin));
  let build: Awaited<ReturnType<typeof buildNative>>;
  try {
    build = await buildNative(
      input,
      rustReferences?.projectFiles ?? null,
      rustReferences?.globalFiles ?? null,
      graphPlugins.map(({ host }) => host),
      graphPlugins.map(({ plugin }) => plugin),
      fileMapCache,
      progress.settled
    );
  } finally {
    progress.cleanup();
  }

  const projectGraph: ProjectGraph = {
    ...build.projectGraph,
    externalNodes: { ...externalNodes },
  };
  for (const [project, key, plugin] of build.sourceMapUpdates) {
    if (sourceMap[project]) {
      sourceMap[project][key] = [null, plugin];
    }
  }

  if (build.errors.length > 0) {
    throw new AggregateProjectGraphError(
      build.errors.map(toGraphError),
      projectGraph
    );
  }
  return {
    projectGraph,
    projectFileMapCache: build.fileMapCache!,
  };
}

/**
 * The spinner and performance measures the TS assembler reports for its
 * plugin hooks, driven by the hooks Rust reports as they settle.
 */
function trackGraphHooks(plugins: NativeGraphPlugin[]) {
  type Hook = 'createDependencies' | 'createMetadata';
  // Counted, since nx.json may configure one plugin more than once.
  const pending: Record<Hook, Map<string, number>> = {
    createDependencies: new Map(),
    createMetadata: new Map(),
  };
  for (const plugin of plugins) {
    for (const [hook, has] of [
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
  const progressText = (hook: Hook) =>
    formatPluginProgressText(titles[hook], new Set(pending[hook].keys()));
  const titles: Record<Hook, string> = {
    createDependencies: 'Creating project graph dependencies',
    createMetadata: 'Creating project metadata',
  };
  let open: Hook | undefined;
  let spinner: DelayedSpinner | undefined;

  const start = (hook: Hook) => {
    open = hook;
    performance.mark(`${hook}:start`);
    // The TS assembler shows no metadata spinner without metadata hooks.
    if (hook === 'createDependencies' || pending[hook].size) {
      spinner = new DelayedSpinner(progressText(hook), {
        progressTopic: ProgressTopics.GraphConstruction,
      });
    }
  };
  const finish = (hook: Hook) => {
    open = undefined;
    spinner?.cleanup();
    spinner = undefined;
    performance.mark(`${hook}:end`);
    performance.measure(hook, `${hook}:start`, `${hook}:end`);
  };
  const settle = (hook: Hook) => {
    if (pending[hook].size) {
      return;
    }
    finish(hook);
    if (hook === 'createDependencies') {
      start('createMetadata');
      settle('createMetadata');
    }
  };

  start('createDependencies');
  settle('createDependencies');

  return {
    settled({ hook, plugin, durationMs }: GraphHookSettled) {
      const end = performance.now();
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
      const settledHook = hook as Hook;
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

/** The error the TS assembler would have caught for the same failure. */
function toCause(cause: NativeErrorCause): Error {
  switch (cause.kind) {
    case 'thrown':
      return coerceToError(cause.value);
    case 'host':
      return coerceToError(
        toPluginError(
          Object.assign(new Error(cause.message), {
            code: cause.code,
            exitCode: cause.exitCode,
            signal: cause.signal,
          })
        )
      );
    case 'message':
      return new Error(cause.message);
  }
}
