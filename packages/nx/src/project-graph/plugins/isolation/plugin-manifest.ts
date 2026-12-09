import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { PluginConfiguration } from '../../../config/nx-json';
import { readJsonFile } from '../../../utils/fileutils';
import { logger } from '../../../utils/logger';
import type { LoadResultPayload } from './isolated-plugin';

/**
 * What a plugin entry point declares about itself in its package's
 * `nx-plugin.json`, keyed by subpath (`.`, `./plugin`), so Nx can set up its
 * hooks without loading it:
 *
 * ```json
 * { "plugins": { "./plugin": { "name": "@nx/vite/plugin", "createNodes": "**\/vite.config.{js,ts,mjs,mts,cjs,cts}" } } }
 * ```
 *
 * A plugin whose hooks depend on its options or the environment declares none.
 */
export interface NxPluginManifestEntry {
  name: string;
  /** The createNodes pattern, when the plugin has createNodes. */
  createNodes?: string;
  hooks?: Array<
    | 'createDependencies'
    | 'createMetadata'
    | 'preTasksExecution'
    | 'postTasksExecution'
  >;
  /**
   * Whether `createDependencies` reads state that createNodes left in the
   * worker. Assumed when unset and the plugin has both.
   */
  dependenciesFromCreateNodes?: boolean;
}

export const MANIFEST_FILE = 'nx-plugin.json';

/**
 * The package root and subpath a bare plugin specifier names. The root must sit
 * in the workspace or under a `node_modules` directory, which may be above it.
 */
function packageEntryOf(
  moduleName: string,
  pluginPath: string,
  workspaceRoot: string
): { root: string; subpath: string } | null {
  if (moduleName.startsWith('.') || isAbsolute(moduleName)) return null;
  for (
    let dir = dirname(pluginPath);
    dirname(dir) !== dir;
    dir = dirname(dir)
  ) {
    const packageJson = join(dir, 'package.json');
    if (!existsSync(packageJson)) continue;
    let name: string | undefined;
    try {
      name = readJsonFile<{ name?: string }>(packageJson).name;
    } catch {
      return null;
    }
    if (!name || (moduleName !== name && !moduleName.startsWith(`${name}/`))) {
      return null;
    }
    if (
      !dir.split(sep).includes('node_modules') &&
      !isWithin(dir, workspaceRoot)
    ) {
      return null;
    }
    return { root: dir, subpath: `.${moduleName.slice(name.length)}` };
  }
  return null;
}

function isWithin(path: string, root: string): boolean {
  const rel = relative(root, path);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))
  );
}

/**
 * The hooks and createNodes pattern `plugin` declares, in the shape its worker
 * answers a load with, or `null` when it declares nothing.
 */
export function readDeclaredManifest(
  plugin: PluginConfiguration,
  moduleName: string,
  pluginPath: string,
  workspaceRoot: string
): LoadResultPayload | null {
  const entry = packageEntryOf(moduleName, pluginPath, workspaceRoot);
  if (!entry) return null;
  const manifestPath = join(entry.root, MANIFEST_FILE);
  if (!existsSync(manifestPath)) return null;
  let declared: NxPluginManifestEntry | undefined;
  try {
    declared = readJsonFile<{
      plugins?: Record<string, NxPluginManifestEntry>;
    }>(manifestPath).plugins?.[entry.subpath];
  } catch (e) {
    logger.verbose(`[plugin-manifest] could not read ${manifestPath}: ${e}`);
    return null;
  }
  if (!declared?.name) return null;
  const hooks = new Set(declared.hooks ?? []);
  const config = typeof plugin === 'string' ? undefined : plugin;
  return {
    name: declared.name,
    include: config?.include,
    exclude: config?.exclude,
    createNodesPattern: declared.createNodes,
    hasCreateDependencies: hooks.has('createDependencies'),
    hasProcessProjectGraph: false,
    hasCreateMetadata: hooks.has('createMetadata'),
    hasPreTasksExecution: hooks.has('preTasksExecution'),
    hasPostTasksExecution: hooks.has('postTasksExecution'),
    dependenciesFromCreateNodes: declared.dependenciesFromCreateNodes,
    success: true,
  };
}

/** The hooks a load result registers, for comparing a manifest with a load. */
export function describeHooks(result: LoadResultPayload): string {
  return JSON.stringify([
    result.name,
    result.createNodesPattern ?? null,
    !!result.hasCreateDependencies,
    !!result.hasCreateMetadata,
    !!result.hasPreTasksExecution,
    !!result.hasPostTasksExecution,
  ]);
}
