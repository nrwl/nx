// Node passes a stand-in require, without a cache, require.extensions or
// Module._load, when an ESM loader hook supplies this module's source, as
// Yarn PnP does.
if (!require.cache) require = require('module').createRequire(__filename);

const { join, basename } = require('path');
const {
  chmodSync,
  copyFileSync,
  lstatSync,
  renameSync,
  statSync,
  unlinkSync,
} = require('fs');
const { createHash } = require('crypto');
const Module = require('module');
const { nxVersion } = require('../utils/versions');
const {
  ensureSecureNativeFileCacheLocation,
} = require('./native-file-cache-location');

const MAX_COPY_RETRIES = 3;

// WASI is still experimental and throws a warning when used
// We spawn many many processes so the warning gets printed a lot
// We have a different warning elsewhere to warn people using WASI
const originalEmit = process.emit;
process.emit = function (eventName, eventData) {
  if (
    eventName === `warning` &&
    typeof eventData === `object` &&
    eventData?.name === `ExperimentalWarning` &&
    eventData?.message?.includes(`WASI`)
  ) {
    return false;
  }
  return originalEmit.apply(process, arguments);
};

const nxPackages = new Set([
  '@nx/nx-android-arm64',
  '@nx/nx-android-arm-eabi',
  '@nx/nx-win32-x64-msvc',
  '@nx/nx-win32-ia32-msvc',
  '@nx/nx-win32-arm64-msvc',
  '@nx/nx-darwin-universal',
  '@nx/nx-darwin-x64',
  '@nx/nx-darwin-arm64',
  '@nx/nx-freebsd-x64',
  '@nx/nx-linux-x64-musl',
  '@nx/nx-linux-x64-gnu',
  '@nx/nx-linux-arm64-musl',
  '@nx/nx-linux-arm64-gnu',
  '@nx/nx-linux-arm-gnueabihf',
]);

const localNodeFiles = [
  'nx.android-arm64.node',
  'nx.android-arm-eabi.node',
  'nx.win32-x64-msvc.node',
  'nx.win32-ia32-msvc.node',
  'nx.win32-arm64-msvc.node',
  'nx.darwin-universal.node',
  'nx.darwin-x64.node',
  'nx.darwin-arm64.node',
  'nx.freebsd-x64.node',
  'nx.linux-x64-musl.node',
  'nx.linux-x64-gnu.node',
  'nx.linux-arm64-musl.node',
  'nx.linux-arm64-gnu.node',
  'nx.linux-arm-gnueabihf.node',
];

const originalLoad = Module._load;

function statsOrNull(path) {
  try {
    return statSync(path);
  } catch {
    return null;
  }
}

function lstatsOrNull(path) {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

// A trusted entry is one only the current user could have written.
function isTrustedCacheEntry(stats) {
  if (!stats?.isFile()) {
    return false;
  }
  if (typeof process.getuid !== 'function') {
    return true;
  }
  return stats.uid === process.getuid() && (stats.mode & 0o022) === 0;
}

function removeIfPresent(path) {
  try {
    unlinkSync(path);
  } catch {
    // Ignore cleanup errors
  }
}

// We override the _load function so that when a native file is required,
// we copy it to a cache directory and require it from there.
// This prevents the file being loaded from node_modules and causing file locking issues.
// Will only be called once because the require cache takes over afterwards.
Module._load = function (request, parent, isMain) {
  const modulePath = request;
  // Check if we should use the native file cache (enabled by default)
  const useNativeFileCache = process.env.NX_SKIP_NATIVE_FILE_CACHE !== 'true';
  // Check if this is an Nx native module (either from npm or local file)
  const isNxNativeModule =
    nxPackages.has(modulePath) ||
    localNodeFiles.some((file) => modulePath.endsWith(file));

  // Only use the file cache for Nx native modules when caching is enabled
  if (useNativeFileCache && isNxNativeModule) {
    const nativeLocation = require.resolve(modulePath);
    const fileName = basename(nativeLocation);

    // null when the cache dir cannot be created *and trusted*; loading in place
    // from node_modules is safer than loading out of a directory we don't own.
    const nativeFileCacheLocation = ensureSecureNativeFileCacheLocation();
    if (!nativeFileCacheLocation) {
      return originalLoad.apply(this, [nativeLocation, parent, isMain]);
    }

    // nxVersion alone is not enough: in a source checkout it is the placeholder
    // 0.0.1 for every worktree, so hashing the resolved binding path keeps each
    // checkout in its own entry.
    const cacheKey =
      nxVersion +
      '-' +
      createHash('sha256')
        .update(nativeLocation)
        .digest('hex')
        .substring(0, 12);

    // This is a path to copy to, not the one that gets loaded
    const tmpTmpFile = join(
      nativeFileCacheLocation,
      cacheKey + '-' + Math.random() + fileName
    );
    // This is the path that will get loaded
    const tmpFile = join(nativeFileCacheLocation, cacheKey + '-' + fileName);
    const sourceStats = statSync(nativeLocation);
    const expectedFileSize = sourceStats.size;
    const existingFileStats = lstatsOrNull(tmpFile);

    // Size alone does not detect a rebuilt binding: a small Rust edit routinely
    // produces a byte-identical size. The copy is taken after the build, so a
    // cache entry older than the source means the source was rebuilt since.
    const isFresh =
      isTrustedCacheEntry(existingFileStats) &&
      existingFileStats.size === expectedFileSize &&
      existingFileStats.mtimeMs >= sourceStats.mtimeMs;

    const loadFromCache = () => {
      try {
        return originalLoad.apply(this, [tmpFile, parent, isMain]);
      } catch (e) {
        // ENOENT: the resolver's realpath can lose the file to a concurrent
        // `nx reset` after its stat found it.
        if (
          e.code === 'EACCES' ||
          e.code === 'EPERM' ||
          e.code === 'ENOENT' ||
          e.code === 'MODULE_NOT_FOUND' ||
          e.code === 'ERR_DLOPEN_FAILED'
        ) {
          return originalLoad.apply(this, [nativeLocation, parent, isMain]);
        }
        throw e;
      }
    };

    if (isFresh) {
      return loadFromCache();
    }

    // Retry copying up to 3 times, validating after each copy
    let attemptsMade = 0;
    let cacheError = null;
    for (let attempt = 1; attempt <= MAX_COPY_RETRIES; attempt++) {
      attemptsMade = attempt;
      // A concurrent `nx reset` or a tmp cleaner can remove the directory.
      if (attempt > 1 && !ensureSecureNativeFileCacheLocation()) {
        return originalLoad.apply(this, [nativeLocation, parent, isMain]);
      }
      // First copy to a unique location for each process
      try {
        copyFileSync(nativeLocation, tmpTmpFile);
        chmodSync(tmpTmpFile, sourceStats.mode & 0o755);
      } catch (e) {
        // Permission errors won't heal on retry, and a throwing copy can still
        // have left a partial file behind.
        cacheError = e;
        removeIfPresent(tmpTmpFile);
        if (e.code === 'ENOENT') {
          continue;
        }
        break;
      }

      // Validate the copy - check file size matches expected
      const copiedFileStats = statsOrNull(tmpTmpFile);
      if (copiedFileStats?.size === expectedFileSize) {
        // Copy succeeded, rename to final location and load
        try {
          renameSync(tmpTmpFile, tmpFile);
        } catch (e) {
          // Unguarded, this throws out of `require` and native-bindings.js
          // reports it as a missing optional dependency, which it is not.
          cacheError = e;
          removeIfPresent(tmpTmpFile);
          if (e.code === 'ENOENT') {
            continue;
          }
          break;
        }
        return loadFromCache();
      }

      // Copy failed validation, clean up the malformed file
      removeIfPresent(tmpTmpFile);
    }

    // Name the errno: ENOSPC, EROFS, EACCES and EDQUOT are all actionable and
    // otherwise indistinguishable.
    console.warn(
      `Warning: Failed to copy native module to cache after ${attemptsMade} attempt${
        attemptsMade === 1 ? '' : 's'
      }${cacheError ? ` (${cacheError.code ?? cacheError.message})` : ''}. ` +
        `Loading from original location instead. ` +
        `This may cause file locking issues on Windows.`
    );
    return originalLoad.apply(this, [nativeLocation, parent, isMain]);
  } else {
    // call the original _load function for everything else
    return originalLoad.apply(this, arguments);
  }
};

const indexModulePath = require.resolve('./native-bindings.js');
// Absent on Node 22.15–22.22.2 and 24.0–24.11.0 under a `module.registerHooks()`
// load hook (Playwright 1.64): node evaluates CJS imported from ESM with its
// internal loader there.
if (require.cache) {
  delete require.cache[indexModulePath];
}
// A direct re-export: node's CommonJS export lexer follows this form, so ESM
// importers see the named exports. Assigning via a variable hides them.
module.exports = require('./native-bindings.js');
// WASI cannot list or signal processes, so the WASM binding has no process
// killer. Node can signal the root, but not find its descendants.
if (module.exports.IS_WASM) {
  const signal = (pid, sig) => {
    try {
      return process.kill(pid, sig ?? 'SIGTERM');
    } catch {
      return false;
    }
  };
  module.exports.killProcessTree = (pid, sig) => {
    signal(pid, sig);
  };
  module.exports.killProcessTreeGraceful = async (pid, sig, gracePeriodMs) => {
    const deadline =
      Date.now() +
      (gracePeriodMs ??
        (Number(process.env.NX_PROCESS_KILL_GRACE_PERIOD) || 5000));
    if (!signal(pid, sig)) return;
    while (signal(pid, 0)) {
      if (Date.now() >= deadline) {
        signal(pid, 'SIGKILL');
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };
}
// TODO(v25): remove. The Nx Cloud client calls it on Nx before 24.2.
module.exports.expandFilesInput = (workspaceRoot, globs, projectRoots) =>
  require('../utils/workspace-context').expandFilesInputUsingContextSync(
    workspaceRoot,
    globs,
    projectRoots
  );
Module._load = originalLoad;
