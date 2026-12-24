import { existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'path';
import { performance } from 'perf_hooks';
import { NxJsonConfiguration } from '../config/nx-json';
import type {
  FileData,
  FileMap,
  ProjectFileMap,
  ProjectGraph,
} from '../config/project-graph';
import { ProjectConfiguration } from '../config/workspace-json-project-json';
import { isOnDaemon } from '../daemon/is-on-daemon';
import { serverLogger } from '../daemon/logger';
import { workspaceDataDirectory } from '../utils/cache-directory';
import {
  directoryExists,
  fileExists,
  readJsonFile,
  writeJsonFile,
} from '../utils/fileutils';
import { logger } from '../utils/logger';
import {
  readNativeFileMapCache as readNativeFileMapCacheFile,
  writeNativeFileMapCache,
  writeNativeGraphCache,
} from '../native-bindings';
import type { NativeGraphOutput } from './build-project-graph-native';
import { createSerializableError } from '../utils/serializable-error';
import { nxVersion } from '../utils/versions';
import {
  ProjectGraphError,
  ProjectGraphErrorTypes,
  StaleProjectGraphCacheError,
} from './error-types';
import { ConfigurationSourceMaps } from './utils/project-configuration/source-maps';

export interface FileMapCache {
  version: string;
  nxVersion: string;
  pathMappings: Record<string, any>;
  nxJsonPlugins: PluginData[];
  pluginsConfig?: any;
  fileMap: FileMap;
  externalNodesHash?: string;
  lockFileHash?: string;
  typescriptResolvable?: boolean;
  catalogsHash?: string;
}

/** A file map cache the Rust assembler holds. */
export type NativeFileMapCache = NonNullable<
  ReturnType<typeof readNativeFileMapCacheFile>
>;

export type AnyFileMapCache = FileMapCache | NativeFileMapCache;

export function isNativeFileMapCache(
  cache: AnyFileMapCache
): cache is NativeFileMapCache {
  return !('fileMap' in cache);
}

export const nxProjectGraph = join(
  workspaceDataDirectory,
  'project-graph.json'
);
export const nxFileMap = join(workspaceDataDirectory, 'file-map.json');

export const nxSourceMaps = join(workspaceDataDirectory, 'source-maps.json');

export function ensureCacheDirectory(): void {
  try {
    if (!existsSync(workspaceDataDirectory)) {
      mkdirSync(workspaceDataDirectory, { recursive: true });
    }
  } catch (e) {
    /*
     * @jeffbcross: Node JS docs recommend against checking for existence of directory immediately before creating it.
     * Instead, just try to create the directory and handle the error.
     *
     * We ran into race conditions when running scripts concurrently, where multiple scripts were
     * arriving here simultaneously, checking for directory existence, then trying to create the directory simultaneously.
     *
     * In this case, we're creating the directory. If the operation failed, we ensure that the directory
     * exists before continuing (or raise an exception).
     */
    if (!directoryExists(workspaceDataDirectory)) {
      throw new Error(`Failed to create directory: ${workspaceDataDirectory}`);
    }
  }
}

export function readFileMapCache(): null | FileMapCache {
  performance.mark('read cache:start');
  ensureCacheDirectory();

  let data = null;
  try {
    if (fileExists(nxFileMap)) {
      data = readJsonFile(nxFileMap);
    }
  } catch (error) {
    console.log(
      `Error reading '${nxFileMap}'. Continue the process without the cache.`
    );
    console.log(error);
  }

  performance.mark('read cache:end');
  performance.measure('read cache', 'read cache:start', 'read cache:end');
  return data ?? null;
}

export function readNativeFileMapCache(): NativeFileMapCache | null {
  performance.mark('read cache:start');
  ensureCacheDirectory();
  const cache = readNativeFileMapCacheFile(nxFileMap);
  performance.mark('read cache:end');
  performance.measure('read cache', 'read cache:start', 'read cache:end');
  return cache;
}

export function readProjectGraphCache(
  minimumComputedAt?: number
): null | { projectGraph: ProjectGraph; computedAt: number | undefined } {
  performance.mark('read project-graph:start');
  ensureCacheDirectory();

  try {
    if (fileExists(nxProjectGraph)) {
      const {
        computedAt,
        errors,
        ...projectGraphCache
      }: ProjectGraph & {
        errors?: Error[];
        computedAt?: number;
      } = readJsonFile(nxProjectGraph);

      if (
        minimumComputedAt &&
        (!computedAt || computedAt < minimumComputedAt)
      ) {
        throw new StaleProjectGraphCacheError();
      }

      if (errors && errors.length > 0) {
        if (!minimumComputedAt) {
          // If you didn't pass minimum computed at, we do not know if
          // the errors on the cached graph would be relevant to what you
          // are running. Prior to adding error handling here, the graph
          // would not have been written to the cache. As such, this matches
          // existing behavior of the public API.
          return null;
        }
        throw new ProjectGraphError(
          errors,
          projectGraphCache,
          readSourceMapsCache()
        );
      }

      return { projectGraph: projectGraphCache, computedAt };
    } else {
      return null;
    }
  } catch (error) {
    if (
      error instanceof StaleProjectGraphCacheError ||
      error instanceof ProjectGraphError
    ) {
      throw error;
    }
    console.log(
      `Error reading '${nxProjectGraph}'. Continue the process without the cache.`
    );
    console.log(error);
    return null;
  } finally {
    performance.mark('read project-graph:end');
    performance.measure(
      'read cache',
      'read project-graph:start',
      'read project-graph:end'
    );
  }
}

export function readSourceMapsCache(): null | ConfigurationSourceMaps {
  performance.mark('read source-maps:start');
  ensureCacheDirectory();

  let data = null;
  try {
    if (fileExists(nxSourceMaps)) {
      data = readJsonFile(nxSourceMaps);
    }
  } catch (error) {
    console.log(
      `Error reading '${nxSourceMaps}'. Continue the process without the cache.`
    );
    console.log(error);
  }

  performance.mark('read source-maps:end');
  performance.measure(
    'read cache',
    'read source-maps:start',
    'read source-maps:end'
  );
  return data ?? null;
}

export function createProjectFileMapCache(
  nxJson: NxJsonConfiguration<'*' | string[]>,
  packageJsonDeps: Record<string, string>,
  fileMap: FileMap,
  tsConfig: { compilerOptions?: { paths?: { [p: string]: any } } },
  externalNodesHash: string,
  lockFileHash: string,
  typescriptResolvable: boolean,
  catalogsHash: string
) {
  const nxJsonPlugins = getNxJsonPluginsData(nxJson, packageJsonDeps);
  const newValue: FileMapCache = {
    version: '6.0',
    nxVersion: nxVersion,
    // compilerOptions may not exist, especially for package-based repos
    pathMappings: tsConfig?.compilerOptions?.paths || {},
    nxJsonPlugins,
    pluginsConfig: nxJson?.pluginsConfig,
    fileMap,
    externalNodesHash,
    lockFileHash,
    typescriptResolvable,
    catalogsHash,
  };
  return newValue;
}

/**
 * Tracks the mtime of the project graph cache file after the last successful
 * writeCache() call. Used by writeCacheIfStale() to skip redundant writes
 * when no external process has modified the cache file since the last write.
 */
let lastWrittenCacheMtimeMs: number | undefined;

export function writeCache(
  cache: AnyFileMapCache | null,
  projectGraph: ProjectGraph,
  sourceMaps: ConfigurationSourceMaps,
  errors: ProjectGraphErrorTypes[],
  computedAt: number
): void {
  performance.mark('write cache:start');
  let retry = 1;
  let done = false;
  do {
    // write first to a unique temporary filename and then do a
    // rename of the file to the correct filename
    // this is to avoid any problems with half-written files
    // in case of crash and/or partially written files due
    // to multiple parallel processes reading and writing this file
    const unique = (Math.random().toString(16) + '0000000').slice(2, 10);
    const tmpProjectGraphPath = `${nxProjectGraph}~${unique}`;
    const tmpFileMapPath = `${nxFileMap}~${unique}`;
    const tmpSourceMapPath = `${nxSourceMaps}~${unique}`;

    try {
      writeJsonFile(tmpProjectGraphPath, {
        ...projectGraph,
        errors: errors.map(createSerializableError),
        computedAt,
      });
      renameSync(tmpProjectGraphPath, nxProjectGraph);

      writeJsonFile(tmpSourceMapPath, sourceMaps);
      renameSync(tmpSourceMapPath, nxSourceMaps);

      // only write the file map if there are no errors
      // if there were errors, the errors make the filemap invalid
      // TODO: We should be able to keep the valid part of the filemap if the errors being thrown told us which parts of the filemap were invalid
      if (errors.length === 0 && cache) {
        if (isNativeFileMapCache(cache)) {
          writeNativeFileMapCache(cache, tmpFileMapPath);
        } else {
          writeJsonFile(tmpFileMapPath, cache);
        }
        renameSync(tmpFileMapPath, nxFileMap);
      }

      if (isOnDaemon()) {
        serverLogger.log(
          `Wrote project graph cache to ${nxProjectGraph}${
            errors.length > 0 ? ' with errors' : ''
          }`
        );
      }

      try {
        lastWrittenCacheMtimeMs = statSync(nxProjectGraph).mtimeMs;
      } catch {
        lastWrittenCacheMtimeMs = undefined;
      }

      done = true;
    } catch (err: any) {
      if (err instanceof Error) {
        console.log(
          `ERROR (${retry}) when writing \n${err.message}\n${err.stack}`
        );
      } else {
        console.log(
          `ERROR  (${retry}) unknown error when writing ${nxProjectGraph} and ${nxFileMap}`
        );
      }
      ++retry;
    }
  } while (!done && retry < 5);
  if (!done) {
    logger.warn(
      `Failed to write project graph cache to ${nxProjectGraph} and ${nxFileMap} after 5 attempts. Continuing without cache.`
    );
    tryRemoveFile(nxProjectGraph);
    tryRemoveFile(nxFileMap);
    tryRemoveFile(nxSourceMaps);
  }
  performance.mark('write cache:end');
  performance.measure('write cache', 'write cache:start', 'write cache:end');
}

/**
 * `writeCache` for an error-free Rust build: Rust writes the files from the
 * graph it serialized, off the JS thread.
 */
export async function writeNativeCache(
  output: NativeGraphOutput,
  cache: NativeFileMapCache | null,
  computedAt: number
): Promise<void> {
  performance.mark('write cache:start');
  try {
    await writeNativeGraphCache(
      output,
      cache,
      {
        projectGraph: nxProjectGraph,
        sourceMaps: nxSourceMaps,
        fileMap: nxFileMap,
      },
      computedAt
    );
    if (isOnDaemon()) {
      serverLogger.log(`Wrote project graph cache to ${nxProjectGraph}`);
    }
    try {
      lastWrittenCacheMtimeMs = statSync(nxProjectGraph).mtimeMs;
    } catch {
      lastWrittenCacheMtimeMs = undefined;
    }
  } catch (err) {
    logger.warn(
      `Failed to write project graph cache to ${nxProjectGraph} and ${nxFileMap}: ${
        err instanceof Error ? err.message : err
      }. Continuing without cache.`
    );
    tryRemoveFile(nxProjectGraph);
    tryRemoveFile(nxFileMap);
    tryRemoveFile(nxSourceMaps);
  }
  performance.mark('write cache:end');
  performance.measure('write cache', 'write cache:start', 'write cache:end');
}

/**
 * Writes the cache only if the on-disk cache file has been modified since
 * this process last wrote it (i.e. an external process overwrote it), or
 * if this process has never written the cache.
 *
 * Use this instead of writeCache() on hot paths where the same graph may
 * be served multiple times without changing (e.g. the daemon responding
 * to repeated client requests).
 */
export function writeCacheIfStale(
  cache: AnyFileMapCache,
  projectGraph: ProjectGraph,
  sourceMaps: ConfigurationSourceMaps,
  errors: ProjectGraphErrorTypes[]
): void {
  if (!isCacheStale()) {
    return;
  }
  writeCache(cache, projectGraph, sourceMaps, errors, Date.now());
}

/** Whether the on-disk cache is not the one this process last wrote. */
export function isCacheStale(): boolean {
  if (lastWrittenCacheMtimeMs !== undefined) {
    try {
      const currentMtimeMs = statSync(nxProjectGraph).mtimeMs;
      if (currentMtimeMs === lastWrittenCacheMtimeMs) {
        return false;
      }
    } catch {
      // File doesn't exist or can't be stat'd — proceed with write
    }
  }
  return true;
}

export function shouldRecomputeWholeGraph(
  cache: FileMapCache,
  packageJsonDeps: Record<string, string>,
  projects: Record<string, ProjectConfiguration>,
  nxJson: NxJsonConfiguration,
  tsConfig: { compilerOptions: { paths: { [k: string]: any } } },
  externalNodesHash: string,
  lockFileHash: string,
  typescriptResolvable: boolean,
  catalogsHash: string
): boolean {
  if (cache.version !== '6.0') {
    return true;
  }
  if (cache.nxVersion !== nxVersion) {
    return true;
  }

  // we have a cached project that is no longer present
  const cachedNodes = Object.keys(cache.fileMap.projectFileMap);
  if (cachedNodes.some((p) => projects[p] === undefined)) {
    return true;
  }

  // a path mapping for an existing project has changed
  if (
    Object.keys(cache.pathMappings).some((t) => {
      const cached =
        cache.pathMappings && cache.pathMappings[t]
          ? JSON.stringify(cache.pathMappings[t])
          : undefined;
      const notCached =
        tsConfig?.compilerOptions?.paths && tsConfig?.compilerOptions?.paths[t]
          ? JSON.stringify(tsConfig.compilerOptions.paths[t])
          : undefined;
      return cached !== notCached;
    })
  ) {
    return true;
  }

  // a new plugin has been added
  if (
    JSON.stringify(getNxJsonPluginsData(nxJson, packageJsonDeps)) !==
    JSON.stringify(cache.nxJsonPlugins)
  ) {
    return true;
  }

  if (
    JSON.stringify(nxJson?.pluginsConfig) !==
    JSON.stringify(cache.pluginsConfig)
  ) {
    return true;
  }

  // Check if external nodes have changed
  if (externalNodesHash !== cache.externalNodesHash) {
    return true;
  }

  // Cached import edges follow node_modules, which an install can re-hoist
  // after a lock file change that leaves the external nodes unchanged.
  if (lockFileHash !== cache.lockFileHash) {
    return true;
  }

  // Cached import edges that need TypeScript module resolution change when
  // typescript starts or stops resolving, which no hashed file records.
  if (typescriptResolvable !== cache.typescriptResolvable) {
    return true;
  }

  // Cached package.json dependencies that use a catalog reference follow the
  // catalog definitions, which an edit can change before any install.
  if (catalogsHash !== cache.catalogsHash) {
    return true;
  }

  return false;
}

export type CachedFileData = {
  nonProjectFiles: Record<string, FileData>;
  projectFileMap: { [project: string]: Record<string, FileData> };
};

/*
This can only be invoked when the list of projects is either the same
or new projects have been added, so every project in the cache has a corresponding
project in fileMap
*/
export function extractCachedFileData(
  fileMap: FileMap,
  c: FileMapCache
): {
  filesToProcess: FileMap;
  cachedFileData: CachedFileData;
} {
  const filesToProcess: FileMap = {
    nonProjectFiles: [],
    projectFileMap: {},
  };
  const cachedFileData: CachedFileData = {
    nonProjectFiles: {},
    projectFileMap: {},
  };

  const currentProjects = Object.keys(fileMap.projectFileMap).filter(
    (name) => fileMap.projectFileMap[name].length > 0
  );
  currentProjects.forEach((p) => {
    processProjectNode(
      p,
      c.fileMap.projectFileMap,
      cachedFileData.projectFileMap,
      filesToProcess.projectFileMap,
      fileMap
    );
  });

  processNonProjectFiles(
    c.fileMap.nonProjectFiles,
    fileMap.nonProjectFiles,
    filesToProcess.nonProjectFiles,
    cachedFileData.nonProjectFiles
  );

  return {
    filesToProcess,
    cachedFileData,
  };
}

function processNonProjectFiles(
  cachedFiles: FileData[],
  nonProjectFiles: FileData[],
  filesToProcess: FileMap['nonProjectFiles'],
  cachedFileData: CachedFileData['nonProjectFiles']
) {
  const cachedHashMap = new Map(cachedFiles.map((f) => [f.file, f]));
  for (const f of nonProjectFiles) {
    const cachedFile = cachedHashMap.get(f.file);
    if (!cachedFile || cachedFile.hash !== f.hash) {
      filesToProcess.push(f);
    } else {
      cachedFileData[f.file] = cachedFile;
    }
  }
}

function processProjectNode(
  projectName: string,
  cachedFileMap: ProjectFileMap,
  cachedFileData: { [project: string]: { [file: string]: FileData } },
  filesToProcess: ProjectFileMap,
  { projectFileMap }: FileMap
) {
  if (!cachedFileMap[projectName]) {
    filesToProcess[projectName] = projectFileMap[projectName];
    return;
  }

  const fileDataFromCache = {} as any;
  for (let f of cachedFileMap[projectName]) {
    fileDataFromCache[f.file] = f;
  }

  if (!cachedFileData[projectName]) {
    cachedFileData[projectName] = {};
  }

  for (let f of projectFileMap[projectName]) {
    const fromCache = fileDataFromCache[f.file];
    if (fromCache && fromCache.hash == f.hash) {
      cachedFileData[projectName][f.file] = fromCache;
    } else {
      if (!filesToProcess[projectName]) {
        filesToProcess[projectName] = [];
      }
      filesToProcess[projectName].push(f);
    }
  }
}

type PluginData = {
  name: string;
  version: string;
  options?: unknown;
};

function tryRemoveFile(path: string): void {
  try {
    if (existsSync(path)) {
      rmSync(path);
    }
  } catch {
    // Best effort
  }
}

function getNxJsonPluginsData(
  nxJson: NxJsonConfiguration,
  packageJsonDeps: Record<string, string>
): PluginData[] {
  return (nxJson?.plugins || []).map((p) => {
    const [plugin, options] =
      typeof p === 'string' ? [p] : [p.plugin, p.options];
    return {
      name: plugin,
      version: packageJsonDeps[plugin],
      options,
    };
  });
}
