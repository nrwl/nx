import { spawn } from 'child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'path';
import { performance } from 'perf_hooks';
import { getCurrentMachineId } from '../utils/machine-id-cache';
import { NxJsonConfiguration, readNxJson } from '../config/nx-json';
import { Task } from '../config/task-graph';
import {
  CachedOutputs,
  HttpRemoteCache,
  IS_WASM,
  CachedResult as NativeCacheResult,
  NxCache,
  getDefaultMaxCacheSize,
  sweepBatchOutputs as nativeSweepBatchOutputs,
} from '../native';
import {
  NxCloudClientUnavailableError,
  verifyOrUpdateNxCloudClient,
} from '../nx-cloud/update-manager';
import { getCloudOptions } from '../nx-cloud/utilities/get-cloud-options';
import { cacheDir } from '../utils/cache-directory';
import { getDbConnection } from '../utils/db-connection';
import { isCI } from '../utils/is-ci';
import { logger } from '../utils/logger';
import { isNxCloudUsed } from '../utils/nx-cloud-utils';
import { output } from '../utils/output';
import { workspaceRoot } from '../utils/workspace-root';
import {
  DefaultTasksRunnerOptions,
  RemoteCache,
  RemoteCacheV2,
} from './default-tasks-runner';
import { getTaskIOService } from './task-io-service';
import { handleImport } from '../utils/handle-import';
import { resolveInstalledPackage } from '../utils/installation-directory';
import { getTaskHash } from './utils';

export type CachedResult = {
  terminalOutput: string;
  outputsPath: string;
  code: number;
  remote: boolean;
};
export type TaskWithCachedResult = { task: Task; cachedResult: CachedResult };

// This function is called once during tasks runner initialization. It checks if the db cache is enabled and logs a warning if it is not.
export function dbCacheEnabled() {
  // ...but if on wasm and the the db cache isnt supported we shouldn't warn
  if (IS_WASM) {
    return false;
  }
  // Below this point we are using the db cache.
  if (
    // The NX_REJECT_UNKNOWN_LOCAL_CACHE env var is not supported with the db cache.
    // If the user has tried to use it, we can point them to powerpack as it
    // provides a similar featureset.
    process.env.NX_REJECT_UNKNOWN_LOCAL_CACHE === '0' ||
    process.env.NX_REJECT_UNKNOWN_LOCAL_CACHE === 'false'
  ) {
    logger.warn(
      'NX_REJECT_UNKNOWN_LOCAL_CACHE=0 is not supported with the new database cache. Read more at https://nx.dev/deprecated/legacy-cache#nxrejectunknownlocalcache.'
    );
  }
  return true;
}

// Do not change the order of these arguments as this function is used by nx cloud
export function getCache(options: DefaultTasksRunnerOptions): DbCache | Cache {
  const nxJson = readNxJson();
  return dbCacheEnabled()
    ? new DbCache({
        // Remove this in Nx 21
        nxCloudRemoteCache: isNxCloudUsed(nxJson) ? options.remoteCache : null,
        skipRemoteCache: options.skipRemoteCache,
        parallel: options.parallel,
      })
    : new Cache(options);
}

/**
 * Collects the batch worker logs written by `batchOutputPathForKey`.
 *
 * Guarded rather than called straight through: `cache.rs` is
 * `#[cfg(not(target_arch = "wasm32"))]`, so this export does not exist in the
 * WASM binding and calling it there is a `TypeError`. Every other native cache
 * entry point is kept off that path by `dbCacheEnabled()`; this one is a free
 * function, so it needs its own guard. The logs are collected on the next
 * non-WASM run.
 */
export function sweepBatchOutputs(): void {
  if (IS_WASM) {
    return;
  }
  nativeSweepBatchOutputs(cacheDir);
}

/**
 * Where a batch worker's own log lives. Mirrors `batch_outputs_path` in
 * cache.rs, which is what sweeps the directory — the same mirroring
 * `terminalOutputPathForHash` does for `get_task_outputs_path_internal`.
 */
export function batchOutputPathForKey(key: string): string {
  return join(cacheDir, 'batchOutputs', `${key}.log`);
}

// Used when --parallel was not passed through. Retrieve is I/O, so this is
// wider than the task runner's default of 3.
const DEFAULT_REMOTE_CACHE_RETRIEVE_CONCURRENCY = 10;
const MAX_REMOTE_CACHE_RETRIEVE_CONCURRENCY = 16;

// Names this process's cache pins, so its unpins leave pins held by another
// process, such as an upload the Nx daemon finishes after the run.
const PIN_HOLDER = `nx:${process.pid}`;

export function remoteCacheRetrieveConcurrency(
  parallel: number | undefined
): number {
  const configured =
    typeof parallel === 'number' && Number.isFinite(parallel)
      ? Math.floor(parallel)
      : DEFAULT_REMOTE_CACHE_RETRIEVE_CONCURRENCY;
  return Math.min(
    Math.max(configured, 1),
    MAX_REMOTE_CACHE_RETRIEVE_CONCURRENCY
  );
}

async function mapWithConcurrency<T>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  let nextIndex = 0;
  const workers = Math.min(Math.max(concurrency, 1), items.length);

  async function worker(): Promise<void> {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) {
        return;
      }
      await fn(items[index]);
    }
  }

  await Promise.all(Array.from({ length: workers }, () => worker()));
}

export class DbCache {
  private nxJson = readNxJson();
  private cache = new NxCache(
    workspaceRoot,
    cacheDir,
    getDbConnection(),
    undefined,
    resolveMaxCacheSize(this.nxJson)
  );

  private remoteCache: RemoteCacheV2 | null = null;
  private remoteCachePromise?: Promise<RemoteCacheV2 | null>;

  private isVerbose = process.env.NX_VERBOSE_LOGGING === 'true';

  constructor(
    private readonly options: {
      nxCloudRemoteCache: RemoteCache | null | undefined;
      skipRemoteCache?: boolean;
      parallel?: number;
    }
  ) {}

  async init() {
    // This should be cheap because we've already loaded
    this.remoteCache = await this.getRemoteCache();
    if (!this.remoteCache) {
      this.assertCacheIsValid();
    }
  }

  /** The native cache, which the native task orchestrator reads and writes */
  get nativeCache(): NxCache {
    return this.cache;
  }

  /** Which remote cache `init` found: the HTTP one Rust calls itself, or one only JS can */
  remoteCacheKind(): 'http' | 'js' | null {
    if (!this.remoteCache) {
      return null;
    }
    return this.remoteCache instanceof HttpRemoteCache ? 'http' : 'js';
  }

  async get(task: Task): Promise<CachedResult | null> {
    const hash = getTaskHash(task);
    const res = this.cache.get(hash);

    if (res) {
      return {
        ...res,
        terminalOutput: res.terminalOutput ?? '',
        remote: false,
      };
    }
    if (this.remoteCache) {
      // didn't find it locally but we have a remote cache
      // attempt remote cache
      let res: NativeCacheResult | null;
      try {
        res = await this.remoteCache.retrieve(hash, this.cache.cacheDirectory);
      } catch (e) {
        handleRemoteCacheError(e, 'read from', task);
        return null;
      }

      const terminalOutput = res
        ? this.applyRemoteCacheResults(task, res)
        : null;
      if (res && terminalOutput !== null) {
        return { ...res, terminalOutput, remote: true };
      } else {
        return null;
      }
    } else {
      return null;
    }
  }

  async getBatch(
    tasks: Task[]
  ): Promise<Map<string, CachedResult & { remote: boolean }>> {
    const results = new Map<string, CachedResult & { remote: boolean }>();
    if (tasks.length === 0) return results;

    // Single-task fast path: direct primary-key lookup beats rarray
    // vtable overhead when there's nothing to amortize over.
    if (tasks.length === 1) {
      const res = await this.get(tasks[0]);
      if (res) results.set(getTaskHash(tasks[0]), res);
      return results;
    }

    const hashes = tasks.map(getTaskHash);

    // 1. Local: one rarray SQL query + parallel terminal output reads.
    //    batchResults is index-aligned with tasks, so we walk in lockstep.
    const batchResults = this.cache.getBatch(hashes);
    const remoteMisses: Task[] = [];
    for (const [i, task] of tasks.entries()) {
      const res = batchResults[i];
      if (res) {
        results.set(hashes[i], {
          ...res,
          terminalOutput: res.terminalOutput ?? '',
          remote: false,
        });
      } else {
        remoteMisses.push(task);
      }
    }

    for (const [hash, res] of await this.getRemoteBatch(remoteMisses)) {
      results.set(hash, res);
    }
    return results;
  }

  /** The remote cache's entries for `tasks`, by hash, restored locally */
  async getRemoteBatch(
    tasks: Task[]
  ): Promise<Map<string, CachedResult & { remote: boolean }>> {
    const results = new Map<string, CachedResult & { remote: boolean }>();
    const remoteCache = this.remoteCache;
    if (!remoteCache || tasks.length === 0) return results;

    // Remote misses are fetched before --parallel gates task execution, and
    // RemoteCache has no batch retrieve. Cap in-flight calls so a cold run
    // cannot open one connection per task.
    await mapWithConcurrency(
      tasks,
      remoteCacheRetrieveConcurrency(this.options.parallel),
      async (task) => {
        const hash = getTaskHash(task);
        let res: NativeCacheResult | null;
        try {
          res = await remoteCache.retrieve(hash, this.cache.cacheDirectory);
        } catch (e) {
          handleRemoteCacheError(e, 'read from', task);
          return;
        }
        const terminalOutput = res
          ? this.applyRemoteCacheResults(task, res)
          : null;
        if (res && terminalOutput !== null) {
          results.set(hash, { ...res, terminalOutput, remote: true });
        }
      }
    );
    return results;
  }

  getUsedCacheSpace() {
    return this.cache.getCacheSize();
  }

  private applyRemoteCacheResults(
    task: Task,
    res: NativeCacheResult
  ): string | null {
    const terminalOutput = this.cache.applyRemoteCacheResults(
      getTaskHash(task),
      res,
      task.outputs
    );
    if (terminalOutput === null) {
      output.warn({
        title: `Ignoring the remote cache result for ${task.id}`,
        bodyLines: [
          'One of its outputs is a symlink, or contains a symlink that points outside the workspace.',
        ],
      });
    }
    return terminalOutput;
  }

  async put(
    task: Task,
    terminalOutput: string,
    outputs: string[],
    code: number
  ) {
    const hash = getTaskHash(task);
    // Pin before the write, because a put in this or another Nx process can
    // evict this entry for size while its upload is still reading it.
    this.cache.pin([hash], PIN_HOLDER);
    try {
      const written = await tryAndRetry(async () =>
        this.cache.put(hash, terminalOutput, outputs, code)
      );
      await this.finishPut(task, terminalOutput, code, written);
      return written.files;
    } finally {
      this.cache.unpin([hash], PIN_HOLDER);
    }
  }

  /**
   * What follows a task's local cache write: the outputs notice, the warning
   * for linked outputs, and the remote upload
   */
  async finishPut(
    task: Task,
    terminalOutput: string,
    code: number,
    {
      expandedOutputs,
      outputsBelowALink,
    }: Pick<CachedOutputs, 'expandedOutputs' | 'outputsBelowALink'>,
    upload = true
  ): Promise<void> {
    const hash = getTaskHash(task);
    // Notify TaskIOService of actual output files
    getTaskIOService().notifyTaskOutputs(task.id, expandedOutputs);

    if (outputsBelowALink.length > 0) {
      output.warn({
        title: `Not caching ${task.id}`,
        bodyLines: [
          'These outputs are inside a symlinked directory, so they cannot be cached:',
          ...outputsBelowALink.map((o) => `- ${o}`),
        ],
      });
      return;
    }

    const remoteCache = this.remoteCache;
    if (!remoteCache || !upload) {
      return;
    }

    // The upload gets its own retry loop, separate from the local write above,
    // so a failing cache server no longer re-runs the local write six times.
    // The catch sits outside tryAndRetry rather than inside it, so transient
    // failures are still retried and only the final rejection degrades to a
    // skipped upload.
    try {
      await tryAndRetry(async () =>
        remoteCache.store(hash, this.cache.cacheDirectory, terminalOutput, code)
      );
    } catch (e) {
      handleRemoteCacheError(e, 'write to', task);
    }
  }

  /**
   * Register terminal outputs that were written outside of `put` — uncacheable
   * tasks, and cacheable ones run with `--skip-nx-cache`. `removeOldCacheRecords`
   * only collects hashes it finds in the database, so without this the files
   * would never be cleaned up.
   */
  recordTerminalOutputs(records: { hash: string; size: number }[]) {
    this.cache.recordTerminalOutputs(records);
  }

  copyFilesFromCache(_: string, cachedResult: CachedResult, outputs: string[]) {
    return tryAndRetry(async () =>
      this.cache.copyFilesFromCache(cachedResult, outputs)
    );
  }

  /**
   * `copyFilesFromCache` for many tasks in one native call, which restores
   * them in parallel. If it fails, each is restored on its own, with retries.
   */
  async copyFilesFromCacheBatch(
    entries: { cachedResult: CachedResult; outputs: string[] }[]
  ) {
    try {
      return this.cache.copyFilesFromCacheBatch(entries);
    } catch {
      return Promise.all(
        entries.map(({ cachedResult, outputs }) =>
          this.copyFilesFromCache('', cachedResult, outputs)
        )
      );
    }
  }

  removeOldCacheRecords() {
    return this.cache.removeOldCacheRecords();
  }

  temporaryOutputPath(task: Task) {
    return this.cache.getTaskOutputsPath(getTaskHash(task));
  }

  private async getRemoteCache(): Promise<RemoteCacheV2 | null> {
    if (this.remoteCachePromise) {
      return this.remoteCachePromise;
    }

    this.remoteCachePromise = this._getRemoteCache();
    return this.remoteCachePromise;
  }

  private async _getRemoteCache(): Promise<RemoteCacheV2 | null> {
    if (this.options.skipRemoteCache) {
      output.warn({
        title: 'Remote Cache Disabled',
        bodyLines: [
          'Nx will continue running, but nothing will be written or read from the remote cache.',
        ],
      });
      return null;
    }

    const nxJson = readNxJson();
    if (isNxCloudUsed(nxJson)) {
      const options = getCloudOptions();
      try {
        const { nxCloudClient } = await verifyOrUpdateNxCloudClient(options);
        if (nxCloudClient.getRemoteCache) {
          return nxCloudClient.getRemoteCache();
        } else if (this.options.nxCloudRemoteCache) {
          // old nx cloud instance
          return await RemoteCacheV2.fromCacheV1(
            this.options.nxCloudRemoteCache
          );
        }
      } catch (e) {
        if (e instanceof NxCloudClientUnavailableError) {
          output.warn({
            title:
              'No existing Nx Cloud client and failed to download new version.',
            bodyLines: [
              'Nx will continue running, but nothing will be written or read from the remote cache.',
            ],
          });
        } else {
          throw e;
        }
      }
    }

    return (
      (await this.getS3Cache()) ??
      (await this.getSharedCache()) ??
      (await this.getGcsCache()) ??
      (await this.getAzureCache()) ??
      this.getHttpCache() ??
      null
    );
  }

  private async getS3Cache(): Promise<RemoteCacheV2 | null> {
    const cache = await this.resolveRemoteCache('@nx/s3-cache');
    if (cache) return cache;
    return this.resolveRemoteCache('@nx/powerpack-s3-cache');
  }

  private async getSharedCache(): Promise<RemoteCacheV2 | null> {
    const cache = await this.resolveRemoteCache('@nx/shared-fs-cache');
    if (cache) return cache;
    return this.resolveRemoteCache('@nx/powerpack-shared-fs-cache');
  }

  private async getGcsCache(): Promise<RemoteCacheV2 | null> {
    const cache = await this.resolveRemoteCache('@nx/gcs-cache');
    if (cache) return cache;
    return this.resolveRemoteCache('@nx/powerpack-gcs-cache');
  }

  private async getAzureCache(): Promise<RemoteCacheV2 | null> {
    const cache = await this.resolveRemoteCache('@nx/azure-cache');
    if (cache) return cache;
    return this.resolveRemoteCache('@nx/powerpack-azure-cache');
  }

  private getHttpCache(): RemoteCacheV2 | null {
    if (process.env.NX_SELF_HOSTED_REMOTE_CACHE_SERVER) {
      if (IS_WASM) {
        logger.warn(
          'The HTTP remote cache is not yet supported in the wasm build of Nx.'
        );
        return null;
      }
      // The cache request runs in Rust (reqwest), which honors
      // NODE_TLS_REJECT_UNAUTHORIZED but bypasses Node's TLS stack, so Node's own
      // insecure-TLS warning never fires for it. Re-emit Node's warning here.
      if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') {
        process.emitWarning(
          "Setting the NODE_TLS_REJECT_UNAUTHORIZED environment variable to '0' makes TLS connections and HTTPS requests insecure by disabling certificate verification."
        );
      }
      return new HttpRemoteCache();
    }
    return null;
  }

  private async resolveRemoteCache(pkg: string): Promise<RemoteCacheV2 | null> {
    let getRemoteCache = null;
    try {
      getRemoteCache = (await handleImport(this.resolvePackage(pkg)))
        .getRemoteCache;
    } catch {
      return null;
    }
    return getRemoteCache();
  }

  private resolvePackage(pkg: string) {
    return resolveInstalledPackage(pkg, [
      process.cwd(),
      workspaceRoot,
      __dirname,
    ]);
  }

  private assertCacheIsValid() {
    // User has customized the cache directory - this could be because they
    // are using a shared cache in the custom directory. The db cache is not
    // stored in the cache directory, and is keyed by machine ID so they would
    // hit issues. If we detect this, we can create a fallback db cache in the
    // custom directory, and check if the entries are there when the main db
    // cache misses.
    if (isCI() && !this.cache.checkCacheFsInSync()) {
      const warningLines = [
        `Nx found unrecognized artifacts in the cache directory and will not be able to use them.`,
        `Nx can only restore artifacts it has metadata about.`,
        `Read about this warning and how to address it here: https://nx.dev/troubleshooting/unknown-local-cache`,
        ``,
      ];
      output.warn({
        title: 'Unrecognized Cache Artifacts',
        bodyLines: warningLines,
      });
    }
  }
}

/**
 * @deprecated Use the {@link DbCache} class instead. This will be removed in Nx 21.
 */
export class Cache {
  root = workspaceRoot;
  cachePath = this.createCacheDir();
  terminalOutputsDir = this.createTerminalOutputsDir();

  constructor(private readonly options: DefaultTasksRunnerOptions) {
    if (this.options.skipRemoteCache) {
      output.warn({
        title: 'Remote Cache Disabled',
        bodyLines: [
          'Nx will continue running, but nothing will be written or read from the remote cache.',
        ],
      });
    }
  }

  removeOldCacheRecords() {
    /**
     * Even though spawning a process is fast, we don't want to do it every time
     * the user runs a command. Instead, we want to do it once in a while.
     */
    const shouldSpawnProcess = Math.floor(Math.random() * 50) === 1;
    if (shouldSpawnProcess) {
      const scriptPath = require.resolve('./remove-old-cache-records.js');
      try {
        const p = spawn('node', [scriptPath, `${this.cachePath}`], {
          stdio: 'ignore',
          detached: true,
          shell: false,
          windowsHide: true,
        });
        p.unref();
      } catch (e) {
        console.log(`Unable to start remove-old-cache-records script:`);
        console.log(e instanceof Error ? e.message : e);
      }
    }
  }

  async get(task: Task): Promise<CachedResult | null> {
    const res = await this.getFromLocalDir(task);

    if (res) {
      await this.assertLocalCacheValidity(task);
      return { ...res, remote: false };
    } else if (this.options.remoteCache && !this.options.skipRemoteCache) {
      // didn't find it locally but we have a remote cache
      // attempt remote cache
      try {
        await this.options.remoteCache.retrieve(
          getTaskHash(task),
          this.cachePath
        );
      } catch (e) {
        handleRemoteCacheError(e, 'read from', task);
        return null;
      }
      // try again from local cache
      const res2 = await this.getFromLocalDir(task);
      return res2 ? { ...res2, remote: true } : null;
    } else {
      return null;
    }
  }

  async getBatch(
    tasks: Task[]
  ): Promise<Map<string, CachedResult & { remote: boolean }>> {
    // Legacy file-based cache has no native batch support — loop in parallel.
    const results = new Map<string, CachedResult & { remote: boolean }>();
    const entries = await Promise.all(
      tasks.map(async (t) => ({ task: t, res: await this.get(t) }))
    );
    for (const { task, res } of entries) {
      if (res) results.set(getTaskHash(task), res);
    }
    return results;
  }

  async put(
    task: Task,
    terminalOutput: string | null,
    outputs: string[],
    code: number
  ) {
    await tryAndRetry(async () => {
      /**
       * This is the directory with the cached artifacts
       */
      const hash = getTaskHash(task);
      const td = join(this.cachePath, hash);
      const tdCommit = join(this.cachePath, `${hash}.commit`);

      // might be left overs from partially-completed cache invocations
      await this.remove(tdCommit);
      await this.remove(td);

      await mkdir(td, { recursive: true });
      await writeFile(
        join(td, 'terminalOutput'),
        terminalOutput ?? 'no terminal output'
      );

      await mkdir(join(td, 'outputs'));
      const expandedOutputs = await this.expandOutputsInWorkspace(outputs);

      await Promise.all(
        expandedOutputs.map(async (f) => {
          const src = join(this.root, f);
          if (existsSync(src)) {
            const cached = join(td, 'outputs', f);
            await this.copy(src, cached);
          }
        })
      );
      // we need this file to account for partial writes to the cache folder.
      // creating this file is atomic, whereas creating a folder is not.
      // so if the process gets terminated while we are copying stuff into cache,
      // the cache entry won't be used.
      await writeFile(join(td, 'code'), code.toString());
      await writeFile(join(td, 'source'), await getCurrentMachineId());
      await writeFile(tdCommit, 'true');

      if (terminalOutput) {
        const outputPath = this.temporaryOutputPath(task);
        await writeFile(outputPath, terminalOutput);
      }
    });

    const remoteCache = this.options.remoteCache;
    if (!remoteCache || this.options.skipRemoteCache) {
      return;
    }

    // Kept out of the tryAndRetry above so a failing cache server no longer
    // re-copies every output into the local cache on each attempt, and so the
    // catch can degrade the final rejection to a skipped upload.
    try {
      await tryAndRetry(async () =>
        remoteCache.store(getTaskHash(task), this.cachePath)
      );
    } catch (e) {
      handleRemoteCacheError(e, 'write to', task);
    }
  }

  async copyFilesFromCache(
    hash: string,
    cachedResult: CachedResult,
    outputs: string[]
  ) {
    return tryAndRetry(async () => {
      const expandedOutputs = await this.expandOutputsInCache(
        outputs,
        cachedResult
      );
      await Promise.all(
        expandedOutputs.map(async (f) => {
          const cached = join(cachedResult.outputsPath, f);
          if (existsSync(cached)) {
            const src = join(this.root, f);
            await this.remove(src);
            await this.copy(cached, src);
          }
        })
      );
    });
  }

  temporaryOutputPath(task: Task) {
    return join(this.terminalOutputsDir, getTaskHash(task));
  }

  /**
   * No-op: the legacy cache has no database to record against, and its
   * collection is directory-based rather than driven by cache records.
   */
  recordTerminalOutputs(_records: { hash: string; size: number }[]) {}

  private async expandOutputsInWorkspace(outputs: string[]) {
    return this._expandOutputs(outputs, workspaceRoot);
  }

  private async expandOutputsInCache(
    outputs: string[],
    cachedResult: CachedResult
  ) {
    return this._expandOutputs(outputs, cachedResult.outputsPath);
  }

  private async _expandOutputs(
    outputs: string[],
    cwd: string
  ): Promise<string[]> {
    const { expandOutputs } = require('../native');
    performance.mark('expandOutputs:start');
    const results = expandOutputs(cwd, outputs);
    performance.mark('expandOutputs:end');
    performance.measure(
      'expandOutputs',
      'expandOutputs:start',
      'expandOutputs:end'
    );

    return results;
  }

  private async copy(src: string, destination: string): Promise<void> {
    const { copy } = require('../native');
    // 'cp -a /path/dir/ dest/' operates differently to 'cp -a /path/dir dest/'
    // --> which means actual build works but subsequent populate from cache (using cp -a) does not
    // --> the fix is to remove trailing slashes to ensure consistent & expected behaviour
    src = src.replace(/[\/\\]$/, '');

    return new Promise((res, rej) => {
      try {
        copy(src, destination);
        res();
      } catch (e) {
        rej(e);
      }
    });
  }

  private async remove(path: string): Promise<void> {
    const { remove } = require('../native');
    return new Promise((res, rej) => {
      try {
        remove(path);
        res();
      } catch (e) {
        rej(e);
      }
    });
  }

  private async getFromLocalDir(task: Task) {
    const hash = getTaskHash(task);
    const tdCommit = join(this.cachePath, `${hash}.commit`);
    const td = join(this.cachePath, hash);

    if (existsSync(tdCommit)) {
      const terminalOutput = await readFile(
        join(td, 'terminalOutput'),
        'utf-8'
      );
      let code = 0;
      try {
        code = Number(await readFile(join(td, 'code'), 'utf-8'));
      } catch {}

      return {
        terminalOutput,
        outputsPath: join(td, 'outputs'),
        code,
      };
    } else {
      return null;
    }
  }

  private async assertLocalCacheValidity(task: Task) {
    const td = join(this.cachePath, getTaskHash(task));
    let sourceMachineId = null;
    try {
      sourceMachineId = await readFile(join(td, 'source'), 'utf-8');
    } catch {}

    if (sourceMachineId && sourceMachineId != (await getCurrentMachineId())) {
      if (
        process.env.NX_REJECT_UNKNOWN_LOCAL_CACHE != '0' &&
        process.env.NX_REJECT_UNKNOWN_LOCAL_CACHE != 'false'
      ) {
        const error = [
          `Invalid Cache Directory for Task "${task.id}"`,
          `The local cache artifact in "${td}" was not generated on this machine.`,
          `As a result, the cache's content integrity cannot be confirmed, which may make cache restoration potentially unsafe.`,
          `If your machine ID has changed since the artifact was cached, run "nx reset" to fix this issue.`,
          `Read about the error and how to address it here: https://nx.dev/troubleshooting/unknown-local-cache`,
          ``,
        ].join('\n');
        throw new Error(error);
      }
    }
  }

  private createCacheDir() {
    mkdirSync(cacheDir, { recursive: true });
    return cacheDir;
  }

  private createTerminalOutputsDir() {
    const path = join(this.cachePath, 'terminalOutputs');
    mkdirSync(path, { recursive: true });
    return path;
  }
}

/**
 * Whether a remote cache failure should stop the run rather than degrade to a
 * cache miss.
 *
 * The classification is made in Rust, in
 * `packages/nx/src/native/cache/errors.rs`. It crosses the napi boundary on
 * `error.code` because napi's `Status` is a closed enum with no room for a
 * custom code, so `InvalidArg` is what marks a failure as fatal: bad
 * credentials, a misconfigured endpoint, an artifact that tried to write
 * outside the cache directory, or a local disk failure.
 *
 * Anything else — including errors from a third-party remote cache
 * implementation, which carry no napi code — is treated as recoverable. Losing
 * the cache costs time, never correctness, because the task is simply rebuilt.
 */
function isFatalRemoteCacheError(e: unknown): boolean {
  return (e as { code?: string } | null)?.code === 'InvalidArg';
}

/**
 * Degrade a remote cache failure to a miss, or rethrow it if it is fatal.
 *
 * Warns per failure rather than once per run: when only some tasks lose the
 * cache, which ones they were is the useful part.
 */
function handleRemoteCacheError(
  e: unknown,
  operation: 'read from' | 'write to',
  task: Task
): void {
  if (isFatalRemoteCacheError(e)) {
    throw e;
  }
  output.warn({
    title: `Failed to ${operation} the remote cache for ${task.id}`,
    bodyLines: [
      e instanceof Error ? e.message : String(e),
      '',
      operation === 'read from'
        ? 'The task will be run locally instead.'
        : 'The task is cached locally, but other machines will not get a cache hit for it.',
    ],
  });
}

function tryAndRetry<T>(fn: () => Promise<T>): Promise<T> {
  let attempts = 0;
  // Generate a random number between 2 and 4 to raise to the power of attempts
  const baseExponent = Math.random() * 2 + 2;
  const baseTimeout = 15;
  const _try = async () => {
    try {
      attempts++;
      return await fn();
    } catch (e) {
      // Max time is 15 * (4 + 4² + 4³ + 4⁴ + 4⁵) = 20460ms
      if (attempts === 6) {
        // After enough attempts, throw the error
        throw e;
      }
      await new Promise((res) =>
        setTimeout(res, baseTimeout * baseExponent ** attempts)
      );
      return await _try();
    }
  };
  return _try();
}

/**
 * Resolves the max cache size from environment variable or nx.json configuration
 * and converts it to a number of bytes.
 *
 * @param nxJson The nx.json configuration object
 * @returns The resolved max cache size in bytes
 */
export function resolveMaxCacheSize(nxJson: NxJsonConfiguration): number {
  const rawMaxCacheSize = process.env.NX_MAX_CACHE_SIZE ?? nxJson.maxCacheSize;
  return rawMaxCacheSize !== undefined
    ? parseMaxCacheSize(rawMaxCacheSize)
    : getDefaultMaxCacheSize(cacheDir);
}

/**
 * Converts a string representation of a max cache size to a number.
 *
 * e.g. '1GB' -> 1024 * 1024 * 1024
 *      '1MB' -> 1024 * 1024
 *      '1KB' -> 1024
 *
 * @param maxCacheSize Max cache size as specified in nx.json
 */
export function parseMaxCacheSize(maxCacheSize: string | number): number;
export function parseMaxCacheSize(
  maxCacheSize: string | number | null | undefined
): number | undefined;
export function parseMaxCacheSize(
  maxCacheSize: string | number | null | undefined
): number | undefined {
  if (maxCacheSize === null || maxCacheSize === undefined) {
    return undefined;
  }
  let regexResult = maxCacheSize
    // Covers folks who accidentally specify as a number rather than a string
    .toString()
    // Match a number followed by an optional unit (KB, MB, GB), with optional whitespace between the number and unit
    .match(/^(?<size>[\d|.]+)\s?((?<unit>[KMG]?B)?)$/);
  if (!regexResult?.groups) {
    throw new Error(
      `Invalid max cache size specified in nx.json: ${maxCacheSize}. Must be a number followed by an optional unit (KB, MB, GB)`
    );
  }
  let sizeString = regexResult.groups.size;
  let unit = regexResult.groups.unit;
  if ([...sizeString].filter((c) => c === '.').length > 1) {
    throw new Error(
      `Invalid max cache size specified in nx.json: ${maxCacheSize} (multiple decimal points in size)`
    );
  }
  let size = parseFloat(sizeString);
  if (isNaN(size)) {
    throw new Error(
      `Invalid max cache size specified in nx.json: ${maxCacheSize} (${sizeString} is not a number)`
    );
  }
  switch (unit) {
    case 'KB':
      return size * 1024;
    case 'MB':
      return size * 1024 * 1024;
    case 'GB':
      return size * 1024 * 1024 * 1024;
    default:
      return size;
  }
}

export function formatCacheSize(maxCacheSize: number, decimals = 2): string {
  const exponents = ['B', 'KB', 'MB', 'GB'];
  let exponent = 0;
  let size = maxCacheSize;
  while (size >= 1024 && exponent < exponents.length - 1) {
    size /= 1024;
    exponent++;
  }
  return `${size.toFixed(decimals)} ${exponents[exponent]}`;
}
