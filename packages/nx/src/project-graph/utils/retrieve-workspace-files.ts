import { performance } from 'perf_hooks';
import { ProjectConfiguration } from '../../config/workspace-json-project-json';
import {
  NX_ANGULAR_JSON_PLUGIN_NAME,
  shouldMergeAngularProjects,
} from '../../adapter/angular-json';
import { NxJsonConfiguration, readNxJson } from '../../config/nx-json';
import {
  ConfigurationResult,
  createProjectConfigurationsWithPlugins,
} from './project-configuration-utils';
import { CreateNodesHandoff } from '../plugins/create-nodes-handoff';
import type {
  LoadedNxPlugin,
  LoadedNxPluginWith,
} from '../plugins/loaded-nx-plugin';
import type { PluginGlobs } from '../../native-bindings';
import type { HookCallOptions } from '../plugins/isolation/plugin-lifecycle-manager';
import {
  getNxWorkspaceFilesFromContext,
  globPluginFilesWithWorkspaceContext,
} from '../../utils/workspace-context';
import { join } from 'path';
import {
  getOnlyDefaultPlugins,
  getPluginsSeparated,
  offerDefaultPluginsCreateNodes,
  SeparatedPlugins,
} from '../plugins/get-plugins';

/**
 * Walks the workspace directory to create the `projectFileMap` and `ProjectConfigurations`
 * @throws
 * @param workspaceRoot
 * @param nxJson
 */
export async function retrieveWorkspaceFiles(
  workspaceRoot: string,
  projectRootMap: Record<string, string>
) {
  performance.mark('native-file-deps:start');
  performance.mark('native-file-deps:end');
  performance.measure(
    'native-file-deps',
    'native-file-deps:start',
    'native-file-deps:end'
  );

  performance.mark('get-workspace-files:start');

  const { projectFileMap, globalFiles, externalReferences } =
    await getNxWorkspaceFilesFromContext(workspaceRoot, projectRootMap);
  performance.mark('get-workspace-files:end');
  performance.measure(
    'get-workspace-files',
    'get-workspace-files:start',
    'get-workspace-files:end'
  );

  return {
    fileMap: {
      projectFileMap,
      nonProjectFiles: globalFiles,
    },
    rustReferences: externalReferences,
  };
}

/**
 * Walk through the workspace and return `ProjectConfigurations`. Only use this if the projectFileMap is not needed.
 *
 * Accepts separated plugin sets so that target defaults can be applied
 * between specified and default plugin processing phases.
 */
export async function retrieveProjectConfigurations(
  separatedPlugins: SeparatedPlugins,
  workspaceRoot: string,
  nxJson: NxJsonConfiguration,
  hookOptions?: HookCallOptions
): Promise<ConfigurationResult> {
  const specifiedWithCreateNodes =
    separatedPlugins.specifiedPlugins.filter(hasCreateNodes);
  const defaultWithCreateNodes =
    separatedPlugins.defaultPlugins.filter(hasCreateNodes);

  const [specifiedPluginFiles, defaultPluginFiles] = await Promise.all([
    globPluginFiles(workspaceRoot, specifiedWithCreateNodes),
    globPluginFiles(workspaceRoot, defaultWithCreateNodes),
  ]);

  const handoff = separatedPlugins.defaultPluginsCreateNodes;
  try {
    return await createProjectConfigurationsWithPlugins(
      workspaceRoot,
      nxJson,
      {
        specifiedPluginFiles: specifiedPluginFiles ?? [],
        defaultPluginFiles: defaultPluginFiles ?? [],
      },
      {
        specifiedPlugins: specifiedWithCreateNodes,
        defaultPlugins: defaultWithCreateNodes,
      },
      {
        standalone: hookOptions?.standalone,
        // A standalone run is not a graph build, so it takes no sessions.
        takeFrom: hookOptions?.standalone ? undefined : handoff,
      }
    );
  } finally {
    handoff?.release();
  }
}

export async function retrieveProjectConfigurationsWithAngularProjects(
  workspaceRoot: string,
  nxJson: NxJsonConfiguration
): Promise<ConfigurationResult> {
  const pluginsToLoad = [...(nxJson?.plugins ?? [])];

  if (
    shouldMergeAngularProjects(workspaceRoot, true) &&
    !pluginsToLoad.some(
      (p) =>
        p === NX_ANGULAR_JSON_PLUGIN_NAME ||
        (typeof p === 'object' && p.plugin === NX_ANGULAR_JSON_PLUGIN_NAME)
    )
  ) {
    pluginsToLoad.push(join(__dirname, '../../adapter/angular-json'));
  }

  const separatedPlugins = await getPluginsSeparated(
    { ...nxJson, plugins: pluginsToLoad },
    workspaceRoot
  );

  // No graph build follows, so createNodes must not leave a session open.
  return retrieveProjectConfigurations(
    separatedPlugins,
    workspaceRoot,
    nxJson,
    { standalone: true }
  );
}

export async function retrieveProjectConfigurationPaths(
  root: string,
  plugins: Array<PluginWithCreateNodes>
): Promise<string[]> {
  const pluginConfigFiles = await globPluginFiles(root, plugins);
  return pluginConfigFiles.flat();
}

const projectsWithoutPluginCache = new Map<
  string,
  Record<string, ProjectConfiguration>
>();

// TODO: This function is called way too often, it should be optimized without this cache
/**
 * @param holdForGraphBuild The caller is loading plugins, which a graph build
 *   may follow. The default plugins' createNodes calls are offered to it as
 *   its own, sessions included, instead of the build running them again.
 */
export async function retrieveProjectConfigurationsWithoutPluginInference(
  root: string,
  { holdForGraphBuild = false }: { holdForGraphBuild?: boolean } = {}
): Promise<Record<string, ProjectConfiguration>> {
  const nxJson = readNxJson(root);
  const defaultPlugins = await getOnlyDefaultPlugins(); // only load default plugins
  const pluginsWithCreateNodes = defaultPlugins.filter(hasCreateNodes);
  const cacheKey =
    root + ',' + JSON.stringify(pluginsWithCreateNodes.map(toPluginGlobs));

  const cached = projectsWithoutPluginCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const projectFiles = await globPluginFiles(root, pluginsWithCreateNodes);
  const handoff = holdForGraphBuild ? new CreateNodesHandoff() : undefined;
  let projects: Record<string, ProjectConfiguration>;
  try {
    ({ projects } = await createProjectConfigurationsWithPlugins(
      root,
      nxJson,
      {
        specifiedPluginFiles: [],
        defaultPluginFiles: projectFiles,
      },
      {
        specifiedPlugins: [],
        defaultPlugins: pluginsWithCreateNodes,
      },
      handoff ? { holdFor: handoff } : { standalone: true }
    ));
  } catch (e) {
    handoff?.release();
    throw e;
  }
  if (handoff) {
    offerDefaultPluginsCreateNodes(handoff);
  }

  projectsWithoutPluginCache.set(cacheKey, projects);

  return projects;
}

/**
 * Clears the cache backing `retrieveProjectConfigurationsWithoutPluginInference`,
 * so a long-lived daemon picks up projects (e.g. a new local plugin) added
 * after the first snapshot instead of serving it forever.
 */
export function clearProjectsWithoutPluginInferenceCache(): void {
  projectsWithoutPluginCache.clear();
}

async function globPluginFiles(
  root: string,
  plugins: Array<PluginWithCreateNodes>
): Promise<string[][]> {
  return (
    (await globPluginFilesWithWorkspaceContext(
      root,
      plugins.map(toPluginGlobs)
    )) ?? []
  );
}

function toPluginGlobs(plugin: PluginWithCreateNodes): PluginGlobs {
  return {
    pattern: plugin.createNodes[0],
    include: plugin.include,
    exclude: plugin.exclude,
    name: plugin.name,
    index: plugin.index,
  };
}

type PluginWithCreateNodes = LoadedNxPluginWith<'createNodes'>;

function hasCreateNodes(
  plugin: LoadedNxPlugin
): plugin is PluginWithCreateNodes {
  return !!plugin.createNodes;
}
