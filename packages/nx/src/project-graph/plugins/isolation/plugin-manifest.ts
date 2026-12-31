import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import type { PluginConfiguration } from '../../../config/nx-json';
import type { PluginWorkerLoadResult } from '../../../native';
import { readJsonFile } from '../../../utils/fileutils';
import { logger } from '../../../utils/logger';
import type { LoadResultPayload } from './isolated-plugin';

/**
 * What a plugin entry point declares about itself in the manifest its
 * `package.json` points to with `nx-plugins`, keyed by subpath (`.`,
 * `./plugin`), so Nx can set up its hooks without loading it:
 *
 * ```json
 * { "plugins": { "./plugin": { "name": "@nx/vite/plugin", "hooks": { "createNodes": { "pattern": "**\/vite.config.{js,ts,mjs,mts,cjs,cts}" } } } } }
 * ```
 *
 * A plugin whose hooks depend on its options or the environment declares none.
 */
export interface NxPluginManifestEntry {
  name: string;
  hooks?: {
    /** `standalone` changes nothing here, because createNodes runs first. */
    createNodes?: GraphHookDeclaration & { pattern: string };
    createDependencies?: GraphHookDeclaration;
    createMetadata?: GraphHookDeclaration;
    preTasksExecution?: Record<string, never>;
    postTasksExecution?: Record<string, never>;
  };
}

interface GraphHookDeclaration {
  /**
   * Whether the hook reads nothing that the plugin's earlier hooks left in the
   * worker. Defaults to false. It describes the plugin, unlike the
   * `standalone` in `HookCallOptions`, which describes one call.
   */
  standalone?: boolean;
}

/** The `package.json` field naming a package's plugin manifest. */
export const MANIFEST_FIELD = 'nx-plugins';

/** The manifest `packageJson` points to, relative to the package `root`. */
export function manifestPathOf(
  root: string,
  packageJson: Record<string, unknown>
): string | null {
  const manifest = packageJson[MANIFEST_FIELD];
  return typeof manifest === 'string' ? join(root, manifest) : null;
}

/**
 * The manifest and subpath a bare plugin specifier names. The package root
 * must sit in the workspace or under a `node_modules` directory, which may be
 * above it.
 */
function packageEntryOf(
  moduleName: string,
  pluginPath: string,
  workspaceRoot: string
): { manifest: string | null; subpath: string } | null {
  if (moduleName.startsWith('.') || isAbsolute(moduleName)) return null;
  for (
    let dir = dirname(pluginPath);
    dirname(dir) !== dir;
    dir = dirname(dir)
  ) {
    const packageJson = join(dir, 'package.json');
    if (!existsSync(packageJson)) continue;
    let pkg: Record<string, unknown> | null;
    try {
      pkg = readJsonFile(packageJson);
    } catch {
      return null;
    }
    if (!pkg || typeof pkg !== 'object') return null;
    const name = typeof pkg.name === 'string' ? pkg.name : undefined;
    if (!name || (moduleName !== name && !moduleName.startsWith(`${name}/`))) {
      return null;
    }
    if (
      !dir.split(sep).includes('node_modules') &&
      !isWithin(dir, workspaceRoot)
    ) {
      return null;
    }
    return {
      manifest: manifestPathOf(dir, pkg),
      subpath: `.${moduleName.slice(name.length)}`,
    };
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
):
  | (LoadResultPayload &
      Pick<
        PluginWorkerLoadResult,
        'standaloneDependencies' | 'standaloneMetadata'
      >)
  | null {
  const entry = packageEntryOf(moduleName, pluginPath, workspaceRoot);
  const manifestPath = entry?.manifest;
  if (!manifestPath || !existsSync(manifestPath)) return null;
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
  const hooks = declared.hooks ?? {};
  const config = typeof plugin === 'string' ? undefined : plugin;
  return {
    name: declared.name,
    include: config?.include,
    exclude: config?.exclude,
    createNodesPattern: hooks.createNodes?.pattern,
    hasCreateDependencies: !!hooks.createDependencies,
    hasProcessProjectGraph: false,
    hasCreateMetadata: !!hooks.createMetadata,
    hasPreTasksExecution: !!hooks.preTasksExecution,
    hasPostTasksExecution: !!hooks.postTasksExecution,
    standaloneDependencies: hooks.createDependencies?.standalone === true,
    standaloneMetadata: hooks.createMetadata?.standalone === true,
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
