import {
  offsetFromRoot,
  readJsonFile,
  Tree,
  updateJson,
  workspaceRoot,
} from '@nx/devkit';
import {
  getTypescriptBackend,
  readTsConfig as readTsConfigWithBackend,
  readTsConfigWithoutFiles,
} from '@nx/devkit/internal';
import { existsSync, readFileSync, realpathSync, statSync } from 'fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'path';
import type * as ts from 'typescript';
import { ensureTypescript } from './ensure-typescript';

/**
 * Reads a tsconfig with its `extends` chain applied. When the workspace's
 * `typescript` is 7.1, `sys` supplies only the file reads and existence checks,
 * and the source-file scan reads the disk.
 */
export function readTsConfig(
  tsConfigPath: string,
  sys?: ts.ParseConfigHost
): ts.ParsedCommandLine {
  const backend = getTypescriptBackend();
  switch (backend.kind) {
    case 'classic': {
      const tsModule = backend.ts;
      // A tree-backed `sys` (readTsConfigFromTree) reads via `FsTree.read`,
      // which re-roots an absolute path and breaks, so only absolutize the
      // default sys.
      const usingDefaultSys = !sys || sys === tsModule.sys;
      sys ??= tsModule.sys;

      // Resolve to absolute so `${configDir}` in `paths` expands to absolute
      // values. A relative basePath produces the TS5090 "no baseUrl" error.
      //
      // Don't also pass `configPath` as `configFileName` (5th arg). It doesn't
      // affect `${configDir}`, only shifts emit output paths (dist/src vs dist).
      const configPath = usingDefaultSys ? resolve(tsConfigPath) : tsConfigPath;

      const readResult = tsModule.readConfigFile(configPath, sys.readFile);
      return tsModule.parseJsonConfigFileContent(
        readResult.config,
        sys,
        dirname(configPath)
      );
    }
    case 'api':
      return sys
        ? readTsConfigWithBackend(tsConfigPath, sys)
        : readTsConfigWithBackend(resolve(tsConfigPath));
    default: {
      const unhandled: never = backend;
      throw new Error(`Unhandled TypeScript backend: ${unhandled}`);
    }
  }
}

export function readTsConfigFromTree(
  tree: Tree,
  tsConfigPath: string
): ts.ParsedCommandLine {
  // Installs a temporary TypeScript when the workspace has none.
  ensureTypescript();
  const backend = getTypescriptBackend();
  switch (backend.kind) {
    case 'classic':
      return readTsConfig(tsConfigPath, {
        ...backend.ts.sys,
        readFile: (path) => tree.read(path, 'utf-8') ?? undefined,
      });
    case 'api':
      // The 7.1 API hands the host absolute paths, which `Tree.read` re-roots.
      return readTsConfigWithBackend(
        tsConfigPath,
        createTreeParseConfigHost(tree)
      );
    default: {
      const unhandled: never = backend;
      throw new Error(`Unhandled TypeScript backend: ${unhandled}`);
    }
  }
}

/**
 * The members `createTreeParseConfigHost` overrides: the file system ones are
 * backed by the `Tree`, `realpath`/`getCurrentDirectory` are anchored to
 * `tree.root`, and `useCaseSensitiveFileNames` is platform-derived from
 * `ts.sys`. The returned object still spreads `ts.sys` (TypeScript duck-types
 * the host and reads members this type does not name), so the narrow type is a
 * compile-time guard on Nx callers: everything outside it is disk-backed and
 * escapes the tree.
 */
export type TreeParseConfigHost = Required<
  Pick<
    ts.ParseConfigHost,
    | 'useCaseSensitiveFileNames'
    | 'readDirectory'
    | 'readFile'
    | 'fileExists'
    | 'directoryExists'
    | 'realpath'
    | 'getCurrentDirectory'
  >
>;

/**
 * A TypeScript host, backed by the devkit `Tree`, that resolves `extends` the
 * way real `tsc` does. The naive `{ ...ts.sys, readFile: (p) => tree.read(p) }`
 * host resolves less than `tsc`:
 *  - A package-form `extends` (e.g. `@tsconfig/node14/tsconfig.json`) is
 *    realpath-absolutized by TypeScript; `Tree.read`/`Tree.exists` re-root an
 *    absolute path under the workspace, so the base reads as nothing and its
 *    options silently vanish from the merged result (the failure surfaces only
 *    as a TS5083/TS6053 in `errors`, which callers discard).
 *  - An extension-less `extends` resolves against `process.cwd()` when
 *    existence comes from `ts.sys`; Nx never chdirs to the workspace root, so it
 *    resolves only when the command runs from the root.
 *
 * This host maps absolute paths under `tree.root` back to tree-relative for the
 * tree lookups and falls through to `fs` for paths that resolve outside the
 * workspace (a pnpm store or a `link:`/`file:` target). Resolution is anchored
 * to `tree.root` rather than the working directory: TypeScript resolves a
 * package-form base as a relative path and hands it to `realpath`, and
 * `ts.sys.realpath` would resolve it against `process.cwd()`, so a workspace
 * whose root is not an ancestor of the working directory would read a
 * same-named package from the wrong tree.
 *
 * `readDirectory` is a no-op: the source-file scan is skipped because callers
 * read only the merged `options`, never the file list. A config that resolves
 * its inputs through `include` (or the default glob) then reports a TS18003
 * unless it also carries `files` or `references`, so `errors.length > 0` is not
 * a usable signal; match specific codes (TS5083/TS6053) instead.
 */
export function createTreeParseConfigHost(tree: Tree): TreeParseConfigHost {
  // Installs a temporary TypeScript when the workspace has none.
  ensureTypescript();
  const sys = getClassicSys();

  // Classify with `relative` rather than a string prefix: it normalizes
  // separators, so an absolute path TypeScript hands over with forward slashes
  // still matches a `tree.root` carrying platform separators, and it respects
  // the segment boundary, so a sibling of the root (`/repo/core-utils` for
  // `/repo/core`) is not taken for a path inside it.
  const isOutsideRoot = (path: string) => {
    if (!isAbsolute(path)) {
      return false;
    }
    const rel = relative(tree.root, path);
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
  };
  const toTreePath = (path: string) =>
    isAbsolute(path) ? relative(tree.root, path) || '.' : path;
  // `ts.sys` gates `readFile`/`fileExists` on `isFile`, so a directory is never
  // read as a config file. Both branches mirror that, which lets an
  // extension-less `extends` ("./config") that collides with a same-named
  // directory fall through to its `.json` sibling. Out-of-root, a bare
  // `existsSync` answers true for a directory and `readFileSync` on it throws
  // EISDIR (TS5012, which the extends-failure guard does not catch); in-root,
  // `tree.exists` also answers true for a directory, so `fileExists` gates on
  // `tree.isFile`.
  const isFileOnDisk = (path: string) => {
    try {
      return statSync(path).isFile();
    } catch {
      return false;
    }
  };
  const isDirectoryOnDisk = (path: string) => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  };

  return {
    ...sys,
    useCaseSensitiveFileNames:
      sys?.useCaseSensitiveFileNames ?? isFileSystemCaseSensitive(),
    readDirectory: () => [],
    getCurrentDirectory: () => tree.root,
    // A relative path anchored to the workspace instead of `process.cwd()`; an
    // absolute one still goes through `ts.sys` so a symlinked in-root
    // `node_modules` entry resolves to its real (out-of-root) target.
    realpath: (path) => {
      const absolutePath = isAbsolute(path) ? path : join(tree.root, path);
      return sys?.realpath?.(absolutePath) ?? realpathOnDisk(absolutePath);
    },
    readFile: (path) =>
      isOutsideRoot(path)
        ? isFileOnDisk(path)
          ? readFileSync(path, 'utf-8')
          : undefined
        : (tree.read(toTreePath(path), 'utf-8') ?? undefined),
    fileExists: (path) => {
      if (isOutsideRoot(path)) {
        return isFileOnDisk(path);
      }
      const treePath = toTreePath(path);
      return tree.exists(treePath) && tree.isFile(treePath);
    },
    directoryExists: (path) => {
      if (isOutsideRoot(path)) {
        return isDirectoryOnDisk(path);
      }
      const treePath = toTreePath(path);
      return tree.exists(treePath) && !tree.isFile(treePath);
    },
  };
}

// TypeScript 7.1 has no `ts.sys`.
function getClassicSys(): ts.System | undefined {
  const backend = getTypescriptBackend();
  switch (backend.kind) {
    case 'classic':
      return backend.ts.sys;
    case 'api':
      return undefined;
    default: {
      const unhandled: never = backend;
      throw new Error(`Unhandled TypeScript backend: ${unhandled}`);
    }
  }
}

// `ts.sys.realpath` and `ts.sys.useCaseSensitiveFileNames` of TypeScript 6.
function realpathOnDisk(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

function isFileSystemCaseSensitive(): boolean {
  if (process.platform === 'win32') {
    return false;
  }
  const swappedCase = __filename.replace(/\w/g, (ch) => {
    const upper = ch.toUpperCase();
    return ch === upper ? ch.toLowerCase() : upper;
  });
  return !existsSync(swappedCase);
}

/**
 * Whether a `ParsedCommandLine` produced with `createTreeParseConfigHost` failed
 * to resolve an `extends` target: TS5083 (the base resolved but could not be
 * read) or TS6053 (the base could not be resolved at all). Because the host
 * resolves what real `tsc` resolves, this only fires for a config whose extends
 * chain `tsc` cannot read either. The no-op `readDirectory` also adds a TS18003
 * whenever the config resolves inputs through `include` and carries neither
 * `files` nor `references`, so `errors.length > 0` is not a usable signal; match
 * these two codes.
 */
export function extendsResolutionFailed(
  errors: readonly ts.Diagnostic[]
): boolean {
  // 5083: Cannot read file '{0}'. 6053: File '{0}' not found.
  return errors.some((error) => error.code === 5083 || error.code === 6053);
}

export function getRootTsConfigPathInTree(tree: Tree): string | null {
  for (const path of ['tsconfig.base.json', 'tsconfig.json']) {
    if (tree.exists(path)) {
      return path;
    }
  }

  return 'tsconfig.base.json';
}

export function getRelativePathToRootTsConfig(
  tree: Tree,
  targetPath: string
): string {
  return offsetFromRoot(targetPath) + getRootTsConfigPathInTree(tree);
}

export function getRootTsConfigPath(): string | null {
  const tsConfigFileName = getRootTsConfigFileName();

  return tsConfigFileName ? join(workspaceRoot, tsConfigFileName) : null;
}

export function getRootTsConfigFileName(tree?: Tree): string | null {
  for (const tsConfigName of ['tsconfig.base.json', 'tsconfig.json']) {
    const pathExists = tree
      ? tree.exists(tsConfigName)
      : existsSync(join(workspaceRoot, tsConfigName));

    if (pathExists) {
      return tsConfigName;
    }
  }

  return null;
}

export function addTsConfigPath(
  tree: Tree,
  importPath: string,
  lookupPaths: string[]
) {
  const rootTsConfigPath = getRootTsConfigPathInTree(tree);
  if (!rootTsConfigPath) {
    throw new Error(
      'Could not find a root tsconfig file (tsconfig.base.json or tsconfig.json).'
    );
  }
  updateJson(tree, rootTsConfigPath, (json) => {
    json.compilerOptions ??= {};
    const c = json.compilerOptions;
    c.paths ??= {};

    if (c.paths[importPath]) {
      throw new Error(
        `You already have a library using the import path "${importPath}". Make sure to specify a unique one.`
      );
    }

    c.paths[importPath] = lookupPaths.map(ensureRelativePath);

    return json;
  });
}

function ensureRelativePath(p: string): string {
  if (p.startsWith('./') || p.startsWith('../') || p.startsWith('/')) {
    return p;
  }
  return `./${p}`;
}

/**
 * When `baseUrl` is not set and `paths` are inherited via `extends`,
 * tools like `tsconfig-paths` resolve from the loaded file's directory
 * instead of the file where `paths` is defined. This walks the `extends`
 * chain to find the correct resolution base.
 *
 * Returns the directory that `paths` values should be resolved relative to.
 * Walks the tsconfig `extends` chain to find where `paths` is defined, then
 * looks for the applicable `baseUrl` from that point toward the root of the
 * chain (ignoring child overrides that don't apply to the paths-defining
 * tsconfig). When no `baseUrl` applies, returns the directory of the
 * tsconfig that defines `paths`.
 */
export function resolvePathsBaseUrl(tsconfigPath: string): string {
  const chain: { dir: string; raw: any }[] = [];
  const queue: string[] = [tsconfigPath];
  while (queue.length > 0) {
    const absolute = resolve(queue.shift()!);
    const dir = dirname(absolute);
    try {
      const raw = readJsonFile(absolute);
      chain.push({ dir, raw });
      const exts: string[] = raw.extends
        ? Array.isArray(raw.extends)
          ? raw.extends
          : [raw.extends]
        : [];
      for (const ext of exts) {
        const resolved = resolveExtendsPath(ext, dir);
        if (resolved) {
          queue.push(resolved);
        }
      }
    } catch {
      // skip unreadable files
    }
  }

  // Find where paths is defined.
  let pathsIndex = -1;
  for (let i = 0; i < chain.length; i++) {
    if (
      chain[i].raw.compilerOptions?.paths &&
      Object.keys(chain[i].raw.compilerOptions.paths).length > 0
    ) {
      pathsIndex = i;
      break;
    }
  }

  // Find the applicable baseUrl: search from the paths-defining tsconfig
  // toward the root. Child overrides before the paths-defining tsconfig
  // are ignored — they don't apply to the paths that were written for a
  // different baseUrl context.
  const searchStart = pathsIndex >= 0 ? pathsIndex : 0;
  for (let i = searchStart; i < chain.length; i++) {
    if (chain[i].raw.compilerOptions?.baseUrl) {
      return resolve(chain[i].dir, chain[i].raw.compilerOptions.baseUrl);
    }
  }

  return pathsIndex >= 0
    ? chain[pathsIndex].dir
    : dirname(resolve(tsconfigPath));
}

/**
 * Resolves a tsconfig `extends` entry to an absolute path.
 * Handles relative paths, absolute paths, and package names
 * (e.g., `@tsconfig/node20/tsconfig.json` or `@tsconfig/strictest`).
 * Mirrors TypeScript's resolution: relative/absolute paths are resolved
 * directly (with `.json` fallback), package names use `require.resolve`
 * with a `tsconfig.json` fallback for bare package names.
 */
function resolveExtendsPath(ext: string, fromDir: string): string | null {
  if (ext.startsWith('.') || isAbsolute(ext)) {
    let resolved = resolve(fromDir, ext);
    if (existsSync(resolved)) return resolved;
    if (!resolved.endsWith('.json')) {
      resolved += '.json';
      if (existsSync(resolved)) return resolved;
    }
    return null;
  }
  // Package name — try as-is, then with /tsconfig.json appended
  try {
    return require.resolve(ext, { paths: [fromDir] });
  } catch {
    try {
      return require.resolve(`${ext}/tsconfig.json`, { paths: [fromDir] });
    } catch {
      return null;
    }
  }
}

export function readTsConfigPaths(
  tsConfigOrPath?: string | ts.ParsedCommandLine
) {
  const tsConfig = tsConfigOrPath ?? getRootTsConfigPath();
  if (!tsConfig) {
    return null;
  }
  try {
    let config: ts.ParsedCommandLine;

    if (typeof tsConfig === 'string') {
      // Installs a temporary TypeScript when the workspace has none.
      ensureTypescript();
      config = readTsConfigWithoutFiles(tsConfig);
    } else {
      config = tsConfig;
    }
    return config.options?.paths ?? null;
  } catch (e) {
    return null;
  }
}
