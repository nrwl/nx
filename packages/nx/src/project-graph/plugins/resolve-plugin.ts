import * as path from 'node:path';
import { existsSync } from 'node:fs';
import { resolve as resolveExports } from 'resolve.exports';

import { getRootTsConfigResolveExportsConditions } from '../../plugins/js/utils/typescript';
import { readJsonFile } from '../../utils/fileutils';
import { logger } from '../../utils/logger';
import { workspaceRoot } from '../../utils/workspace-root';
import {
  createLocalPluginLookup,
  findNxProjectForImportPath,
  LocalPluginLookup,
} from './local-plugin-project';

import type { ProjectConfiguration } from '../../config/workspace-json-project-json';

type LocalPluginMatch = {
  path: string;
  projectConfig: ProjectConfiguration;
  // Set only when a tsconfig `paths` entry maps the import to an existing
  // file with an extension. Directory and extensionless mappings are left
  // for the downstream `main`/exports-condition flow to resolve, since they
  // require full module resolution to load.
  resolvedFile?: string;
};

const TS_SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.cts', '.mts']);

let projectsWithoutInference: Record<string, ProjectConfiguration> | undefined;
let localPluginLookups = new WeakMap<
  Record<string, ProjectConfiguration>,
  LocalPluginLookup
>();
let projectsWithoutInferencePromise: Promise<
  Record<string, ProjectConfiguration>
> | null = null;

export async function resolveNxPlugin(
  moduleName: string,
  root: string,
  paths: string[]
) {
  if (needsWorkspaceProjects(moduleName, root, paths)) {
    // Lazy: retrieve-workspace-files reaches the daemon client through
    // workspace-context, and only this local-plugin fallback needs it.
    const { retrieveProjectConfigurationsWithoutPluginInference } =
      require('../utils/retrieve-workspace-files') as typeof import('../utils/retrieve-workspace-files');
    projectsWithoutInferencePromise ??=
      retrieveProjectConfigurationsWithoutPluginInference(root, {
        holdForGraphBuild: true,
      });
    projectsWithoutInference ??= await projectsWithoutInferencePromise;
  }

  const { pluginPath, name, shouldRegisterTSTranspiler } = getPluginPathAndName(
    moduleName,
    paths,
    projectsWithoutInference,
    root
  );
  return { pluginPath, name, shouldRegisterTSTranspiler };
}

/** `resolveNxPlugin`, with the projects that locate local plugins given. */
export function resolveNxPluginFromProjects(
  moduleName: string,
  root: string,
  paths: string[],
  projects: Record<string, ProjectConfiguration>
) {
  return getPluginPathAndName(
    moduleName,
    paths,
    needsWorkspaceProjects(moduleName, root, paths) ? projects : undefined,
    root
  );
}

/**
 * Whether resolving the plugin needs the workspace's projects: Node cannot
 * resolve it, or resolves it to a workspace-internal path (a symlinked
 * workspace package whose source-first lookup should win over the symlinked
 * dist). Default plugins are absolute paths into `nx` itself, never local.
 */
export function needsWorkspaceProjects(
  moduleName: string,
  root: string,
  paths: string[]
): boolean {
  if (path.isAbsolute(moduleName)) {
    return false;
  }
  let resolvedFromNode: string | undefined;
  try {
    resolvedFromNode = require.resolve(moduleName, { paths });
  } catch {}
  return (
    !resolvedFromNode || isWorkspaceLocalResolution(resolvedFromNode, root)
  );
}

/**
 * Distinguishes a symlinked workspace package (where `require.resolve`
 * follows the package-manager symlink into the workspace source tree) from
 * a truly-installed dependency under `node_modules/`. The former needs the
 * source-first lookup to bypass the dist that Node would otherwise return.
 */
function isWorkspaceLocalResolution(
  resolvedPath: string,
  root: string
): boolean {
  const normalizedRoot = path.normalize(root);
  const normalizedPath = path.normalize(resolvedPath);
  return (
    normalizedPath.startsWith(normalizedRoot + path.sep) &&
    !normalizedPath.includes(path.sep + 'node_modules' + path.sep)
  );
}

function isPackageResolutionError(e: unknown): boolean {
  const code = (e as { code?: string }).code;
  return (
    code === 'MODULE_NOT_FOUND' || code === 'ERR_PACKAGE_PATH_NOT_EXPORTED'
  );
}

function readPluginMainFromProjectConfiguration(
  plugin: ProjectConfiguration
): string | null {
  const { main } =
    Object.values(plugin.targets ?? {}).find(
      (x) =>
        x.executor !== undefined &&
        [
          '@nx/js:tsc',
          '@nrwl/js:tsc',
          '@nx/js:swc',
          '@nrwl/js:swc',
          '@nx/node:package',
          '@nrwl/node:package',
        ].includes(x.executor)
    )?.options ||
    plugin.targets?.build?.options ||
    {};
  return main;
}

export function resolveLocalNxPlugin(
  importPath: string,
  projects: Record<string, ProjectConfiguration>,
  root = workspaceRoot
): LocalPluginMatch | null {
  return lookupLocalPlugin(importPath, projects, root);
}

export function getPluginPathAndName(
  moduleName: string,
  paths: string[],
  projects: Record<string, ProjectConfiguration> | undefined,
  root: string
) {
  let pluginPath: string | null | undefined;

  // Resolve local workspace plugins from source first so the workspace's
  // `customConditions`/`development` exports condition wins over the built
  // `dist` artifact that Node's resolver would otherwise pick up via the
  // `default` condition (Node ignores TypeScript custom conditions). Skipped
  // when `projects` weren't loaded — the caller already determined that the
  // import isn't a workspace package.
  const localPlugin = projects
    ? resolveLocalNxPlugin(moduleName, projects, root)
    : null;
  if (localPlugin) {
    pluginPath = tryResolveLocalPluginFromSource(moduleName, localPlugin, root);
    if (!pluginPath && getSubpathOfLocalPackage(moduleName, localPlugin)) {
      throwUnresolvableLocalPluginError(moduleName, localPlugin, root);
    }
  }

  if (!pluginPath) {
    try {
      pluginPath = require.resolve(moduleName, { paths });
    } catch (e) {
      if (localPlugin && isPackageResolutionError(e)) {
        throwUnresolvableLocalPluginError(moduleName, localPlugin, root);
      }
      if (
        !(
          typeof e === 'object' &&
          e !== null &&
          'code' in e &&
          e.code === 'MODULE_NOT_FOUND'
        )
      ) {
        throw e;
      }
      if (localPlugin) {
        throwUnresolvableLocalPluginError(moduleName, localPlugin, root);
      }
      logger.error(`Plugin listed in \`nx.json\` not found: ${moduleName}`);
      throw e;
    }
  }

  const ext = path.extname(pluginPath);
  // Directory paths fall through to Node's `package.json` `main` resolution
  // which may land on a TS file; only opt out of TS transpiler registration
  // when the resolved path is unambiguously JS.
  const shouldRegisterTSTranspiler =
    ext === '' || TS_SOURCE_EXTENSIONS.has(ext);

  const packageJsonPath = path.join(pluginPath, 'package.json');
  const { name } =
    !['.ts', '.js'].some((x) => path.extname(moduleName) === x) && // Not trying to point to a ts or js file
    existsSync(packageJsonPath) // plugin has a package.json
      ? readJsonFile(packageJsonPath) // read name from package.json
      : { name: moduleName };
  return { pluginPath, name, shouldRegisterTSTranspiler };
}

function getSubpathOfLocalPackage(
  moduleName: string,
  plugin: LocalPluginMatch
): string | null {
  const packageName = plugin.projectConfig.metadata?.js?.packageName;
  if (!packageName || !moduleName.startsWith(packageName + '/')) {
    return null;
  }
  return '.' + moduleName.slice(packageName.length);
}

function tryResolveLocalPluginFromSource(
  moduleName: string,
  plugin: LocalPluginMatch,
  root: string
): string | null {
  if (plugin.resolvedFile) {
    return plugin.resolvedFile;
  }

  const subpath = getSubpathOfLocalPackage(moduleName, plugin);
  if (subpath) {
    return resolveSubpathFromExports(
      plugin.projectConfig,
      plugin.path,
      subpath,
      root
    );
  }

  const main = readPluginMainFromProjectConfiguration(plugin.projectConfig);
  return main ? path.join(root, main) : null;
}

function throwUnresolvableLocalPluginError(
  moduleName: string,
  plugin: LocalPluginMatch,
  root: string
): never {
  const subpath = getSubpathOfLocalPackage(moduleName, plugin);
  const packageName = plugin.projectConfig.metadata?.js?.packageName;
  if (subpath) {
    throw new Error(
      `Unable to resolve local plugin "${moduleName}". The import targets ` +
        `the subpath "${subpath}" of the local package "${packageName}", but ` +
        `the package's "exports" map has no resolvable entry for "${subpath}", ` +
        `or none of the matched paths exist on disk. Check the "exports" field ` +
        `in "${path.relative(root, path.join(plugin.path, 'package.json'))}" ` +
        `and ensure the source file referenced by "${subpath}" exists.`
    );
  }

  throw new Error(
    `Unable to resolve local plugin "${moduleName}". The local package ` +
      `"${packageName ?? moduleName}" does not declare a build target with ` +
      `a "main" source path, and Node could not resolve it either.`
  );
}

function resolveSubpathFromExports(
  projectConfig: ProjectConfiguration,
  projectPath: string,
  subpath: string,
  root: string
): string | null {
  const packageExports = projectConfig.metadata?.js?.packageExports;
  if (!packageExports) {
    return null;
  }

  const pkg = {
    name: projectConfig.metadata!.js!.packageName,
    exports: packageExports,
  };

  try {
    const matches = resolveExports(pkg, subpath, {
      conditions: getRootTsConfigResolveExportsConditions(root),
    });
    if (!matches || !matches.length) {
      return null;
    }

    for (const match of matches) {
      const candidate = path.join(projectPath, match);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
  } catch (e) {
    logger.verbose(
      `Failed to resolve subpath "${subpath}" of local plugin via package.json exports`,
      e
    );
  }

  return null;
}

function lookupLocalPlugin(
  importPath: string,
  projects: Record<string, ProjectConfiguration>,
  root = workspaceRoot
): LocalPluginMatch | null {
  let localPluginLookup = localPluginLookups.get(projects);
  if (!localPluginLookup) {
    localPluginLookup = createLocalPluginLookup(projects, root);
    localPluginLookups.set(projects, localPluginLookup);
  }
  const match = findNxProjectForImportPath(
    importPath,
    projects,
    localPluginLookup,
    root
  );
  if (!match) {
    return null;
  }

  let resolvedFile: string | undefined;
  if (match.tsPathFile) {
    const candidate = path.join(root, match.tsPathFile);
    if (path.extname(candidate) && existsSync(candidate)) {
      resolvedFile = candidate;
    }
  }

  return {
    path: path.join(root, match.projectConfig.root),
    projectConfig: match.projectConfig,
    resolvedFile,
  };
}

/**
 * Drops the cached workspace-layout snapshot local-plugin resolution relies on
 * (project configs, tsconfig paths, package entry points). Kept for the life
 * of the process, it goes stale when a new local plugin is added — the plugin
 * then resolves to the workspace root (a directory) and fails to import.
 */
export function resetResolvePluginCache(): void {
  projectsWithoutInference = undefined;
  projectsWithoutInferencePromise = null;
  localPluginLookups = new WeakMap();
  const { clearProjectsWithoutPluginInferenceCache } =
    require('../utils/retrieve-workspace-files') as typeof import('../utils/retrieve-workspace-files');
  clearProjectsWithoutPluginInferenceCache();
}
