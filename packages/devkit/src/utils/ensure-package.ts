import { Module } from 'module';
import type { Tree } from 'nx/src/devkit-exports';
import { join } from 'path';
import { detectPackageManager } from '../nx/devkit-exports/package-manager';
import { workspaceRoot } from '../nx/devkit-exports/path';
import { installPackageToTmp } from '../nx/devkit-internals/installed-packages';

const packageMapCache = new Map<string, any>();

/**
 * @typedef EnsurePackageOptions
 * @type {object}
 * @property {boolean} dev indicate if the package is a dev dependency
 * @property {throwOnMissing} boolean throws an error when the package is missing
 */

/**
 * @deprecated Use the other function signature without a Tree
 *
 * Use a package that has not been installed as a dependency.
 *
 * For example:
 * ```typescript
 * ensurePackage(tree, '@nx/jest', nxVersion)
 * ```
 * This install the @nx/jest@<nxVersion> and return the module
 * When running with --dryRun, the function will throw when dependencies are missing.
 * Returns null for ESM dependencies. Import them with a dynamic import instead.
 *
 * @param tree the file system tree
 * @param pkg the package to check (e.g. @nx/jest)
 * @param requiredVersion the version or semver range to check (e.g. ~1.0.0, >=1.0.0 <2.0.0)
 * @param {EnsurePackageOptions} options?
 */
export function ensurePackage(
  tree: Tree,
  pkg: string,
  requiredVersion: string,
  options?: { dev?: boolean; throwOnMissing?: boolean }
): void;

/**
 * Ensure that dependencies and devDependencies from package.json are installed at the required versions.
 * Returns null for ESM dependencies. Import them with a dynamic import instead.
 *
 * For example:
 * ```typescript
 * ensurePackage('@nx/jest', nxVersion)
 * ```
 *
 * @param pkg the package to install and require
 * @param version the version to install if the package doesn't exist already
 */
export function ensurePackage<T extends any = any>(
  pkg: string,
  version: string
): T;
export function ensurePackage<T extends any = any>(
  pkgOrTree: string | Tree,
  requiredVersionOrPackage: string,
  maybeRequiredVersion?: string,
  _?: { dev?: boolean; throwOnMissing?: boolean }
): T | null {
  let pkg: string;
  let requiredVersion: string | undefined;
  if (typeof pkgOrTree === 'string') {
    pkg = pkgOrTree;
    requiredVersion = requiredVersionOrPackage;
  } else {
    // Old Signature
    pkg = requiredVersionOrPackage;
    requiredVersion = maybeRequiredVersion;
  }

  if (packageMapCache.has(pkg)) {
    return packageMapCache.get(pkg) as T;
  }

  try {
    // The workspace comes first so its installed version wins; `__dirname`
    // keeps the old behaviour as a fallback. A bare `require` would only
    // resolve from wherever `@nx/devkit` sits, which in a monorepo can be a
    // different copy of the package than the workspace depends on.
    return require(require.resolve(pkg, { paths: [workspaceRoot, __dirname] }));
  } catch (e) {
    if (errorCode(e) === 'ERR_REQUIRE_ESM') {
      // The package is installed, but is an ESM package.
      // The consumer of this function can import it as needed.
      return null;
    } else if (errorCode(e) !== 'MODULE_NOT_FOUND') {
      throw e;
    }
  }

  const tempDir = installToTemporaryDirectory(pkg, requiredVersion);

  try {
    const result = require(
      require.resolve(pkg, {
        paths: [tempDir],
      })
    );

    packageMapCache.set(pkg, result);

    return result;
  } catch (e) {
    if (errorCode(e) === 'ERR_REQUIRE_ESM') {
      // The package is installed, but is an ESM package.
      // The consumer of this function can import it as needed.
      packageMapCache.set(pkg, null);
      return null;
    }
    throw e;
  }
}

/**
 * Installs `pkg` to a temporary directory and adds its `node_modules` to
 * `NODE_PATH` for this process, so a bare `require` finds it. Throws in a dry run.
 */
export function installToTemporaryDirectory(
  pkg: string,
  requiredVersion: string | undefined
): string {
  if (process.env.NX_DRY_RUN && process.env.NX_DRY_RUN !== 'false') {
    throw new Error(
      'NOTE: This generator does not support --dry-run. If you are running this in Nx Console, it should execute fine once you hit the "Generate" button.\n'
    );
  }

  if (requiredVersion === undefined) {
    throw new Error(`A version is required to install "${pkg}".`);
  }

  const { tempDir } = installPackageToTmp(
    pkg,
    requiredVersion,
    detectPackageManager(workspaceRoot)
  );

  addToNodePath(join(workspaceRoot, 'node_modules'));
  addToNodePath(join(tempDir, 'node_modules'));

  // Re-initialize the added paths into require
  (Module as any)._initPaths();

  return tempDir;
}

export function errorCode(e: unknown): unknown {
  return typeof e === 'object' && e !== null && 'code' in e
    ? e.code
    : undefined;
}

function addToNodePath(dir: string) {
  // NODE_PATH is a delimited list of paths.
  // The delimiter is different for windows.
  const delimiter = require('os').platform() === 'win32' ? ';' : ':';

  const paths = process.env.NODE_PATH
    ? process.env.NODE_PATH.split(delimiter)
    : [];

  // The path is already in the node path
  if (paths.includes(dir)) {
    return;
  }

  // Add the tmp path
  paths.push(dir);

  // Update the env variable.
  process.env.NODE_PATH = paths.join(delimiter);
}
