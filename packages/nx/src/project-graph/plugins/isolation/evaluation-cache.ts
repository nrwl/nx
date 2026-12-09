import {
  type BigIntStats,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import type { PluginConfiguration } from '../../../config/nx-json';
import { hashDaemonClientEnv } from '../../../daemon/client/daemon-environment';
import { hashArray, hashObject } from '../../../hasher/file-hasher';
import { isReflectedDaemonEnvVar } from '../../../native';
import { workspaceDataDirectory } from '../../../utils/cache-directory';
import { readJsonFile, writeJsonFile } from '../../../utils/fileutils';
import { logger } from '../../../utils/logger';
import { NX_TMP_DIR } from '../../../utils/nx-tmp-dir';
import { canonicalDir } from '../../../utils/owned-private-dir';
import { nxVersion } from '../../../utils/versions';
import { globWithWorkspaceContext } from '../../../utils/workspace-context';
import type { CreateNodesContext, CreateNodesResult } from '../public-api';
import type { EnvReads } from './env-reads';
import { PACKAGE_MANAGER_ENV } from '../../../utils/host-value';
import { hostPackageManager, READ_LOG_DIR } from './read-tracing';

/**
 * Reuses an isolated plugin's last `createNodes` results while nothing it
 * depended on has changed, so the plugin is not called and its worker is not
 * started. What it depended on:
 *
 * - the plugin's identity and options, `nx.json`, the `NX_*` environment and
 *   the variables the worker read, or the whole environment once it enumerated
 *   it or started a child, less the variables that never reach the daemon;
 * - the exact config files its pattern matched;
 * - which files git does not ignore under each config file's directory and
 *   each project root it produced (names only);
 * - every file the worker and its children opened for reading while loading
 *   the plugin and during the call, by fingerprint;
 * - whether each path they checked with `stat` or `access` exists, and as
 *   what;
 * - the entry names of every directory they listed, but not those entries'
 *   contents unless they were also read.
 *
 * A plugin's own result cache answers unchanged projects without reading
 * their inputs, so one call's reads cover only what it re-evaluated. Inputs
 * therefore carry forward from the previous entry, and the first entry comes
 * from a call made with plugin caches off. Carrying forward holds only while
 * every call that filled those caches was recorded here, so a call that does
 * not store deletes the entry. The entry also fingerprints the cache files as
 * its last call left them, which catches a process that never comes through
 * here. Either way, the next call runs with plugin caches off. The cache files
 * are not inputs, because every call rewrites them.
 */

type CreateNodesResults = Array<
  readonly [plugin: string, file: string, result: CreateNodesResult]
>;

interface EvaluationEntry {
  configFiles: string[];
  listingHash: string;
  inputs: Array<[path: string, fingerprint: string]>;
  listings: Array<[dir: string, names: string]>;
  probes: Array<[path: string, kind: string]>;
  env: EnvReads;
  /** The plugin's own cache files, as the call that stored this entry left them. */
  pluginCaches: Array<[path: string, fingerprint: string]>;
  results: CreateNodesResults;
}

/** What one call touched: files it read, directories it listed, files it wrote. */
export interface CallTrace {
  reads: string[];
  listings: string[];
  /** Paths it checked for with `stat` or `access` without reading them. */
  probes: string[];
  writes: string[];
  /** Whether it started a child process, whose environment reads go untraced. */
  spawned: boolean;
}

/** A traced call's file activity and the environment variables it read. */
export interface CallReads extends CallTrace {
  env: EnvReads;
}

export interface TraceMarkers {
  logPath: string;
  /** The worker's entry script. Its absence means tracing never started. */
  workerScript: string;
}

const CACHE_DIR = join(workspaceDataDirectory, 'plugin-evaluations');

let stamps = 0;

/**
 * The filesystem clock's current time. File times come from a coarser clock
 * than `performance`, so only this can say whether a write followed it.
 */
export function startStamp(): bigint | null {
  const path = join(CACHE_DIR, `.stamp-${process.pid}-${stamps++}`);
  try {
    mkdirSync(CACHE_DIR, { recursive: true });
    writeFileSync(path, '');
    return statSync(path, { bigint: true }).mtimeNs;
  } catch {
    return null;
  } finally {
    rmSync(path, { force: true });
  }
}
const caseInsensitive = process.platform === 'win32';

function samePath(a: string, b: string): boolean {
  return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isUnder(path: string, dir: string): boolean {
  const p = caseInsensitive ? path.toLowerCase() : path;
  const d = caseInsensitive ? dir.toLowerCase() : dir;
  return p === d || p.startsWith(d.endsWith(sep) ? d : d + sep);
}

/**
 * A hardlinked file's ctime moves whenever any link to it is added or removed,
 * anywhere on the machine, as pnpm does with its store on every install. Its
 * own writes still move its mtime.
 */
function ownCtime(s: BigIntStats): bigint | null {
  return s.isFile() && s.nlink > 1n ? null : s.ctimeNs;
}

function describe(s: BigIntStats): string {
  return `${s.ino}:${s.size}:${s.mtimeNs}:${ownCtime(s) ?? '-'}`;
}

function fingerprint(path: string): string {
  try {
    return describe(statSync(path, { bigint: true }));
  } catch {
    return '-';
  }
}

/**
 * What the path is, as `stat` reports it: `f`ile, `d`irectory, `o`ther or `-`
 * for absent. A symlink adds its target, because resolving it, as `require`
 * does, reads the link rather than checking it.
 */
function existence(path: string): string {
  let kind: string;
  try {
    const s = statSync(path);
    kind = s.isFile() ? 'f' : s.isDirectory() ? 'd' : 'o';
  } catch {
    kind = '-';
  }
  try {
    return lstatSync(path).isSymbolicLink()
      ? `${kind}>${readlinkSync(path)}`
      : kind;
  } catch {
    return kind;
  }
}

/** The directory's entry names, or `-` when it cannot be listed. */
function listingFingerprint(dir: string): string {
  try {
    return hashArray(readdirSync(dir).sort());
  } catch {
    return '-';
  }
}

// nx's own state: the temp root (node's compile cache, native binding copies,
// re-signed binaries), ~/.nx (its database), the daemon's directory and the
// worker read logs. Derived from inputs already recorded, and rewritten as nx
// runs.
const derivedDirs = [
  NX_TMP_DIR,
  join(homedir(), '.nx'),
  join(workspaceDataDirectory, 'd'),
  READ_LOG_DIR,
].flatMap((dir) => [dir, canonicalDir(dir)]);

/** The workspace context's file index, which nx keeps, not the plugin. */
function isWorkspaceIndex(path: string): boolean {
  return (
    isUnder(path, workspaceDataDirectory) &&
    basename(path).startsWith('nx_files')
  );
}

function isPluginCache(path: string): boolean {
  return isUnder(path, workspaceDataDirectory) && !isWorkspaceIndex(path);
}

/** A plugin cache file's fingerprint, or `null` for a directory, which every write to it touches. */
function cacheFingerprint(path: string): string | null {
  try {
    const s = statSync(path, { bigint: true });
    return s.isDirectory() ? null : describe(s);
  } catch {
    return '-';
  }
}

/**
 * A plugin cache file the call read, or found by checking, that no recorded
 * call left behind. `canCarryForward` only vouches for the files in
 * `pluginCaches`, so another file's contents may stand in for reads the entry
 * never saw.
 */
function unrecordedPluginCache(
  previous: EvaluationEntry,
  call: CallReads
): string | undefined {
  const known = new Set(previous.pluginCaches.map(([path]) => path));
  const written = new Set(call.writes);
  const unknown = (path: string) => isPluginCache(path) && !known.has(path);
  return (
    call.reads.find((path) => unknown(path) && existence(path)[0] !== 'd') ??
    call.probes.find(
      (path) =>
        unknown(path) && !written.has(path) && existence(path)[0] === 'f'
    )
  );
}

/** Files that change for reasons unrelated to what a plugin computes. */
function isNoise(path: string): boolean {
  if (derivedDirs.some((dir) => isUnder(path, dir))) {
    return true;
  }
  return (
    process.platform !== 'win32' &&
    ['/dev', '/proc', '/sys'].some((dir) => isUnder(path, dir))
  );
}

/**
 * The reads and listings attributed to one call: everything before the first
 * call marker, which is the worker loading the plugin, plus everything between
 * this call's markers. `null` when the trace cannot be trusted to be complete.
 */
export function readCallTrace(
  markers: TraceMarkers,
  traceId: string
): CallTrace | null {
  return readTrace(markers, traceId);
}

/**
 * The reads and listings of the worker loading the plugin, up to the first call
 * marker. Read once the load has answered, so everything that shaped the answer
 * is already in the log.
 */
export function readLoadTrace(markers: TraceMarkers): CallTrace | null {
  return readTrace(markers, null);
}

function readTrace(
  markers: TraceMarkers,
  traceId: string | null
): CallTrace | null {
  let lines: string[];
  try {
    lines = readFileSync(markers.logPath, 'utf8').split('\n');
  } catch {
    return null;
  }
  const reads = new Set<string>();
  const listings = new Set<string>();
  const probes = new Set<string>();
  const writes = new Set<string>();
  let spawned = false;
  // Reads before any call marker are the worker loading the plugin.
  let phase: 'load' | 'other' | 'call' | 'done' = 'load';
  let sawWorkerScript = false;
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith('!begin ')) {
      if (traceId === null) break;
      if (line === `!begin ${traceId}`) phase = 'call';
      else if (phase === 'load') phase = 'other';
      continue;
    }
    if (line.startsWith('!end ')) {
      if (line === `!end ${traceId}`) phase = 'done';
      continue;
    }
    if (phase !== 'load' && phase !== 'call') continue;
    // A path that is not UTF-8 would be fingerprinted under the wrong name.
    if (line.includes('\uFFFD')) {
      logger.verbose(
        `[plugin-evaluation-cache] untraced: a logged path is not valid UTF-8`
      );
      return null;
    }
    if (line.startsWith('!untraced ')) {
      logger.verbose(`[plugin-evaluation-cache] untraced: ${line.slice(10)}`);
      return null;
    }
    if (line.startsWith('!list ')) {
      const dir = resolve(line.slice(6));
      if (!isNoise(dir)) listings.add(dir);
      continue;
    }
    if (line.startsWith('!probe ')) {
      const path = resolve(line.slice(7));
      if (!isNoise(path)) probes.add(path);
      continue;
    }
    if (line.startsWith('!write ')) {
      const path = resolve(line.slice(7));
      if (!isNoise(path)) writes.add(path);
      continue;
    }
    if (line.startsWith('!exec ')) {
      spawned = true;
      continue;
    }
    const path = resolve(line);
    if (samePath(path, markers.workerScript)) sawWorkerScript = true;
    if (!isNoise(path)) reads.add(path);
  }
  const finished = traceId === null || phase === 'done';
  return sawWorkerScript && finished
    ? {
        reads: [...reads],
        listings: [...listings],
        probes: [...probes],
        writes: [...writes],
        spawned,
      }
    : null;
}

function identityOf(
  name: string,
  index: number | undefined,
  plugin: PluginConfiguration
): string[] {
  const config = typeof plugin === 'string' ? { plugin } : plugin;
  return [
    nxVersion,
    process.platform,
    name,
    String(index ?? ''),
    JSON.stringify([
      config?.plugin,
      config?.options,
      config?.include,
      config?.exclude,
    ]),
  ];
}

function nxEnv(): string[] {
  return Object.keys(process.env)
    .filter((k) => k.startsWith('NX_'))
    .sort()
    .map((k) => `${k}=${process.env[k]}`);
}

/** This process's values of what the plugin read. */
function envInputs(env: EnvReads): string[] {
  if (env.all) {
    return env.names.includes(PACKAGE_MANAGER_ENV)
      ? [hashDaemonClientEnv(), JSON.stringify(hostPackageManager())]
      : [hashDaemonClientEnv()];
  }
  return [...new Set(env.names)]
    .filter(isReflectedDaemonEnvVar)
    .sort()
    .map((k) => JSON.stringify([k, envValue(k)]));
}

/** This process's value of `name`, or the value the host passes traced workers. */
function envValue(name: string): unknown {
  return name === PACKAGE_MANAGER_ENV
    ? hostPackageManager()
    : (process.env[name] ?? null);
}

/** What a call read, counting a child it started as reading everything. */
function envOf(call: CallReads): EnvReads {
  return call.spawned ? { ...call.env, all: true } : call.env;
}

function mergeEnvReads(a: EnvReads | undefined, b: EnvReads): EnvReads {
  return a
    ? { names: [...new Set([...a.names, ...b.names])], all: a.all || b.all }
    : b;
}

type Fingerprints = Pick<EvaluationEntry, 'inputs' | 'listings' | 'probes'>;

/** Whether every recorded file, listing and probed path still matches. */
function unchanged(
  plugin: string,
  { inputs, listings, probes }: Fingerprints
): boolean {
  for (const [path, fp] of inputs) {
    if (fingerprint(path) !== fp) {
      logger.verbose(`[plugin-evaluation-cache] ${plugin}: ${path} changed`);
      return false;
    }
  }
  for (const [dir, names] of listings) {
    if (listingFingerprint(dir) !== names) {
      logger.verbose(
        `[plugin-evaluation-cache] ${plugin}: ${dir} entries changed`
      );
      return false;
    }
  }
  for (const [path, kind] of probes) {
    if (existence(path) !== kind) {
      logger.verbose(
        `[plugin-evaluation-cache] ${plugin}: ${path} was added, removed or replaced`
      );
      return false;
    }
  }
  return true;
}

/**
 * Fingerprints what a traced run read, listed and probed, or `null` when any of
 * it changed at or after `startedNs`, because the run may have seen either
 * version.
 */
function fingerprintTrace(
  plugin: string,
  paths: ReadonlySet<string>,
  dirs: Iterable<string>,
  probed: Iterable<string>,
  written: ReadonlySet<string>,
  startedNs: bigint
): Fingerprints | null {
  const changed = (path: string) => {
    logger.verbose(
      `[plugin-evaluation-cache] not caching ${plugin}: ${path} changed while it ran`
    );
    return null;
  };
  const changedDuringCall = (s: BigIntStats) =>
    s.mtimeNs >= startedNs || (ownCtime(s) ?? 0n) >= startedNs;

  // Creating or removing a path touches its nearest surviving ancestor.
  const addedOrRemovedDuringCall = (path: string): boolean => {
    for (let dir = dirname(path); ; dir = dirname(dir)) {
      try {
        return changedDuringCall(statSync(dir, { bigint: true }));
      } catch {
        if (dirname(dir) === dir) return false;
      }
    }
  };

  const inputs: EvaluationEntry['inputs'] = [];
  const fingerprinted = new Set<string>();
  for (const path of [...paths].sort()) {
    let fp = '-';
    try {
      const s = statSync(path, { bigint: true });
      // Opening a directory is not reading its entries. Listing it is.
      if (s.isDirectory()) continue;
      if (changedDuringCall(s)) return changed(path);
      fp = describe(s);
    } catch {
      // Gone because the run removed what it wrote: absent is what it left.
      if (!written.has(path) && addedOrRemovedDuringCall(path))
        return changed(path);
    }
    inputs.push([path, fp]);
    fingerprinted.add(path);
  }

  const listings: EvaluationEntry['listings'] = [];
  for (const dir of [...dirs].sort()) {
    // Fingerprint before stat, so an entry added in between moves the mtime.
    const fp = listingFingerprint(dir);
    try {
      if (changedDuringCall(statSync(dir, { bigint: true })))
        return changed(dir);
    } catch {
      if (addedOrRemovedDuringCall(dir)) return changed(dir);
    }
    listings.push([dir, fp]);
  }

  const probes: EvaluationEntry['probes'] = [];
  for (const path of [...probed].sort()) {
    // A read already fingerprints more than whether the path exists.
    if (fingerprinted.has(path)) continue;
    // Before the check, so a path created in between moves the parent's mtime.
    const kind = existence(path);
    if (!written.has(path) && addedOrRemovedDuringCall(path))
      return changed(path);
    probes.push([path, kind]);
  }
  return { inputs, listings, probes };
}

/**
 * Reuses what an isolated plugin's worker answered when it loaded (its name,
 * hooks and createNodes pattern) while nothing it read or listed while loading
 * has changed, so a plugin whose hooks are all answered from cache never starts
 * a worker. Plugin caches are left out: they do not shape that answer.
 */
export class LoadResultCache<T> {
  private readonly cachePath: string;
  private readonly identity: string[];

  constructor(
    name: string,
    index: number | undefined,
    plugin: PluginConfiguration
  ) {
    this.identity = ['load', ...identityOf(name, index, plugin)];
    this.cachePath = join(CACHE_DIR, `${hashArray(this.identity)}.json`);
  }

  private key(env: EnvReads): string {
    return hashArray([...this.identity, ...nxEnv(), ...envInputs(env)]);
  }

  lookup(): T | null {
    let entry: Fingerprints & { key: string; env: EnvReads; result: T };
    try {
      entry = readJsonFile(this.cachePath);
    } catch {
      return null;
    }
    return entry.env &&
      entry.key === this.key(entry.env) &&
      unchanged(this.identity[3], entry)
      ? entry.result
      : null;
  }

  store(result: T, call: CallReads, startedNs: bigint): void {
    const fingerprints = fingerprintTrace(
      this.identity[3],
      new Set(call.reads.filter((p) => !isPluginCache(p))),
      call.listings.filter((d) => !isUnder(d, workspaceDataDirectory)),
      call.probes.filter((p) => !isPluginCache(p)),
      new Set(call.writes),
      startedNs
    );
    if (!fingerprints) return;
    mkdirSync(CACHE_DIR, { recursive: true });
    const env = envOf(call);
    writeJsonFile(this.cachePath, {
      key: this.key(env),
      env,
      ...fingerprints,
      result,
    });
  }
}

export class EvaluationCache {
  private readonly cachePath: string;
  private readonly identity: string[];

  constructor(
    name: string,
    index: number | undefined,
    plugin: PluginConfiguration
  ) {
    this.identity = identityOf(name, index, plugin);
    this.cachePath = join(CACHE_DIR, `${hashArray(this.identity)}.json`);
  }

  private key(context: CreateNodesContext, env: EnvReads): string {
    return hashArray([
      ...this.identity,
      context.workspaceRoot,
      hashObject(context.nxJsonConfiguration ?? {}),
      ...nxEnv(),
      ...envInputs(env),
    ]);
  }

  private async listingHash(
    workspaceRoot: string,
    configFiles: string[],
    results: CreateNodesResults
  ): Promise<string> {
    const roots = new Set<string>();
    for (const file of configFiles) roots.add(dirname(file));
    for (const [, , result] of results) {
      for (const root of Object.keys(result?.projects ?? {})) roots.add(root);
    }
    const patterns = [...roots]
      .sort()
      .map((r) => (r === '.' || r === '' ? '**/*' : `${r}/**/*`));
    const files = patterns.length
      ? await globWithWorkspaceContext(workspaceRoot, patterns)
      : [];
    return hashArray([...files].sort());
  }

  private readEntry(): (EvaluationEntry & { key: string }) | null {
    if (!existsSync(this.cachePath)) return null;
    try {
      return readJsonFile(this.cachePath);
    } catch {
      return null;
    }
  }

  /**
   * Whether the next call can carry this entry's inputs forward, or must run
   * with plugin caches off and build them again.
   */
  canCarryForward(): boolean {
    const entry = this.readEntry();
    if (!entry) return false;
    for (const [path, fp] of entry.pluginCaches) {
      if (fingerprint(path) !== fp) {
        logger.verbose(
          `[plugin-evaluation-cache] ${this.identity[2]}: ${path} was rewritten by a call this cache did not record`
        );
        return false;
      }
    }
    return true;
  }

  /** Drops the entry after a call that filled the plugin's caches without storing. */
  forget(): void {
    try {
      rmSync(this.cachePath, { force: true });
    } catch (e) {
      logger.verbose(
        `[plugin-evaluation-cache] ${this.identity[2]}: could not remove ${this.cachePath}: ${e}`
      );
    }
  }

  async lookup(
    configFiles: readonly string[],
    context: CreateNodesContext
  ): Promise<CreateNodesResults | null> {
    const entry = this.readEntry();
    if (!entry) return null;
    const files = [...configFiles].sort();
    if (!entry.env || entry.key !== this.key(context, entry.env)) {
      logger.verbose(
        `[plugin-evaluation-cache] ${this.identity[2]}: nx.json, the plugin's options or an environment variable it read changed`
      );
      return null;
    }
    if (
      entry.configFiles.length !== files.length ||
      entry.configFiles.some((f, i) => f !== files[i])
    ) {
      logger.verbose(
        `[plugin-evaluation-cache] ${this.identity[2]}: the matched config files changed`
      );
      return null;
    }
    if (!unchanged(this.identity[2], entry)) {
      return null;
    }
    const listing = await this.listingHash(
      context.workspaceRoot,
      files,
      entry.results
    );
    if (listing !== entry.listingHash) {
      logger.verbose(
        `[plugin-evaluation-cache] ${this.identity[2]}: files were added or removed under a project root`
      );
      return null;
    }
    return entry.results;
  }

  async store(
    configFiles: readonly string[],
    context: CreateNodesContext,
    results: CreateNodesResults,
    call: CallReads,
    callStartedNs: bigint,
    bypassedPluginCaches: boolean
  ): Promise<boolean> {
    const previous = bypassedPluginCaches ? null : this.readEntry();
    if (!bypassedPluginCaches && !previous) {
      // Nothing to carry forward, and plugin caches may have skipped reads.
      return false;
    }
    const unrecorded = previous && unrecordedPluginCache(previous, call);
    if (unrecorded) {
      logger.verbose(
        `[plugin-evaluation-cache] not caching: the plugin used ${unrecorded}, which a call this cache did not record may have filled`
      );
      return false;
    }
    const paths = new Set<string>();
    const pluginCaches = new Set<string>(call.writes.filter(isPluginCache));
    for (const path of call.reads) {
      if (isPluginCache(path)) {
        if (bypassedPluginCaches) {
          // Read with plugin caches off: a cache that ignores the switch, such
          // as gradle's or maven's, so this plugin's reads are never complete.
          logger.verbose(
            `[plugin-evaluation-cache] not caching: the plugin read ${path} with plugin caches off`
          );
          return false;
        }
        pluginCaches.add(path);
        continue;
      }
      paths.add(path);
    }
    for (const [path] of previous?.inputs ?? []) paths.add(path);
    for (const [path] of previous?.pluginCaches ?? []) pluginCaches.add(path);

    const probes = new Set<string>();
    for (const path of call.probes) {
      if (isPluginCache(path)) pluginCaches.add(path);
      else probes.add(path);
    }
    for (const [path] of previous?.probes ?? []) probes.add(path);

    const dirs = new Set<string>();
    for (const dir of call.listings) {
      // Plugin caches list their own directory as they rewrite it.
      if (!isUnder(dir, workspaceDataDirectory)) dirs.add(dir);
    }
    for (const [dir] of previous?.listings ?? []) dirs.add(dir);

    const fingerprints = fingerprintTrace(
      this.identity[2],
      paths,
      dirs,
      probes,
      new Set(call.writes),
      callStartedNs
    );
    if (!fingerprints) return false;
    const files = [...configFiles].sort();
    const env = mergeEnvReads(previous?.env, envOf(call));
    const entry: EvaluationEntry & { key: string } = {
      key: this.key(context, env),
      configFiles: files,
      listingHash: await this.listingHash(
        context.workspaceRoot,
        files,
        results
      ),
      ...fingerprints,
      env,
      pluginCaches: [...pluginCaches].sort().flatMap((path) => {
        const fp = cacheFingerprint(path);
        return fp ? [[path, fp] as [string, string]] : [];
      }),
      results,
    };
    mkdirSync(CACHE_DIR, { recursive: true });
    writeJsonFile(this.cachePath, entry);
    return true;
  }
}
