import { existsSync } from 'fs';
import { join } from 'path';
import { performance } from 'perf_hooks';
import { customDimensions, PERF_SPAN_SAMPLE_RATE } from '../analytics';
import { readNxJson } from '../config/configuration';
import { NxJsonConfiguration } from '../config/nx-json';
import {
  FileMap,
  ProjectGraph,
  ProjectGraphExternalNode,
} from '../config/project-graph';
import { ProjectConfiguration } from '../config/workspace-json-project-json';
import { hashGraphEnv } from '../daemon/client/daemon-environment';
import { hashArray, hashFile, hashObject } from '../hasher/file-hasher';
import { NxWorkspaceFilesExternals } from '../native';
import { LOCKFILES } from '../plugins/js/lock-file/lock-file-names';
import {
  getRootTsConfigPath,
  isTypeScriptResolvable,
} from '../plugins/js/utils/typescript';
import { assertWorkspaceValidity } from '../utils/assert-workspace-validity';
import { getCatalogManager } from '../utils/catalog';
import { DelayedSpinner } from '../utils/delayed-spinner';
import { readJsonFile } from '../utils/fileutils';
import { PackageJson } from '../utils/package-json';
import { formatPluginProgressText } from '../utils/plugin-progress-text';
import { ProgressTopics } from '../utils/progress-topics';
import { hashWithWorkspaceContext } from '../utils/workspace-context';
import { workspaceRoot } from '../utils/workspace-root';
import {
  AggregateProjectGraphError,
  coerceToError,
  CreateMetadataError,
  isAggregateProjectGraphError,
  isWorkspaceValidityError,
  ProcessDependenciesError,
  WorkspaceValidityError,
} from './error-types';
import { FileData } from './file-utils';
import {
  CachedFileData,
  createProjectFileMapCache,
  extractCachedFileData,
  FileMapCache,
  hasNewFileDependencies,
  hasSameFiles,
  shouldRecomputeWholeGraph,
} from './nx-deps-cache';
import {
  CreateDependenciesContext,
  CreateMetadataContext,
  ProjectsMetadata,
} from './plugins';
import type {
  LoadedNxPlugin,
  LoadedNxPluginWith,
} from './plugins/loaded-nx-plugin';
import { releaseSession } from './plugins/create-nodes-handoff';
import {
  ProjectGraphBuilder,
  RawProjectGraphDependency,
} from './project-graph-builder';
import { applyImplicitDependencies } from './utils/implicit-project-dependencies';
import { normalizeProjectNodes } from './utils/normalize-project-nodes';
import type { ConfigurationSourceMaps } from './utils/project-configuration/source-maps';
import { mergeMetadata } from './utils/project-configuration/target-merging';

let storedFileMap: FileMap | null = null;
let storedRustReferences: NxWorkspaceFilesExternals | null = null;

export function getFileMap(): {
  fileMap: FileMap;
  rustReferences: NxWorkspaceFilesExternals | null;
  /** @deprecated always `[]`; kept so cached nx-cloud workers that destructure it don't see `undefined`. */
  allWorkspaceFiles: FileData[];
} {
  if (!!storedFileMap) {
    return {
      fileMap: storedFileMap,
      rustReferences: storedRustReferences,
      allWorkspaceFiles: [],
    };
  } else {
    return {
      fileMap: {
        nonProjectFiles: [],
        projectFileMap: {},
      },
      rustReferences: null,
      allWorkspaceFiles: [],
    };
  }
}

export function hydrateFileMap(
  fileMap: FileMap,
  rustReferences: NxWorkspaceFilesExternals | undefined
): void;
/** @deprecated pass `(fileMap, rustReferences)`. Kept for cached nx-cloud workers still on the 3-arg form. */
export function hydrateFileMap(
  fileMap: FileMap,
  allWorkspaceFiles: FileData[],
  rustReferences: NxWorkspaceFilesExternals
): void;
export function hydrateFileMap(
  fileMap: FileMap,
  rustReferencesOrAllFiles: NxWorkspaceFilesExternals | FileData[] | undefined,
  maybeRustReferences?: NxWorkspaceFilesExternals
): void {
  storedFileMap = fileMap;
  storedRustReferences = Array.isArray(rustReferencesOrAllFiles)
    ? (maybeRustReferences ?? null)
    : (rustReferencesOrAllFiles ?? null);
}

export async function buildProjectGraphUsingProjectFileMap(
  projectRootMap: Record<string, ProjectConfiguration>,
  externalNodes: Record<string, ProjectGraphExternalNode>,
  fileMap: FileMap,
  rustReferences: NxWorkspaceFilesExternals | undefined,
  fileMapCache: FileMapCache | null,
  plugins: LoadedNxPlugin[],
  sourceMap: ConfigurationSourceMaps
): Promise<{
  projectGraph: ProjectGraph;
  projectFileMapCache: FileMapCache;
}> {
  storedFileMap = fileMap;
  storedRustReferences = rustReferences ?? null;

  const projects: Record<string, ProjectConfiguration> = {};
  for (const root in projectRootMap) {
    const project = projectRootMap[root];
    projects[String(project.name)] = project;
  }

  const errors: Array<
    CreateMetadataError | ProcessDependenciesError | WorkspaceValidityError
  > = [];

  const nxJson = readNxJson();
  const projectGraphVersion = '6.0';
  try {
    assertWorkspaceValidity(projects, nxJson);
  } catch (e) {
    if (isWorkspaceValidityError(e)) {
      errors.push(e);
    }
  }
  const packageJsonDeps = readCombinedDeps();
  const rootTsConfig = readRootTsConfig();
  const externalNodesHash = hashExternalNodes(externalNodes);
  const lockFileHash = await hashWithWorkspaceContext(workspaceRoot, LOCKFILES);
  const typescriptResolvable = isTypeScriptResolvable();
  const catalogsHash = hashCatalogDefinitions();
  // What the daemon rebuilds the graph for, besides the files.
  const dependencyInputsHash = hashArray([
    JSON.stringify([projectRootMap, nxJson, rootTsConfig]),
    hashGraphEnv(),
  ]);

  let filesToProcess: FileMap;
  let cachedFileData: CachedFileData;
  let unchangedDependencies: RawProjectGraphDependency[] | undefined;
  const useCacheData =
    fileMapCache &&
    !shouldRecomputeWholeGraph(
      fileMapCache,
      packageJsonDeps,
      projects,
      nxJson,
      rootTsConfig,
      externalNodesHash,
      lockFileHash,
      typescriptResolvable,
      catalogsHash
    );
  if (useCacheData) {
    const fromCache = extractCachedFileData(fileMap, fileMapCache);
    filesToProcess = fromCache.filesToProcess;
    cachedFileData = fromCache.cachedFileData;
    if (
      fileMapCache.dependencyInputsHash === dependencyInputsHash &&
      hasSameFiles(fileMapCache, filesToProcess, cachedFileData)
    ) {
      unchangedDependencies = fileMapCache.dependenciesWithoutFile;
    }
  } else {
    filesToProcess = fileMap;
    cachedFileData = {
      nonProjectFiles: {},
      projectFileMap: {},
    };
  }

  let projectGraph: ProjectGraph;
  let projectFileMapCache: FileMapCache;
  try {
    const context = createContext(
      projects,
      nxJson,
      externalNodes,
      fileMap,
      filesToProcess
    );
    const built = await buildProjectGraphUsingContext(
      externalNodes,
      context,
      cachedFileData,
      unchangedDependencies,
      projectGraphVersion,
      plugins,
      sourceMap
    );
    projectGraph = built.projectGraph;
    // The same object, which tells `writeCache` that there is nothing to write.
    projectFileMapCache =
      unchangedDependencies &&
      fileMapCache &&
      !hasNewFileDependencies(fileMap, cachedFileData)
        ? fileMapCache
        : createProjectFileMapCache(
            nxJson,
            packageJsonDeps,
            fileMap,
            rootTsConfig,
            externalNodesHash,
            lockFileHash,
            typescriptResolvable,
            catalogsHash,
            dependencyInputsHash,
            built.dependenciesWithoutFile
          );
  } catch (e) {
    // we need to include the workspace validity errors in the final error
    if (isAggregateProjectGraphError(e)) {
      errors.push(...e.errors);
      throw new AggregateProjectGraphError(errors, e.partialProjectGraph);
    } else {
      throw e;
    }
  }

  if (errors.length > 0) {
    throw new AggregateProjectGraphError(errors, projectGraph);
  }

  return {
    projectGraph,
    projectFileMapCache,
  };
}

function readCombinedDeps() {
  const installationPackageJsonPath = join(
    workspaceRoot,
    '.nx',
    'installation',
    'package.json'
  );
  const installationPackageJson: Partial<PackageJson> = existsSync(
    installationPackageJsonPath
  )
    ? readJsonFile(installationPackageJsonPath)
    : {};
  const rootPackageJsonPath = join(workspaceRoot, 'package.json');
  const rootPackageJson: Partial<PackageJson> = existsSync(rootPackageJsonPath)
    ? readJsonFile(rootPackageJsonPath)
    : {};
  return {
    ...rootPackageJson.dependencies,
    ...rootPackageJson.devDependencies,
    ...installationPackageJson.dependencies,
    ...installationPackageJson.devDependencies,
  };
}

async function buildProjectGraphUsingContext(
  knownExternalNodes: Record<string, ProjectGraphExternalNode>,
  ctx: CreateDependenciesContext,
  cachedFileData: CachedFileData,
  unchangedDependencies: RawProjectGraphDependency[] | undefined,
  projectGraphVersion: string,
  plugins: LoadedNxPlugin[],
  sourceMap: ConfigurationSourceMaps
): Promise<{
  projectGraph: ProjectGraph;
  dependenciesWithoutFile: RawProjectGraphDependency[];
}> {
  const builder = new ProjectGraphBuilder(null, ctx.fileMap.projectFileMap);
  builder.setVersion(projectGraphVersion);
  for (const node in knownExternalNodes) {
    builder.addExternalNode(knownExternalNodes[node]);
  }

  await normalizeProjectNodes(ctx, builder);
  const initProjectGraph = builder.getUpdatedProjectGraph();

  let updatedGraph;
  let dependenciesWithoutFile: RawProjectGraphDependency[] = [];
  let error: AggregateProjectGraphError | undefined;
  try {
    ({ graph: updatedGraph, dependenciesWithoutFile } =
      await updateProjectGraphWithPlugins(
        ctx,
        initProjectGraph,
        plugins,
        sourceMap,
        cachedFileData,
        unchangedDependencies
      ));
  } catch (e) {
    if (isAggregateProjectGraphError(e)) {
      updatedGraph = e.partialProjectGraph;
      error = e;
    } else {
      throw e;
    }
  }

  const updatedBuilder = new ProjectGraphBuilder(
    updatedGraph,
    ctx.fileMap.projectFileMap
  );
  restoreFileDependencies(ctx.fileMap, cachedFileData);

  applyImplicitDependencies(ctx.projects, updatedBuilder);

  const finalGraph = updatedBuilder.getUpdatedProjectGraph();

  if (!error) {
    return { projectGraph: finalGraph, dependenciesWithoutFile };
  } else {
    throw new AggregateProjectGraphError(error.errors, finalGraph);
  }
}

function restoreFileDependencies(
  fileMap: FileMap,
  cachedFileData: CachedFileData
): void {
  for (const proj of Object.keys(cachedFileData.projectFileMap)) {
    for (const f of fileMap.projectFileMap[proj] || []) {
      const cached = cachedFileData.projectFileMap[proj][f.file];
      if (cached && cached.deps) {
        f.deps = [...cached.deps];
      }
    }
  }
  for (const file of fileMap.nonProjectFiles) {
    const cached = cachedFileData.nonProjectFiles[file.file];
    if (cached?.deps) {
      file.deps = [...cached.deps];
    }
  }
}

/**
 * Whether the plugin's `createDependencies` can be skipped when its inputs did
 * not change. A `createMetadata` can read state that it leaves behind, and
 * without a `createNodes` there is no open session to release.
 */
function canSkipDependencies(plugin: LoadedNxPlugin): boolean {
  return !!plugin.createNodes && !plugin.createMetadata;
}

function createContext(
  projects: Record<string, ProjectConfiguration>,
  nxJson: NxJsonConfiguration,
  externalNodes: Record<string, ProjectGraphExternalNode>,
  fileMap: FileMap,
  filesToProcess: FileMap
): CreateDependenciesContext {
  return {
    nxJsonConfiguration: nxJson,
    projects,
    externalNodes,
    workspaceRoot,
    fileMap,
    filesToProcess,
  };
}

async function updateProjectGraphWithPlugins(
  context: CreateDependenciesContext,
  initProjectGraph: ProjectGraph,
  plugins: LoadedNxPlugin[],
  sourceMap: ConfigurationSourceMaps,
  cachedFileData: CachedFileData,
  unchangedDependencies: RawProjectGraphDependency[] | undefined
): Promise<{
  graph: ProjectGraph;
  dependenciesWithoutFile: RawProjectGraphDependency[];
}> {
  let graph = initProjectGraph;
  const errors: Array<ProcessDependenciesError | CreateMetadataError> = [];

  const builder = new ProjectGraphBuilder(
    graph,
    context.fileMap.projectFileMap,
    context.fileMap.nonProjectFiles
  );

  const createDependencyPlugins: LoadedNxPluginWith<'createDependencies'>[] =
    [];
  for (const plugin of plugins as LoadedNxPluginWith<'createDependencies'>[]) {
    if (!plugin.createDependencies) {
      continue;
    }
    if (unchangedDependencies && canSkipDependencies(plugin)) {
      releaseSession(plugin);
    } else {
      createDependencyPlugins.push(plugin);
    }
  }
  performance.mark('createDependencies:start');

  let spinner: DelayedSpinner;
  const inProgressPlugins = new Set<string>(
    createDependencyPlugins.map((plugin) => plugin.name)
  );

  const getSpinnerText = () =>
    spinner
      ? formatPluginProgressText(
          'Creating project graph dependencies',
          inProgressPlugins
        )
      : '';

  spinner = new DelayedSpinner(getSpinnerText(), {
    progressTopic: ProgressTopics.GraphConstruction,
  });

  // Added once every plugin has answered: adding one to `context.fileMap` would
  // change what a plugin that is sent it later sees.
  const results = await Promise.all(
    createDependencyPlugins.map(async (plugin) => {
      let dependencies: RawProjectGraphDependency[] = [];
      performance.mark(`${plugin.name}:createDependencies - start`);
      try {
        dependencies = await plugin
          .createDependencies({
            ...context,
          })
          .finally(() => {
            inProgressPlugins.delete(plugin.name);
            spinner.setMessage(getSpinnerText());
          });
      } catch (cause) {
        errors.push(
          new ProcessDependenciesError(plugin.name, {
            cause: coerceToError(cause),
          })
        );
      }

      performance.mark(`${plugin.name}:createDependencies - end`);
      performance.measure(`${plugin.name}:createDependencies`, {
        start: `${plugin.name}:createDependencies - start`,
        end: `${plugin.name}:createDependencies - end`,
        detail: {
          track: true,
          ...(customDimensions && {
            [customDimensions.sampleRate]: PERF_SPAN_SAMPLE_RATE,
          }),
        },
      });
      return { plugin, dependencies };
    })
  );
  const dependenciesWithoutFile = [...(unchangedDependencies ?? [])];
  for (const dep of dependenciesWithoutFile) {
    builder.addDependency(dep.source, dep.target, dep.type);
  }
  for (const { plugin, dependencies } of results) {
    try {
      for (const dep of dependencies) {
        if (
          canSkipDependencies(plugin) &&
          !('sourceFile' in dep && dep.sourceFile)
        ) {
          dependenciesWithoutFile.push(dep);
        }
        builder.addDependency(
          dep.source,
          dep.target,
          dep.type,
          'sourceFile' in dep ? dep.sourceFile : undefined
        );
      }
    } catch (cause) {
      errors.push(
        new ProcessDependenciesError(plugin.name, {
          cause: coerceToError(cause),
        })
      );
    }
  }
  if (unchangedDependencies) {
    // The skipped plugins do not add these, and createMetadata reads them.
    restoreFileDependencies(context.fileMap, cachedFileData);
  }
  performance.mark('createDependencies:end');
  performance.measure(
    `createDependencies`,
    `createDependencies:start`,
    `createDependencies:end`
  );
  spinner?.cleanup();

  const graphWithDeps = builder.getUpdatedProjectGraph();

  const { errors: metadataErrors, graph: updatedGraph } =
    await applyProjectMetadata(
      graphWithDeps,
      plugins,
      {
        nxJsonConfiguration: context.nxJsonConfiguration,
        workspaceRoot,
      },
      sourceMap
    );

  errors.push(...metadataErrors);

  if (errors.length > 0) {
    throw new AggregateProjectGraphError(errors, updatedGraph);
  }

  return { graph: updatedGraph, dependenciesWithoutFile };
}

function readRootTsConfig() {
  try {
    const tsConfigPath = getRootTsConfigPath();
    if (tsConfigPath) {
      return readJsonFile(tsConfigPath, { expectComments: true });
    }
  } catch (e) {
    return {};
  }
}

export async function applyProjectMetadata(
  graph: ProjectGraph,
  plugins: LoadedNxPlugin[],
  context: CreateMetadataContext,
  sourceMap: ConfigurationSourceMaps
): Promise<{ graph: ProjectGraph; errors: CreateMetadataError[] }> {
  const results: { metadata: ProjectsMetadata; pluginName: string }[] = [];
  const errors: CreateMetadataError[] = [];

  performance.mark('createMetadata:start');
  let spinner: DelayedSpinner | undefined;
  const createMetadataPlugins = plugins.filter(
    (plugin): plugin is LoadedNxPluginWith<'createMetadata'> =>
      !!plugin.createMetadata
  );

  const inProgressPlugins = new Set<string>(
    createMetadataPlugins.map((p) => p.name)
  );

  const getSpinnerText = () =>
    spinner
      ? formatPluginProgressText('Creating project metadata', inProgressPlugins)
      : '';

  spinner = createMetadataPlugins.length
    ? new DelayedSpinner(getSpinnerText(), {
        progressTopic: ProgressTopics.GraphConstruction,
      })
    : undefined;

  const promises = createMetadataPlugins.map(async (plugin) => {
    performance.mark(`${plugin.name}:createMetadata - start`);
    try {
      const metadata = await plugin.createMetadata(graph, context);
      results.push({ metadata, pluginName: plugin.name });
    } catch (e) {
      errors.push(new CreateMetadataError(coerceToError(e), plugin.name));
    } finally {
      inProgressPlugins.delete(plugin.name);
      spinner?.setMessage(getSpinnerText());
      performance.mark(`${plugin.name}:createMetadata - end`);
      performance.measure(
        `${plugin.name}:createMetadata`,
        `${plugin.name}:createMetadata - start`,
        `${plugin.name}:createMetadata - end`
      );
    }
  });

  await Promise.all(promises);

  spinner?.cleanup();

  for (const { metadata: projectsMetadata, pluginName } of results) {
    for (const project in projectsMetadata) {
      const projectConfiguration: ProjectConfiguration =
        graph.nodes[project]?.data;
      const metadata = projectsMetadata[project].metadata;
      if (projectConfiguration && metadata) {
        projectConfiguration.metadata = mergeMetadata(
          sourceMap[project],
          [null, pluginName],
          'metadata',
          metadata,
          projectConfiguration.metadata
        );
      }
    }
  }

  performance.mark('createMetadata:end');
  performance.measure(
    `createMetadata`,
    `createMetadata:start`,
    `createMetadata:end`
  );

  return { errors, graph };
}

// The daemon rebuilds the graph on every file change, so it skips parsing the
// catalogs while the contents of their files stay the same.
let catalogsHashMemo: { filesKey: string; hash: string } | undefined;

function hashCatalogDefinitions(): string {
  const manager = getCatalogManager(workspaceRoot);
  const filesKey = manager
    ? [
        manager.name,
        ...manager
          .getCatalogDefinitionFilePaths()
          .map((file) => hashFile(join(workspaceRoot, file)) ?? ''),
      ].join(':')
    : '';
  if (catalogsHashMemo?.filesKey !== filesKey) {
    const definitions = manager?.getCatalogDefinitions(workspaceRoot);
    catalogsHashMemo = {
      filesKey,
      hash: hashObject({
        catalog: definitions?.catalog ?? null,
        catalogs: definitions?.catalogs ?? null,
      }),
    };
  }
  return catalogsHashMemo.hash;
}

function hashExternalNodes(
  externalNodes: Record<string, ProjectGraphExternalNode>
): string {
  return hashObject(
    Object.entries(externalNodes).reduce<Record<string, string>>(
      (acc, [name, node]) => {
        acc[name] = node.data.version;
        return acc;
      },
      {}
    )
  );
}
