import type { NxJsonConfiguration } from '../config/nx-json';
import { readNxJson } from '../config/configuration';
import type {
  ProjectGraph,
  ProjectGraphExternalNode,
} from '../config/project-graph';
import type { ProjectConfiguration } from '../config/workspace-json-project-json';
import {
  buildProjectGraphNative as buildNative,
  IS_WASM,
  nativeExperimentEnabled,
  type NxWorkspaceFilesExternals,
} from '../native';
import { LOCKFILES } from '../plugins/js/lock-file/lock-file-names';
import { isTypeScriptResolvable } from '../plugins/js/utils/typescript';
import { output } from '../utils/output';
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
  const build = await buildNative(
    input,
    rustReferences?.projectFiles ?? null,
    rustReferences?.globalFiles ?? null,
    graphPlugins.map(({ host }) => host),
    graphPlugins.map(({ plugin }) => plugin),
    fileMapCache
  );

  for (const [project, key, plugin] of build.sourceMapUpdates) {
    if (sourceMap[project]) {
      sourceMap[project][key] = [null, plugin];
    }
  }

  if (build.errors.length > 0) {
    throw new AggregateProjectGraphError(
      build.errors.map(toGraphError),
      build.projectGraph
    );
  }
  return {
    projectGraph: build.projectGraph,
    projectFileMapCache: build.fileMapCache!,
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
