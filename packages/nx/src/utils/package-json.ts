import { exec, execSync } from 'child_process';
import { promisify } from 'util';
import { existsSync, writeFileSync } from 'fs';
import Module, { createRequire } from 'node:module';
import { dirname, join, resolve } from 'path';

const execAsync = promisify(exec);
import which from 'which';
import { NxJsonConfiguration } from '../config/nx-json';
import {
  ProjectConfiguration,
  ProjectMetadata,
  TargetConfiguration,
} from '../config/workspace-json-project-json';
import type { Tree } from '../generators/tree';
import { readJson } from '../generators/utils/json';
import { getCatalogManager } from './catalog';
import { readJsonFile } from './fileutils';
import { hasNxJsPlugin } from './has-nx-js-plugin';
import { isContainedRelativePath } from './path';
import { getNxRequirePaths } from './installation-directory';
import {
  createTempNpmDirectory,
  detectPackageManager,
  getPackageManagerCommand,
  getPackageManagerVersion,
  PackageManager,
  PackageManagerCommands,
} from './package-manager';
import { workspaceRoot } from './workspace-root';

export interface NxProjectPackageJsonConfiguration extends Partial<ProjectConfiguration> {
  includedScripts?: string[];
}

export type ArrayPackageGroup = { package: string; version: string }[];
export type MixedPackageGroup =
  | (string | { package: string; version: string })[]
  | Record<string, string>;
export type PackageGroup = MixedPackageGroup | ArrayPackageGroup;

export type PackageJsonDependencySection =
  | 'dependencies'
  | 'devDependencies'
  | 'peerDependencies'
  | 'optionalDependencies';

export interface NxMigrationsConfiguration {
  migrations?: string;
  packageGroup?: PackageGroup;
  /** Signals the package supports `nx migrate --include`. */
  supportsOptionalMigrations?: boolean;
}

type PackageOverride = { [key: string]: string | PackageOverride };

export interface PackageJson {
  // Generic Package.Json Configuration
  name: string;
  version: string;
  license?: string;
  private?: boolean;
  scripts?: Record<string, string>;
  type?: 'module' | 'commonjs';
  main?: string;
  types?: string;
  // interchangeable with `types`: https://www.typescriptlang.org/docs/handbook/declaration-files/publishing.html#including-declarations-in-your-npm-package
  typings?: string;
  module?: string;
  exports?:
    | string
    | Record<
        string,
        | string
        | {
            types?: string;
            require?: string;
            import?: string;
            development?: string;
            default?: string;
          }
      >;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
  peerDependenciesMeta?: Record<string, { optional: boolean }>;
  resolutions?: Record<string, string>;
  pnpm?: {
    overrides?: PackageOverride;
    onlyBuiltDependencies?: string[];
    neverBuiltDependencies?: string[];
    allowBuilds?: Record<string, boolean>;
    supportedArchitectures?: {
      os?: string[];
      cpu?: string[];
      libc?: string[];
    };
    ignoredOptionalDependencies?: string[];
    packageExtensions?: Record<string, unknown>;
    patchedDependencies?: Record<string, string>;
  };
  overrides?: PackageOverride;
  // npm install-script allowlist (npm 11.16+). Keys are `name`, `name@version`,
  // or git specs; `true` approves, `false` denies.
  allowScripts?: Record<string, boolean>;
  // Bun install-script allowlist; when set it replaces Bun's default list.
  trustedDependencies?: string[];
  // Bun patches, `name@version` -> patch file path.
  patchedDependencies?: Record<string, string>;
  bin?: Record<string, string> | string;
  workspaces?:
    | string[]
    | {
        packages: string[];
      };
  publishConfig?: Record<string, string>;
  files?: string[];

  // Nx Project Configuration
  nx?: NxProjectPackageJsonConfiguration;

  // Nx Plugin Configuration
  generators?: string;
  schematics?: string;
  builders?: string;
  executors?: string;
  'nx-migrations'?: string | NxMigrationsConfiguration;
  'ng-update'?: string | NxMigrationsConfiguration;
  packageManager?: string;
  description?: string;
  keywords?: string[];
}

export interface NxPackageJson extends PackageJson {
  'nx-migrations'?: {
    migrations?: string;
    packageGroup?: (string | { package: string; version: string })[];
    supportsOptionalMigrations?: boolean;
  };
}

export function normalizePackageGroup(
  packageGroup: PackageGroup
): ArrayPackageGroup {
  return Array.isArray(packageGroup)
    ? packageGroup.map((x) =>
        typeof x === 'string' ? { package: x, version: '*' } : x
      )
    : Object.entries(packageGroup).map(([pkg, version]) => ({
        package: pkg,
        version,
      }));
}

export function readNxMigrateConfig(
  json: Partial<PackageJson>
): NxMigrationsConfiguration & { packageGroup?: ArrayPackageGroup } {
  // Registry fetching uses this value to build a temporary extraction path.
  // Reject unsupported absolute paths and escaping parent traversal before extraction.
  const assertContained = (migrations: string): string => {
    if (!isContainedRelativePath(migrations)) {
      throw new Error(
        `Invalid migrations path "${migrations}" in package "${json.name ?? 'unknown'}@${
          json.version ?? 'unknown'
        }": migration paths must not be absolute or escape their base directory through parent traversal.`
      );
    }
    return migrations;
  };

  const parseNxMigrationsConfig = (
    fromJson?: string | NxMigrationsConfiguration
  ): NxMigrationsConfiguration & { packageGroup?: ArrayPackageGroup } => {
    if (!fromJson) {
      return {};
    }
    if (typeof fromJson === 'string') {
      return { migrations: assertContained(fromJson), packageGroup: [] };
    }

    return {
      ...(fromJson.migrations
        ? { migrations: assertContained(fromJson.migrations) }
        : {}),
      ...(fromJson.packageGroup
        ? { packageGroup: normalizePackageGroup(fromJson.packageGroup) }
        : {}),
      ...(fromJson.supportsOptionalMigrations
        ? { supportsOptionalMigrations: true }
        : {}),
    };
  };

  return {
    ...parseNxMigrationsConfig(json['ng-update']),
    ...parseNxMigrationsConfig(json['nx-migrations']),
    // In case there's a `migrations` field in `package.json`
    ...parseNxMigrationsConfig(json as any),
  };
}

export function buildTargetFromScript(
  script: string,
  scripts: Record<string, string> = {},
  packageManagerCommand: PackageManagerCommands
): TargetConfiguration {
  return {
    executor: 'nx:run-script',
    options: {
      script,
    },
    metadata: {
      scriptContent: scripts[script],
      runCommand: packageManagerCommand.run(script),
    },
  };
}

export type PackageJsonProjectMetadata = {
  targetGroups: {
    'NPM Scripts'?: Array<string>;
  };
  description: string | undefined;
  js: {
    packageName: PackageJson['name'];
    packageVersion: PackageJson['version'];
    packageExports: PackageJson['exports'];
    packageMain: PackageJson['main'];
    isInPackageManagerWorkspaces: boolean;
  };
};

export function getMetadataFromPackageJson(
  packageJson: PackageJson,
  isInPackageManagerWorkspaces: boolean
): ProjectMetadata {
  const { scripts, nx, description, name, exports, main, version } =
    packageJson;
  const includedScripts = nx?.includedScripts || Object.keys(scripts ?? {});
  const metadata: PackageJsonProjectMetadata = {
    targetGroups: includedScripts.length
      ? {
          'NPM Scripts': includedScripts,
        }
      : {},
    description,
    js: {
      packageName: name,
      packageVersion: version,
      packageExports: exports,
      packageMain: main,
      isInPackageManagerWorkspaces,
    },
  };
  const { mergeMetadata } =
    require('../project-graph/utils/project-configuration/target-merging') as typeof import('../project-graph/utils/project-configuration/target-merging');
  return mergeMetadata<ProjectMetadata>(
    undefined,
    undefined,
    'metadata',
    nx?.metadata ?? {},
    metadata
  );
}

export function getTagsFromPackageJson(packageJson: PackageJson): string[] {
  const tags = packageJson.private ? ['npm:private'] : ['npm:public'];
  if (packageJson.keywords?.length) {
    tags.push(...packageJson.keywords.map((k) => `npm:${k}`));
  }
  if (packageJson?.nx?.tags?.length) {
    tags.push(...packageJson?.nx.tags);
  }
  return tags;
}

export function readTargetsFromPackageJson(
  packageJson: PackageJson,
  nxJson: NxJsonConfiguration,
  projectRoot: string,
  workspaceRoot: string,
  packageManagerCommand: PackageManagerCommands
) {
  const { mergeTargetConfigurations } =
    require('../project-graph/utils/project-configuration/target-merging') as typeof import('../project-graph/utils/project-configuration/target-merging');
  const { readTargetDefaultsForTarget } =
    require('../project-graph/utils/project-configuration-utils') as typeof import('../project-graph/utils/project-configuration-utils');
  const { scripts, nx, private: isPrivate } = packageJson ?? {};
  const res: Record<string, TargetConfiguration> = {};
  const includedScripts = nx?.includedScripts || Object.keys(scripts ?? {});
  for (const script of includedScripts) {
    res[script] = buildTargetFromScript(script, scripts, packageManagerCommand);
  }
  for (const targetName in nx?.targets) {
    const nxTarget = nx.targets[targetName];
    // If the nx target specifies how to run (via executor or command shorthand),
    // it's incompatible with the inferred nx:run-script target from scripts,
    // so overwrite instead of merge.
    if (res[targetName] && (nxTarget.executor || nxTarget.command)) {
      res[targetName] = nxTarget;
    } else {
      res[targetName] = mergeTargetConfigurations(nxTarget, res[targetName]);
    }
  }

  /**
   * Add implicit nx-release-publish target for all package.json files that are
   * not marked as `"private": true` to allow for lightweight configuration for
   * package based repos.
   *
   * Any targetDefaults for the nx-release-publish target set by the user should
   * be merged with the implicit target.
   */
  if (
    !isPrivate &&
    !res['nx-release-publish'] &&
    hasNxJsPlugin(projectRoot, workspaceRoot)
  ) {
    // No project/plugin context here, so only catch-all entries of a
    // `targetDefaults` value apply (the reader resolves both the object and
    // array value forms).
    const nxReleasePublishTargetDefaults =
      readTargetDefaultsForTarget(
        'nx-release-publish',
        nxJson?.targetDefaults,
        '@nx/js:release-publish'
      ) ?? {};
    res['nx-release-publish'] = {
      executor: '@nx/js:release-publish',
      ...nxReleasePublishTargetDefaults,
      dependsOn: [
        // For maximum correctness, projects should only ever be published once their dependencies are successfully published
        '^nx-release-publish',
        ...(nxReleasePublishTargetDefaults.dependsOn ?? []),
      ],
      options: {
        ...(nxReleasePublishTargetDefaults.options ?? {}),
      },
    };
  }

  return res;
}

/**
 * Uses `require.resolve` to read the package.json for a module.
 *
 * This will fail if the module doesn't export package.json
 *
 * @returns package json contents and path
 */
export function readModulePackageJsonWithoutFallbacks(
  moduleSpecifier: string,
  requirePaths = getNxRequirePaths()
): {
  packageJson: PackageJson;
  path: string;
} {
  const packageJsonPath = resolveWithoutCachePollution(
    `${moduleSpecifier}/package.json`,
    requirePaths
  );
  const packageJson: PackageJson = readJsonFile(packageJsonPath);

  return {
    path: packageJsonPath,
    packageJson,
  };
}

/**
 * Reads the package.json file for a specified module.
 *
 * Includes a fallback that accounts for modules that don't export package.json
 *
 * @param {string} moduleSpecifier The module to look up
 * @param {string[]} requirePaths List of paths look in. Pass `module.paths` to ensure non-hoisted dependencies are found.
 *
 * @example
 * // Use the caller's lookup paths for non-hoisted dependencies
 * readModulePackageJson('http-server', module.paths);
 *
 * @returns package json contents and path
 */
export function readModulePackageJson(
  moduleSpecifier: string,
  requirePaths = getNxRequirePaths()
): {
  packageJson: PackageJson;
  path: string;
} {
  let exported: { packageJson: PackageJson; path: string } | undefined;
  try {
    exported = readModulePackageJsonWithoutFallbacks(
      moduleSpecifier,
      requirePaths
    );
  } catch {}
  // A wildcard export can map package.json to a nested `{"type": ...}` stub,
  // so a nameless manifest is kept only when the lookup step finds no other.
  if (exported?.packageJson.name) {
    return exported;
  }

  const lookupPathMatch = findPackageJsonInLookupPaths(
    moduleSpecifier,
    requirePaths
  );
  if (lookupPathMatch) {
    return {
      packageJson: readJsonFile(lookupPathMatch),
      path: lookupPathMatch,
    };
  }
  if (exported) {
    return exported;
  }

  const entryPoint = resolveWithoutCachePollution(
    moduleSpecifier,
    requirePaths
  );

  let moduleRootPath = dirname(entryPoint);
  let packageJsonPath = join(moduleRootPath, 'package.json');

  while (!existsSync(packageJsonPath)) {
    moduleRootPath = dirname(moduleRootPath);
    packageJsonPath = join(moduleRootPath, 'package.json');
  }

  const packageJson: PackageJson = readJsonFile(packageJsonPath);
  if (packageJson.name && packageJson.name !== moduleSpecifier) {
    throw new Error(
      `Found module ${packageJson.name} while trying to locate ${moduleSpecifier}/package.json`
    );
  }

  return {
    packageJson,
    path: packageJsonPath,
  };
}

function findPackageJsonInLookupPaths(
  moduleSpecifier: string,
  requirePaths: string[]
): string | undefined {
  for (const requirePath of requirePaths) {
    const lookupPaths =
      createRequire(join(resolve(requirePath), 'noop.js')).resolve.paths(
        moduleSpecifier
      ) ?? [];
    for (const lookupPath of lookupPaths) {
      const candidate = join(lookupPath, moduleSpecifier, 'package.json');
      if (existsSync(candidate)) {
        // Resolving gives a symlinked package the same real path Node returns.
        return resolveWithoutCachePollution(candidate, requirePaths);
      }
    }
  }
}

/**
 * Resolve `request` via Node's CJS resolver while neutralising both ways
 * `require.resolve(req, { paths })` can lie about the `paths` argument:
 *
 *   1. Process-wide `Module._pathCache`. It is swapped out for the duration
 *      of the call, so any cache entries written are discarded and any
 *      previously-poisoned entries are not read. Without this, an
 *      in-process load of a second `nx` package (e.g. the temp `nx@latest`
 *      install used by the daemon's AI-agents and console-status checks)
 *      can poison the cache key this call uses and make us read the temp
 *      path instead of the workspace path.
 *
 *   2. Package self-reference. When a file inside package `nx` calls
 *      `require.resolve('nx/...')`, Node returns that calling package's
 *      own file regardless of `paths`. We avoid that by issuing the
 *      resolve from a `createRequire` rooted at a synthetic path that is
 *      outside any package, so the resolver has no "self" to reference
 *      and must honour `paths`.
 *
 * Node's single-threaded synchronous execution means `require.resolve` does
 * not yield, so no other code in the process can observe the swapped cache.
 *
 * Throws like `require.resolve` when nothing matches.
 */
export function resolveWithoutCachePollution(
  request: string,
  requirePaths: string[]
): string {
  // `_pathCache` is an internal Node API not exposed in @types/node.
  const realCache = (Module as any)._pathCache;
  (Module as any)._pathCache = Object.create(null);
  try {
    const detachedRequire = createRequire('/__nx_detached_resolver__/x.js');
    return detachedRequire.resolve(request, { paths: requirePaths });
  } finally {
    (Module as any)._pathCache = realCache;
  }
}

/**
 * Prepares all necessary information for installing a package to a temporary directory.
 * This is used by both sync and async installation functions.
 */
function preparePackageInstallation(
  pkg: string,
  requiredVersion: string,
  packageManager: PackageManager
) {
  const { dir: tempDir, cleanup } = createTempNpmDirectory();

  console.log(`Fetching ${pkg}...`);
  const isVerbose = process.env.NX_VERBOSE_LOGGING === 'true';
  generatePackageManagerFiles(tempDir, packageManager);

  // For pnpm, `addDev` is `pnpm add -Dw` when the workspace has a
  // pnpm-workspace.yaml. `createTempNpmDirectory` copies a sanitized copy of
  // it into the temp dir, so the `-w` here resolves to the temp dir.
  const pmCommands = getPackageManagerCommand(packageManager);
  const preInstallCommand = pmCommands.preInstall;

  // Keep peer dependencies out of the temp install. `ensurePackage` puts the
  // workspace's `node_modules` on `NODE_PATH`, so a loaded package resolves its
  // peers from the workspace instead of pulling its own (possibly incompatible)
  // copies into the temp dir.
  //
  // npm needs `--legacy-peer-deps` rather than `--omit=peer`: npm marks a package
  // as a peer if anything in the tree peer-depends on it, so `--omit=peer` also
  // prunes packages that are real dependencies. Bun's `--omit=peer` does not.
  //
  // pnpm has no plain flag for it. Up to 11 it takes `--config.<setting>`;
  // pnpm 12 gave `--config` a meaning of its own and takes the setting from
  // the environment instead.
  const skipPeerDependenciesFlags: Partial<Record<PackageManager, string>> = {
    npm: '--legacy-peer-deps',
    bun: '--omit=peer',
    pnpm: '--config.auto-install-peers=false',
  };
  // Yarn Berry requires an environment variable (not a CLI flag) to disable lifecycle scripts.
  // Apply this defensively for all package managers when pulling nx@latest to tmp.
  const installEnv: NodeJS.ProcessEnv = {
    YARN_ENABLE_SCRIPTS: 'false',
    ...(packageManager === 'pnpm'
      ? { PNPM_CONFIG_AUTO_INSTALL_PEERS: 'false' }
      : {}),
  };
  const installCommand = [
    pmCommands.addDev,
    `${pkg}@${requiredVersion}`,
    skipPeerDependenciesFlags[packageManager],
    pmCommands.ignoreScriptsFlag,
  ]
    .filter(Boolean)
    .join(' ');

  const execOptions = {
    cwd: tempDir,
    stdio: isVerbose ? 'inherit' : 'ignore',
    windowsHide: true,
    env: { ...process.env, ...installEnv },
  } as const;

  return {
    tempDir,
    cleanup,
    preInstallCommand,
    installCommand,
    execOptions,
    installEnv,
  };
}

export function installPackageToTmp(
  pkg: string,
  requiredVersion: string,
  packageManager: PackageManager
): {
  tempDir: string;
  cleanup: () => Promise<void>;
} {
  const { tempDir, cleanup, preInstallCommand, installCommand, execOptions } =
    preparePackageInstallation(pkg, requiredVersion, packageManager);

  if (preInstallCommand) {
    // ensure package.json and repo in tmp folder is set to a proper package manager state
    execSync(preInstallCommand, execOptions);
  }

  execSync(installCommand, execOptions);

  return {
    tempDir,
    cleanup,
  };
}

/**
 * @param options.env Base env for each install command, read as the command
 * starts. Defaults to `process.env`. With it, a `yarn` that only Corepack
 * provides runs through Corepack.
 */
export async function installPackageToTmpAsync(
  pkg: string,
  requiredVersion: string,
  packageManager: PackageManager,
  options: { env?: () => NodeJS.ProcessEnv } = {}
): Promise<{
  tempDir: string;
  cleanup: () => Promise<void>;
}> {
  const {
    tempDir,
    cleanup,
    preInstallCommand,
    installCommand,
    execOptions,
    installEnv,
  } = preparePackageInstallation(pkg, requiredVersion, packageManager);

  const run = (command: string) => {
    if (!options.env) {
      return execAsync(command, execOptions);
    }
    const env = { ...options.env(), ...installEnv };
    return execAsync(
      packageManager === 'yarn'
        ? yarnThroughCorepackIfNeeded(command, env)
        : command,
      { ...execOptions, env }
    );
  };

  try {
    if (preInstallCommand) {
      // ensure package.json and repo in tmp folder is set to a proper package manager state
      await run(preInstallCommand);
    }

    await run(installCommand);

    return {
      tempDir,
      cleanup,
    };
  } catch (error) {
    // Clean up on error
    cleanup();
    throw error;
  }
}

function yarnThroughCorepackIfNeeded(
  command: string,
  env: NodeJS.ProcessEnv
): string {
  const path =
    Object.entries(env).find(([key]) => key.toUpperCase() === 'PATH')?.[1] ??
    '';
  const onPath = (bin: string) =>
    !!path && !!which.sync(bin, { path, nothrow: true });
  return !onPath('yarn') && onPath('corepack')
    ? `corepack ${command}`
    : command;
}

/**
 * Get the resolved version of a dependency from package.json.
 *
 * Retrieves a package version and automatically resolves PNPM catalog references
 * (e.g., "catalog:default") to their actual version strings. By default, searches
 * `dependencies` first, then falls back to `devDependencies`.
 *
 * **Tree-based usage** (generators and migrations):
 * Use when you have a `Tree` object, which is typical in Nx generators and migrations.
 *
 * **Filesystem-based usage** (CLI commands and scripts):
 * Use when reading directly from the filesystem without a `Tree` object.
 *
 * @example
 * ```typescript
 * // Tree-based - from root package.json (checks dependencies then devDependencies)
 * const reactVersion = getDependencyVersionFromPackageJson(tree, 'react');
 * // Returns: "^18.0.0" (resolves "catalog:default" if present)
 *
 * // Tree-based - check only dependencies section
 * const version = getDependencyVersionFromPackageJson(
 *   tree,
 *   'react',
 *   'package.json',
 *   ['dependencies']
 * );
 *
 * // Tree-based - check only devDependencies section
 * const version = getDependencyVersionFromPackageJson(
 *   tree,
 *   'jest',
 *   'package.json',
 *   ['devDependencies']
 * );
 *
 * // Tree-based - custom lookup order
 * const version = getDependencyVersionFromPackageJson(
 *   tree,
 *   'pkg',
 *   'package.json',
 *   ['devDependencies', 'dependencies', 'peerDependencies']
 * );
 *
 * // Tree-based - with pre-loaded package.json
 * const packageJson = readJson(tree, 'package.json');
 * const version = getDependencyVersionFromPackageJson(
 *   tree,
 *   'react',
 *   packageJson,
 *   ['dependencies']
 * );
 * ```
 *
 * @example
 * ```typescript
 * // Filesystem-based - from current directory
 * const reactVersion = getDependencyVersionFromPackageJson('react');
 *
 * // Filesystem-based - with workspace root
 * const version = getDependencyVersionFromPackageJson('react', '/path/to/workspace');
 *
 * // Filesystem-based - with specific package.json and section
 * const version = getDependencyVersionFromPackageJson(
 *   'react',
 *   '/path/to/workspace',
 *   'apps/my-app/package.json',
 *   ['dependencies']
 * );
 * ```
 *
 * @param dependencyLookup Array of dependency sections to check in order. Defaults to ['dependencies', 'devDependencies']
 * @returns The resolved version string, or `null` if the package is not found in any of the specified sections
 */
export function getDependencyVersionFromPackageJson(
  tree: Tree,
  packageName: string,
  packageJsonPath?: string,
  dependencyLookup?: PackageJsonDependencySection[]
): string | null;
export function getDependencyVersionFromPackageJson(
  tree: Tree,
  packageName: string,
  packageJson?: PackageJson,
  dependencyLookup?: PackageJsonDependencySection[]
): string | null;
export function getDependencyVersionFromPackageJson(
  packageName: string,
  workspaceRootPath?: string,
  packageJsonPath?: string,
  dependencyLookup?: PackageJsonDependencySection[]
): string | null;
export function getDependencyVersionFromPackageJson(
  packageName: string,
  workspaceRootPath?: string,
  packageJson?: PackageJson,
  dependencyLookup?: PackageJsonDependencySection[]
): string | null;
export function getDependencyVersionFromPackageJson(
  treeOrPackageName: Tree | string,
  packageNameOrRoot?: string,
  packageJsonPathOrObjectOrRoot?: string | PackageJson,
  dependencyLookup?: PackageJsonDependencySection[]
): string | null {
  if (typeof treeOrPackageName !== 'string') {
    return getDependencyVersionFromPackageJsonFromTree(
      treeOrPackageName,
      packageNameOrRoot!,
      packageJsonPathOrObjectOrRoot,
      dependencyLookup
    );
  } else {
    return getDependencyVersionFromPackageJsonFromFileSystem(
      treeOrPackageName,
      packageNameOrRoot,
      packageJsonPathOrObjectOrRoot,
      dependencyLookup
    );
  }
}

/**
 * Tree-based implementation for getDependencyVersionFromPackageJson
 */
function getDependencyVersionFromPackageJsonFromTree(
  tree: Tree,
  packageName: string,
  packageJsonPathOrObject: string | PackageJson = 'package.json',
  dependencyLookup: PackageJsonDependencySection[] = [
    'dependencies',
    'devDependencies',
  ]
): string | null {
  let packageJson: PackageJson;
  if (typeof packageJsonPathOrObject === 'object') {
    packageJson = packageJsonPathOrObject;
  } else if (tree.exists(packageJsonPathOrObject)) {
    packageJson = readJson(tree, packageJsonPathOrObject);
  } else {
    return null;
  }

  let version: string | null = null;
  for (const section of dependencyLookup) {
    const foundVersion = packageJson[section]?.[packageName];
    if (foundVersion) {
      version = foundVersion;
      break;
    }
  }

  // Resolve catalog reference if needed
  const manager = getCatalogManager(tree.root);
  if (version && manager?.isCatalogReference(version)) {
    version = manager.resolveCatalogReference(tree, packageName, version);
  }

  return version;
}

/**
 * Filesystem-based implementation for getDependencyVersionFromPackageJson
 */
function getDependencyVersionFromPackageJsonFromFileSystem(
  packageName: string,
  root: string = workspaceRoot,
  packageJsonPathOrObject: string | PackageJson = 'package.json',
  dependencyLookup: PackageJsonDependencySection[] = [
    'dependencies',
    'devDependencies',
  ]
): string | null {
  let packageJson: PackageJson;
  if (typeof packageJsonPathOrObject === 'object') {
    packageJson = packageJsonPathOrObject;
  } else {
    const packageJsonPath = resolve(root, packageJsonPathOrObject);
    if (existsSync(packageJsonPath)) {
      packageJson = readJsonFile(packageJsonPath);
    } else {
      return null;
    }
  }

  let version: string | null = null;
  for (const section of dependencyLookup) {
    const foundVersion = packageJson[section]?.[packageName];
    if (foundVersion) {
      version = foundVersion;
      break;
    }
  }

  // Resolve catalog reference if needed
  const manager = getCatalogManager(root);
  if (version && manager?.isCatalogReference(version)) {
    version = manager.resolveCatalogReference(root, packageName, version);
  }

  return version;
}

const TARBALL_PATH = /\.(?:tgz|tar\.gz|tar)$/i;

/**
 * Whether a local dependency path names a tarball rather than a directory, by
 * the rule npm and Bun share: a `.tgz`, `.tar.gz` or `.tar` suffix in any case.
 */
export function isTarballPath(path: string): boolean {
  return TARBALL_PATH.test(path);
}

/**
 * Generates necessary files needed for the package manager to work
 * and for the node_modules to be accessible.
 */
function generatePackageManagerFiles(
  root: string,
  packageManager: PackageManager = detectPackageManager()
) {
  switch (packageManager) {
    case 'yarn': {
      const [pmMajor] = getPackageManagerVersion(packageManager).split('.');
      if (+pmMajor >= 2) {
        writeFileSync(
          join(root, '.yarnrc.yml'),
          'nodeLinker: node-modules\nenableScripts: false'
        );
      }
      break;
    }
  }
}
