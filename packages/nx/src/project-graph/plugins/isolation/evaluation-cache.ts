import { type BigIntStats, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import type { PluginConfiguration } from '../../../config/nx-json';
import {
  hashDaemonClientEnv,
  hashProcessEnv,
} from '../../../daemon/client/daemon-environment';
import { isOnDaemon } from '../../../daemon/is-on-daemon';
import { hashArray, hashFile, hashObject } from '../../../hasher/file-hasher';
import {
  addedSince,
  CallTrace,
  changedStats,
  type HashedFiles,
  isReflectedDaemonEnvVar,
  listingFingerprints,
  pathKinds,
  pluginEntryStamp,
  ReadLog,
  type ReadTrace,
  type RecordingDirs,
  type RecordingOptions,
  startStamp as nativeStartStamp,
  type TouchedPaths,
} from '../../../native';
import { workspaceDataDirectory } from '../../../utils/cache-directory';
import { logger } from '../../../utils/logger';
import { NX_TMP_DIR } from '../../../utils/nx-tmp-dir';
import { canonicalDir } from '../../../utils/owned-private-dir';
import { nxVersion } from '../../../utils/versions';
import { globWithWorkspaceContext } from '../../../utils/workspace-context';
import { workspaceRoot } from '../../../utils/workspace-root';
import type {
  FileData,
  FileMap,
  ProjectGraph,
} from '../../../config/project-graph';
import type { RawProjectGraphDependency } from '../../project-graph-builder';
import type {
  CreateDependenciesContext,
  CreateMetadataContext,
  CreateNodesContext,
  CreateNodesResult,
  ProjectsMetadata,
} from '../public-api';
import type { EnvReads } from './env-reads';
import { PACKAGE_MANAGER_ENV } from '../../../utils/host-value';
import { withPluginCache } from './plugin-cache-db';
import { handOver } from './recordings';
import { hostPackageManager, READ_LOG_DIR } from './read-tracing';

/**
 * Reuses an isolated plugin's last result for each graph hook while nothing it
 * depended on has changed, so the plugin is not called and its worker is not
 * started. Every checkout of the workspace shares the entries, so a branch one
 * of them has built can hit in another. What a result depended on:
 *
 * - the plugin's identity and options, `nx.json` and the `NX_*` variables that
 *   reach the daemon, less the session and commit ones (`SESSION_VARS`,
 *   `COMMIT_VARS`);
 * - the variables the worker read, or once it enumerated them or started a
 *   child, the whole environment, less the session ones, the `NX_*` ones that
 *   never reach the daemon and, on the daemon, all others that never reach it;
 * - the hook's arguments: for `createNodes` the exact config files its pattern
 *   matched, and which files git does not ignore under each config file's
 *   directory and each project root it produced (names only); for
 *   `createDependencies` whichever of the project fields, the external nodes,
 *   the file names and the file hashes it read, and, for a plugin that replays
 *   createNodes state, the createNodes entry it replays; for `createMetadata`
 *   the graph;
 * - every file the worker and its children opened for reading while loading
 *   the plugin and during the call, by fingerprint, except that a
 *   `createDependencies` call that read which files to process records each
 *   of those it opened by the hash in the file map;
 * - whether each path they checked with `stat` or `access` exists, as what,
 *   and with which permissions, and for a file its fingerprint as if it were
 *   read, since a `stat` also reports its size and times;
 * - the entry names and kinds of every directory they listed or opened, but
 *   not those entries' contents unless they were also read.
 *
 * A plugin's own result cache answers unchanged projects without reading
 * their inputs, so one call's reads cover only what it re-evaluated. Inputs
 * therefore carry forward from the checkout's baseline, the last entry it
 * stored, and its first entry comes from a call made with plugin caches off.
 * Carrying forward holds only while every call that filled those caches was
 * recorded here, so a call that does not store drops the baseline. The baseline
 * also fingerprints the cache files as its call left them, which catches a
 * process that never comes through here. Either way, the next call runs with
 * plugin caches off. The cache files are not inputs, because every call
 * rewrites them. Nor is Nx's index of the workspace's files, which a worker
 * loads to glob or hash any of them and every edit changes. So a plugin must
 * open or report each file it depends on. A change to one it only hashes through
 * Nx is missed, as is a new file outside the project roots it only globs for.
 *
 * Entries hold in any checkout and on any machine, except one whose result
 * names the workspace root, which holds only under that root. Paths are stored
 * relative to the workspace or the home directory, or absolute otherwise. Each
 * file keeps its content hash, and each checkout keeps the stats it saw, which
 * are checked first.
 */

type CreateNodesResults = Array<
  readonly [plugin: string, file: string, result: CreateNodesResult]
>;

interface Fingerprints {
  inputs: Array<[path: string, fingerprint: string]>;
  listings: Array<[dir: string, names: string]>;
  probes: Array<[path: string, kind: string]>;
}

/** A traced call: what its worker touched and the environment variables it read. */
export interface CallReads {
  trace: CallTrace;
  env: EnvReads;
  /** When the worker started loading, which what it touched then dates from. */
  loadStartedNs?: bigint;
}

/**
 * A call's reads, or `null` when its trace is incomplete. They arrive after the
 * hook answered, when Nx may already be merging into the result, so a cache's
 * `store` takes everything it needs from its other arguments before awaiting them.
 */
type PendingReads = CallReads | Promise<CallReads | null>;

/**
 * `call` with what its worker read for `earlier` calls added, each path dated
 * from the first call that touched it, since the worker may still hold it.
 */
export function withEarlierCalls(
  call: CallReads,
  earlier: Array<{ call: CallReads; startedNs: bigint }>
): CallReads {
  return {
    ...call,
    trace: earlier.reduce(
      (trace, { call, startedNs }) => trace.withEarlier(call.trace, startedNs),
      call.trace
    ),
    env: earlier.reduce(
      (env, { call }) => mergeEnvReads(env, call.env),
      call.env
    ),
  };
}

export interface TraceMarkers {
  logPath: string;
  /** The worker's entry script. Its absence means tracing never started. */
  workerScript: string;
}

/**
 * The filesystem clock's current time. File times come from a coarser clock
 * than `performance`, so only this can say whether a write followed it.
 */
export function startStamp(): bigint | null {
  return nativeStartStamp(READ_LOG_DIR, busyDirs());
}

const home = homedir();

/** Directories other programs, or Nx itself, write to while a plugin runs. */
function busyDirs(): string[] {
  return [home, cargoHome, workspaceRoot, workspaceDataDirectory];
}

/** The directories that decide how a path is stored and checked. */
export function recordingDirs(): RecordingDirs {
  return {
    workspaceRoot,
    home,
    dataDir: workspaceDataDirectory,
    stampDir: READ_LOG_DIR,
    busyDirs: busyDirs(),
  };
}

/** Whether a call that started at `startedNs` wrote `path` where nothing was. */
function createdSince(
  path: string,
  writes: ReadonlySet<string>,
  startedNs: bigint
): boolean {
  const dir = dirname(path);
  return (
    writes.has(path) &&
    dir === workspaceDataDirectory &&
    addedSince(READ_LOG_DIR, busyDirs(), dir, basename(path), startedNs)
  );
}

const caseInsensitive = process.platform === 'win32';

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

/** How far a file's timestamps can trail its write: coarse clocks and 1-2s filesystems. */
const RACY_NS = 2_000_000_000n;

/**
 * The stat to record for a file whose content hash is recorded beside it, or
 * `racy` when its content changed so recently that a same-size edit in the
 * same timestamp tick would leave the stat unchanged. A racy stat matches
 * nothing, so lookups compare the content until one records a settled stat.
 */
function recordedStat({ stat, mtimeNs }: { stat: string; mtimeNs: bigint }) {
  const now = BigInt(Date.now()) * 1_000_000n;
  return now - mtimeNs < RACY_NS ? 'racy' : stat;
}

/** `path`, which `isUnder(path, dir)` holds for, relative to `dir` with `/`. */
function pathBelow(dir: string, path: string): string {
  const below = path.slice(dir.endsWith(sep) ? dir.length : dir.length + 1);
  return sep === '/' ? below : below.split(sep).join('/');
}

/**
 * How a path is stored: relative to the workspace, or to the home directory as
 * `~/...`, so an entry restored on another machine names the same files.
 */
function toStored(path: string): string {
  if (isUnder(path, workspaceRoot)) {
    return pathBelow(workspaceRoot, path) || '.';
  }
  if (isUnder(path, home)) {
    return `~/${pathBelow(home, path)}`;
  }
  return path;
}

function fromStored(path: string): string {
  if (sep !== '/') {
    if (path.startsWith('~/')) return join(home, path.slice(2));
    return isAbsolute(path) ? path : join(workspaceRoot, path);
  }
  // Stored paths are normalized, so joining them again would only cost time.
  if (path.startsWith('~/')) return home + path.slice(1);
  if (path[0] === '/') return path;
  return path === '.' ? workspaceRoot : `${workspaceRoot}/${path}`;
}

/** What identifies a file's contents on any machine. */
function portableFingerprint(path: string): string {
  return `hash:${hashFile(path) ?? '-'}`;
}

/**
 * The fingerprint a recorded input holds with now, or `null` when it changed.
 * Its stat answers in the checkout that recorded it; a stat that differs, as in
 * another checkout, falls back to the portable part and takes the new stat.
 * `portables` keeps what one lookup hashed for the next entry it tries, by path
 * and stat, so a file edited in between is hashed again.
 */
function inputHolds(
  stored: string,
  fp: string,
  portables: Map<string, string>
): string | null {
  const path = fromStored(stored);
  let s: BigIntStats;
  try {
    s = statSync(path, { bigint: true });
  } catch {
    return fp === '-' ? fp : null;
  }
  if (fp === '-') return null;
  const split = fp.indexOf('|');
  const stat = describe(s);
  if (stat === fp.slice(0, split)) return fp;
  const portable = fp.slice(split + 1);
  const version = `${stat}|${path}`;
  let now = portables.get(version);
  if (now === undefined) {
    now = portableFingerprint(path);
    portables.set(version, now);
  }
  return now === portable
    ? `${recordedStat({ stat, mtimeNs: s.mtimeNs })}|${portable}`
    : null;
}

// Compiled code keyed by the source it came from, which is read either way.
const compileCache = join(
  tmpdir(),
  process.getuid ? `v8-compile-cache-${process.getuid()}` : 'v8-compile-cache'
);

// nx's own state: the temp root (node's compile cache, native binding copies,
// re-signed binaries), ~/.nx (its database), the daemon's directory and the
// worker read logs; and the compile cache ts-node keeps. Derived from inputs
// already recorded, and rewritten as nx runs.
const derivedDirs = [
  NX_TMP_DIR,
  join(homedir(), '.nx'),
  join(workspaceDataDirectory, 'd'),
  READ_LOG_DIR,
  compileCache,
].flatMap((dir) => [dir, canonicalDir(dir)]);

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
  previous: { pluginCaches: Array<[path: string, fingerprint: string]> },
  { reads, probes, writes }: TouchedPaths
): string | undefined {
  const known = new Set(
    previous.pluginCaches.map(([path]) => fromStored(path))
  );
  const written = new Set(writes);
  const unknown = (path: string) => !known.has(path);
  return (
    reads.find((path) => unknown(path) && pathKinds([path])[0][0] !== 'd') ??
    probes.find(
      (path) =>
        unknown(path) && !written.has(path) && pathKinds([path])[0][0] === 'f'
    )
  );
}

const cargoHome = process.env.CARGO_HOME ?? join(home, '.cargo');

// Cargo's downloads, which the lockfile pins, and the locks and usage times it
// keeps beside them.
const cargoStores = [
  'git',
  'registry',
  '.global-cache',
  '.package-cache',
  '.package-cache-mutate',
].map((name) => join(cargoHome, name));

/** Maven's record of when it last looked for updates. */
const mavenStatus = join(home, '.m2', 'repository', '.meta');

/** Directories that change for reasons unrelated to what a plugin computes. */
export const ignoredDirs = [
  ...cargoStores,
  mavenStatus,
  ...derivedDirs,
  ...(process.platform === 'win32' ? [] : ['/dev', '/proc', '/sys']),
];

const readLogs = new WeakMap<TraceMarkers, ReadLog>();

async function readTrace(
  markers: TraceMarkers,
  read: (log: ReadLog) => Promise<ReadTrace>
): Promise<CallTrace | null> {
  let log = readLogs.get(markers);
  if (!log) {
    log = new ReadLog(markers.logPath, markers.workerScript, ignoredDirs);
    readLogs.set(markers, log);
  }
  const { trace, distrusted } = await read(log);
  for (const reason of distrusted) {
    logger.verbose(`[plugin-evaluation-cache] untraced: ${reason}`);
  }
  return trace;
}

/**
 * The reads and listings attributed to one call: everything before the first
 * call marker, which is the worker loading the plugin, plus everything between
 * this call's markers. `null` when the trace cannot be trusted to be complete.
 */
export function readCallTrace(
  markers: TraceMarkers,
  traceId: string
): Promise<CallTrace | null> {
  return readTrace(markers, (log) => log.takeCall(traceId));
}

/** The reads and listings of the worker loading the plugin, or `null` likewise. */
export function readLoadTrace(
  markers: TraceMarkers
): Promise<CallTrace | null> {
  return readTrace(markers, (log) => log.load());
}

/**
 * What decides which plugin code runs and on what: the plugin and its options,
 * the entry Nx resolved for it, which the worker imports without resolving it
 * again, and the runtime that starts the worker.
 */
export function identityOf(
  name: string,
  index: number | undefined,
  plugin: PluginConfiguration,
  pluginPath: string
): string[] {
  const config = typeof plugin === 'string' ? { plugin } : plugin;
  // Default plugins are named by absolute path, which differs between checkouts.
  const portable = (p: string) => (isAbsolute(p) ? toStored(p) : p);
  return [
    nxVersion,
    process.platform,
    // A plugin module can export a name of any type.
    portable(String(name)),
    String(index ?? ''),
    JSON.stringify([
      config?.plugin && portable(config.plugin),
      config?.options,
      config?.include,
      config?.exclude,
    ]),
    process.arch,
    portable(pluginPath),
    JSON.stringify(process.versions),
  ];
}

/**
 * Variables Nx sets for a session or a process, which no graph depends on. A
 * new value must not empty the cache.
 */
const SESSION_VARS = new Set([
  'NX_ANALYTICS_SESSION_ID',
  'NX_INVOCATION_ANCESTORS',
]);

/** The commits CI compares, which a plugin that reads them is keyed on by name. */
const COMMIT_VARS = new Set(['NX_BASE', 'NX_HEAD']);

/**
 * The `NX_*` variables any plugin may depend on through Nx itself, whose own
 * reads while the worker starts are not recorded.
 */
function nxEnv(): string[] {
  return Object.keys(process.env)
    .filter(
      (k) =>
        k.startsWith('NX_') &&
        !isNxVarNoGraphUses(k) &&
        !SESSION_VARS.has(k) &&
        !COMMIT_VARS.has(k)
    )
    .sort()
    .map((k) => `${k}=${withoutRoot(process.env[k] ?? '')}`);
}

/** Whether Nx keeps `name`, its own variable, from the daemon as one no graph uses. */
function isNxVarNoGraphUses(name: string): boolean {
  return name.startsWith('NX_') && !isReflectedDaemonEnvVar(name);
}

/** The value a digest of the whole environment counts for `name`. */
function portableEnvValue(name: string): string | undefined {
  const value = process.env[name];
  return value === undefined ||
    SESSION_VARS.has(name) ||
    isNxVarNoGraphUses(name)
    ? undefined
    : withoutRoot(value);
}

/**
 * `value` with the workspace root named by a token, since Nx and its users set
 * variables to paths in the checkout, which another checkout sets to its own.
 */
function withoutRoot(value: string): string {
  let result = value;
  for (const root of new Set([
    workspaceRoot,
    workspaceRoot.split(sep).join('/'),
  ])) {
    // A path that only starts or ends with the same characters is another one.
    result = result
      .split(root)
      .reduce(
        (before, after) =>
          before +
          (/[\w.-]$/.test(before) || /^[\w.-]/.test(after)
            ? root
            : '{workspaceRoot}') +
          after
      );
  }
  return result;
}

/**
 * This process's values of what the plugin read. A daemon's workers see only
 * the client variables that reach the daemon, while a worker started without
 * the daemon inherits this process's whole environment.
 */
function envInputs(env: EnvReads): string[] {
  const onDaemon = isOnDaemon();
  if (env.all) {
    const all = onDaemon
      ? hashDaemonClientEnv(portableEnvValue)
      : hashProcessEnv(portableEnvValue);
    return env.names.includes(PACKAGE_MANAGER_ENV)
      ? [all, JSON.stringify(hostPackageManager())]
      : [all];
  }
  return [...new Set(env.names)]
    .filter((name) =>
      onDaemon ? isReflectedDaemonEnvVar(name) : !isNxVarNoGraphUses(name)
    )
    .sort()
    .map((k) => JSON.stringify([k, envValue(k)]));
}

/** This process's value of `name`, or the value the host passes traced workers. */
function envValue(name: string): unknown {
  return name === PACKAGE_MANAGER_ENV
    ? hostPackageManager()
    : process.env[name] === undefined
      ? null
      : withoutRoot(process.env[name]);
}

/** What a call read, counting a child it started as reading everything. */
function envOf(call: CallReads): EnvReads {
  return call.trace.spawned ? { ...call.env, all: true } : call.env;
}

function mergeEnvReads(a: EnvReads | undefined, b: EnvReads): EnvReads {
  return a
    ? { names: [...new Set([...a.names, ...b.names])], all: a.all || b.all }
    : b;
}

/**
 * The recorded inputs with this machine's stats when every recorded file,
 * listing and probed path still matches, or `null`.
 */
function unchanged(
  plugin: string,
  { inputs, listings, probes }: Fingerprints,
  log: boolean,
  portables: Map<string, string>
): Fingerprints['inputs'] | null {
  const holding = [...inputs];
  const suspects = changedStats(
    inputs.map(([path]) => fromStored(path)),
    inputs.map(([, fp]) => (fp === '-' ? fp : fp.slice(0, fp.indexOf('|'))))
  );
  for (const i of suspects) {
    const [path, fp] = inputs[i];
    const now = inputHolds(path, fp, portables);
    if (now === null) {
      if (log) {
        logger.verbose(`[plugin-evaluation-cache] ${plugin}: ${path} changed`);
      }
      return null;
    }
    holding[i] = [path, now];
  }
  const names = listingFingerprints(listings.map(([dir]) => fromStored(dir)));
  const relisted = listings.find(([, before], i) => names[i] !== before);
  if (relisted) {
    if (log) {
      logger.verbose(
        `[plugin-evaluation-cache] ${plugin}: ${relisted[0]} entries changed`
      );
    }
    return null;
  }
  const kinds = pathKinds(probes.map(([path]) => fromStored(path)));
  const changed = probes.find(([, kind], i) => kinds[i] !== kind);
  if (changed) {
    if (log) {
      logger.verbose(
        `[plugin-evaluation-cache] ${plugin}: ${changed[0]} was added, removed, replaced or changed permissions`
      );
    }
    return null;
  }
  return holding;
}

/** Whether checking `inputs` took on new stats, which are then worth saving. */
function restatted(
  before: Fingerprints['inputs'],
  after: Fingerprints['inputs']
): boolean {
  return after.some(([, fp], i) => fp !== before[i][1]);
}

/** This checkout's stats of `inputs`, in their order. */
function toStats(inputs: Fingerprints['inputs']): string {
  return JSON.stringify(
    inputs.map(([, fp]) => fp.slice(0, Math.max(0, fp.indexOf('|'))))
  );
}

/** A stored record with this checkout's stats, or empty ones, which match nothing. */
function fromRecord<E extends Fingerprints>(
  record: string,
  stats: string | null | undefined
): E {
  const entry: E = JSON.parse(record);
  const known: string[] = stats ? JSON.parse(stats) : [];
  return {
    ...entry,
    inputs: entry.inputs.map(([path, portable], i) => [
      path,
      portable === '-' ? portable : `${known[i] ?? ''}|${portable}`,
    ]),
  };
}

/** What decides an entry's key besides the hook's arguments. */
interface EntryHeader {
  env: EnvReads;
  /** The createDependencies context fields the plugin read. */
  contextFields?: string[];
}

type StoredEntry<Extra extends object> = Fingerprints &
  Extra &
  EntryHeader & { id: string; stamp: string };

/**
 * The entry this checkout last stored, which its next one carries inputs
 * forward from.
 */
interface Baseline extends EntryHeader {
  id: string;
  record: string;
  /** The plugin's own cache files, as the call that stored the entry left them. */
  pluginCaches: Array<[path: string, fingerprint: string]>;
}

/** The entries one plugin has for one hook, or for its load. */
class EntryStore<T, Extra extends object = object> {
  private readonly slot: string;

  constructor(
    identity: string[],
    private readonly plugin: string
  ) {
    this.slot = hashArray(identity);
  }

  /**
   * The first entry under the key `keyOf` gives its header for which `holds`
   * answers the inputs as they are now. `first` is set for the first entry
   * tried, whose miss is the one worth logging.
   */
  async find(
    keyOf: (header: EntryHeader) => string,
    holds: (
      entry: StoredEntry<Extra>,
      first: boolean
    ) => Promise<Fingerprints['inputs'] | null>,
    accept: (result: T, first: boolean) => boolean,
    onOtherKeys: () => void
  ): Promise<(StoredEntry<Extra> & { result: T }) | null> {
    let first = true;
    const candidates = withPluginCache(
      (db) => db.candidates(this.slot, workspaceRoot),
      []
    );
    for (const { id, key, header } of candidates) {
      const parsed: EntryHeader = JSON.parse(header);
      if (key !== keyOf(parsed)) continue;
      const stored = withPluginCache(
        (db) => db.record(id, workspaceRoot),
        null
      );
      if (!stored) continue;
      const entry: StoredEntry<Extra> = {
        ...fromRecord<Fingerprints & Extra>(stored.record, stored.stats),
        ...parsed,
        id,
        stamp: pluginEntryStamp(key, stored.record),
      };
      const inputs = await holds(entry, first);
      const result = inputs ? this.result(id) : undefined;
      if (inputs && result !== undefined && accept(result, first)) {
        withPluginCache(
          (db) =>
            db.markUsed(
              id,
              workspaceRoot,
              restatted(entry.inputs, inputs) ? toStats(inputs) : undefined
            ),
          null
        );
        return { ...entry, inputs, result };
      }
      first = false;
    }
    if (first && candidates.length) onOtherKeys();
    return null;
  }

  result(id: string): T | undefined {
    const stored = withPluginCache((db) => db.result(id), null);
    return stored === null
      ? undefined
      : (JSON.parse(stored) as { result: T }).result;
  }

  hasEntry(): boolean {
    return withPluginCache(
      (db) => db.candidates(this.slot, workspaceRoot).length > 0,
      false
    );
  }

  baseline(): Baseline | null {
    const stored = withPluginCache(
      (db) => db.baseline(this.slot, workspaceRoot),
      null
    );
    return (
      stored && {
        ...(JSON.parse(stored.header) as EntryHeader),
        id: stored.id,
        record: stored.record,
        pluginCaches: JSON.parse(stored.pluginCaches),
      }
    );
  }

  /**
   * Fingerprints what `call` touched and stores its result as this checkout's
   * baseline, both off this thread. Answers the entry's stamp, or `null` when it
   * cannot be stored, as when a path changed after the call could first have
   * seen it. `result` is the JSON of `{ result }`. With `firstAttempt`, a result
   * that cannot be stored starts the wait `holdsOff` reports.
   */
  async store(
    { key, env, contextFields }: EntryHeader & { key: string },
    call: CallReads,
    options: Omit<RecordingOptions, 'loadStartedNs'>,
    extra: Extra,
    pluginCaches: Array<[path: string, fingerprint: string]>,
    result: string,
    firstAttempt: boolean
  ): Promise<string | null> {
    const onlyRoot = namesWorkspaceRoot(result) ? workspaceRoot : undefined;
    const stored = withPluginCache(
      (db) =>
        db.store(
          {
            slot: this.slot,
            key,
            onlyRoot,
            header: JSON.stringify({
              env,
              contextFields,
            } satisfies EntryHeader),
            extra: JSON.stringify(extra),
            result,
            workspaceRoot,
            pluginCaches: JSON.stringify(pluginCaches),
            firstAttempt,
          },
          call.trace,
          { ...options, loadStartedNs: call.loadStartedNs },
          recordingDirs()
        ),
      null
    );
    if (!stored) {
      if (firstAttempt) this.recordFailure(false);
      return null;
    }
    try {
      const { stamp, refused } = await handOver(stored);
      if (refused) {
        logger.verbose(
          `[plugin-evaluation-cache] not caching ${this.plugin}: ${refused}`
        );
      }
      return stamp ?? null;
    } catch (e) {
      logger.verbose(`[plugin-evaluation-cache] database error: ${e}`);
      return null;
    }
  }

  /**
   * Whether this checkout failed to store a first entry too recently to try
   * again. Without a database nothing is ever stored.
   */
  holdsOff(): boolean {
    return withPluginCache((db) => db.holdsOff(this.slot, workspaceRoot), true);
  }

  recordFailure(lasting: boolean): void {
    withPluginCache(
      (db) => db.recordFailure(this.slot, workspaceRoot, lasting),
      null
    );
  }

  forgetBaseline(): void {
    withPluginCache((db) => db.forgetBaseline(this.slot, workspaceRoot), null);
  }
}

/**
 * Reuses what an isolated plugin's worker answered when it loaded (its name,
 * hooks and createNodes pattern) while nothing it read or listed while loading
 * has changed, so a plugin whose hooks are all answered from cache never starts
 * a worker. Plugin caches are left out: they do not shape that answer.
 */
export class LoadResultCache<T> {
  private readonly entries: EntryStore<T>;
  private readonly identity: string[];

  constructor(
    name: string,
    index: number | undefined,
    plugin: PluginConfiguration,
    pluginPath: string
  ) {
    this.identity = ['load', ...identityOf(name, index, plugin, pluginPath)];
    this.entries = new EntryStore(this.identity, this.identity[3]);
  }

  private key(env: EnvReads): string {
    return hashArray([...this.identity, ...nxEnv(), ...envInputs(env)]);
  }

  async lookup(): Promise<T | null> {
    const portables = new Map<string, string>();
    const entry = await this.entries.find(
      ({ env }) => this.key(env),
      async (entry, first) =>
        unchanged(this.identity[3], entry, first, portables),
      () => true,
      () => {}
    );
    return entry?.result ?? null;
  }

  async store(result: T, call: CallReads, startedNs: bigint): Promise<void> {
    // Taken now, because the environment can change while the paths are checked.
    const env = envOf(call);
    const key = this.key(env);
    const serialized = JSON.stringify({ result });
    await this.entries.store(
      { key, env },
      call,
      { startedNs },
      {},
      [],
      serialized,
      false
    );
  }
}

export type CachedHook =
  | 'createNodes'
  | 'createDependencies'
  | 'createMetadata';

interface NewEntry<Extra extends object> {
  /** The JSON of `{ result }`, since the host changes what plugins answer. */
  result: string;
  extra: () => Extra | Promise<Extra>;
  contextFields?: string[];
  toProcess?: HashedFiles;
}

/**
 * One hook's results for one plugin, each reused while its scope (the hook's
 * arguments, reduced to what decides the answer) and everything its call read
 * or listed are unchanged.
 */
class HookCache<T, Extra extends object = object> {
  protected readonly entries: EntryStore<T, Extra>;
  protected readonly identity: string[];

  constructor(
    readonly hook: CachedHook,
    name: string,
    index: number | undefined,
    plugin: PluginConfiguration,
    pluginPath: string
  ) {
    this.identity = identityOf(name, index, plugin, pluginPath);
    this.entries = new EntryStore([hook, ...this.identity], this.plugin);
  }

  protected get plugin(): string {
    return `${this.identity[2]} ${this.hook}`;
  }

  private key(scope: string[], env: EnvReads): string {
    return hashArray([
      ...this.identity,
      ...scope,
      ...nxEnv(),
      ...envInputs(env),
    ]);
  }

  /** Whether any checkout stored an entry this one could use. */
  hasEntry(): boolean {
    return this.entries.hasEntry();
  }

  /**
   * Whether the next call can carry the baseline's inputs forward, or must run
   * with plugin caches off and build them again.
   */
  canCarryForward(): boolean {
    const baseline = this.entries.baseline();
    if (!baseline) return false;
    for (const [path, fp] of baseline.pluginCaches) {
      if (cacheFingerprint(fromStored(path)) !== fp) {
        logger.verbose(
          `[plugin-evaluation-cache] ${this.plugin}: ${path} was rewritten by a call this cache did not record`
        );
        return false;
      }
    }
    return true;
  }

  /**
   * Drops the baseline after a call that filled the plugin's caches without
   * storing. Entries still hold, because they do not rest on those caches.
   */
  forget(): void {
    this.entries.forgetBaseline();
  }

  /**
   * Whether a recent call from a fresh worker could not be stored, as for a
   * plugin that reads its own cache with plugin caches off. Such a call costs
   * the plugin its caches, so another one waits.
   */
  isUnstorable(): boolean {
    return this.entries.holdsOff();
  }

  /**
   * Notes such a call, unless it reached `EntryStore.store`, which notes its
   * own failures. With `lasting`, no later call can be stored either.
   */
  recordUnstored(lasting: boolean): void {
    this.entries.recordFailure(lasting);
  }

  /**
   * An entry that still holds. `scope` may depend on what an entry recorded
   * about its call, and `accept` checks what the key cannot.
   */
  protected lookupEntry(
    scope: string[] | ((header: EntryHeader) => string[]),
    accept: (
      entry: StoredEntry<Extra>,
      log: boolean
    ) => boolean | Promise<boolean> = () => true,
    acceptResult: (result: T, log: boolean) => boolean = () => true
  ): Promise<(StoredEntry<Extra> & { result: T }) | null> {
    const portables = new Map<string, string>();
    return this.entries.find(
      (header) =>
        this.key(
          typeof scope === 'function' ? scope(header) : scope,
          header.env
        ),
      async (entry, log) => {
        const inputs = unchanged(this.plugin, entry, log, portables);
        return inputs && (await accept(entry, log)) ? inputs : null;
      },
      acceptResult,
      () =>
        logger.verbose(
          `[plugin-evaluation-cache] ${this.plugin}: its arguments, nx.json, the plugin's options or an environment variable it read changed`
        )
    );
  }

  /** Stores a call's result and answers the entry's stamp, or `null`. */
  protected async storeEntry(
    scope: string[],
    { result, extra, contextFields, toProcess }: NewEntry<Extra>,
    call: CallReads,
    callStartedNs: bigint,
    bypassedPluginCaches: boolean
  ): Promise<string | null> {
    const previous = bypassedPluginCaches ? null : this.entries.baseline();
    if (!bypassedPluginCaches && !previous) {
      // Nothing to carry forward, and plugin caches may have skipped reads.
      return null;
    }
    if (call.trace.usedBuildDaemon) {
      logger.verbose(
        `[plugin-evaluation-cache] not caching ${this.plugin}: a build daemon did its work, and its reads are not traced`
      );
      if (bypassedPluginCaches) this.recordUnstored(true);
      return null;
    }
    const touched = call.trace.pluginCaches(workspaceDataDirectory);
    const unrecorded = previous && unrecordedPluginCache(previous, touched);
    if (unrecorded) {
      logger.verbose(
        `[plugin-evaluation-cache] not caching: the plugin used ${unrecorded}, which a call this cache did not record may have filled`
      );
      return null;
    }
    // A cache file this call created holds only what the call worked out from
    // reads recorded here. One that was already there may not.
    const writes = new Set(touched.writes);
    const foreign =
      bypassedPluginCaches &&
      touched.reads.find(
        (path) =>
          !createdSince(path, writes, call.loadStartedNs ?? callStartedNs)
      );
    if (foreign) {
      logger.verbose(
        `[plugin-evaluation-cache] not caching ${this.plugin}: it read ${foreign} with plugin caches off`
      );
      this.recordUnstored(true);
      return null;
    }
    // Taken now, as the call left them. The environment and the plugin's caches
    // can change while the paths are checked.
    const env = mergeEnvReads(previous?.env, envOf(call));
    const key = this.key(scope, env);
    const pluginCaches = new Set([
      ...touched.reads,
      ...touched.probes,
      ...touched.writes,
      ...(previous?.pluginCaches ?? []).map(([path]) => fromStored(path)),
    ]);
    const cacheFingerprints = [...pluginCaches].sort().flatMap((path) => {
      const fp = cacheFingerprint(path);
      return fp ? [[toStored(path), fp] as [string, string]] : [];
    });
    return this.entries.store(
      { key, env, contextFields },
      call,
      { startedNs: callStartedNs, carried: previous?.record, toProcess },
      await extra(),
      cacheFingerprints,
      result,
      bypassedPluginCaches
    );
  }
}

/**
 * Whether a serialized result spells out the workspace root, as an absolute path
 * in a target's options does, so it may be wrong in a copy of the workspace.
 */
function namesWorkspaceRoot(json: string): boolean {
  return [workspaceRoot, workspaceRoot.split(sep).join('/')].some((root) =>
    json.includes(JSON.stringify(root).slice(1, -1))
  );
}

function contextScope(context: { nxJsonConfiguration?: unknown }): string[] {
  return [hashObject(context.nxJsonConfiguration ?? {})];
}

/** The roots of the projects a createNodes result produced, sorted. */
function projectRootsOf(results: CreateNodesResults): string[] {
  const roots = new Set<string>();
  for (const [, , result] of results) {
    for (const root of Object.keys(result?.projects ?? {})) roots.add(root);
  }
  return [...roots].sort();
}

export class CreateNodesCache extends HookCache<
  CreateNodesResults,
  { configFiles: string[]; projectRoots: string[]; listingHash: string }
> {
  /**
   * The entry the last call was answered from or stored as, if any, or
   * `'no-config-files'` when nothing matched and no worker ran.
   */
  stamp: string | null = null;
  private lastContext: CreateNodesContext | null = null;
  /** Holds an entry once nothing matched, since such a call stores no result. */
  private readonly unmatched: EntryStore<null>;

  /** Makes the call with `context` the last one, whenever earlier ones finish. */
  startCall(context: CreateNodesContext): void {
    this.lastContext = context;
    this.stamp = null;
  }

  constructor(
    name: string,
    index: number | undefined,
    plugin: PluginConfiguration,
    pluginPath: string
  ) {
    super('createNodes', name, index, plugin, pluginPath);
    this.unmatched = new EntryStore(
      ['unmatched', ...this.identity],
      this.plugin
    );
  }

  /** Also when nothing matched the last time, which needs no worker either. */
  override hasEntry(): boolean {
    return super.hasEntry() || this.unmatched.hasEntry();
  }

  /** Notes a call that nothing matched, which was answered without a worker. */
  async storeUnmatched(): Promise<void> {
    const startedNs = startStamp();
    if (!startedNs || this.hasEntry()) return;
    const nothing = { reads: [], listings: [], probes: [], writes: [] };
    const env: EnvReads = { names: [], all: false };
    await this.unmatched.store(
      { key: hashArray(this.identity), env },
      { trace: new CallTrace(nothing), env },
      { startedNs },
      {},
      [],
      JSON.stringify({ result: null }),
      false
    );
  }

  private async listingHash(
    workspaceRoot: string,
    configFiles: string[],
    projectRoots: string[],
    known = new Map<string, string>()
  ): Promise<string> {
    const roots = new Set<string>(projectRoots);
    for (const file of configFiles) roots.add(dirname(file));
    const patterns = [...roots]
      .sort()
      .map((r) => (r === '.' || r === '' ? '**/*' : `${r}/**/*`));
    const key = JSON.stringify(patterns);
    let hash = known.get(key);
    if (hash === undefined) {
      const files = patterns.length
        ? await globWithWorkspaceContext(workspaceRoot, patterns)
        : [];
      hash = hashArray([...files].sort());
      known.set(key, hash);
    }
    return hash;
  }

  async lookup(
    configFiles: readonly string[],
    context: CreateNodesContext
  ): Promise<CreateNodesResults | null> {
    this.startCall(context);
    const files = [...configFiles].sort();
    const listings = new Map<string, string>();
    const entry = await this.lookupEntry(
      contextScope(context),
      async (entry, log) => {
        if (
          entry.configFiles.length !== files.length ||
          entry.configFiles.some((f, i) => f !== files[i])
        ) {
          if (log) {
            logger.verbose(
              `[plugin-evaluation-cache] ${this.plugin}: the matched config files changed`
            );
          }
          return false;
        }
        const listing = await this.listingHash(
          context.workspaceRoot,
          files,
          entry.projectRoots ?? [],
          listings
        );
        if (listing !== entry.listingHash) {
          if (log) {
            logger.verbose(
              `[plugin-evaluation-cache] ${this.plugin}: files were added or removed under a project root`
            );
          }
          return false;
        }
        return true;
      }
    );
    if (!entry) return null;
    if (this.lastContext === context) this.stamp = entry.stamp;
    return entry.result;
  }

  async store(
    configFiles: readonly string[],
    context: CreateNodesContext,
    results: CreateNodesResults,
    reads: PendingReads,
    callStartedNs: bigint,
    bypassedPluginCaches: boolean
  ): Promise<boolean> {
    const files = [...configFiles].sort();
    const projectRoots = projectRootsOf(results);
    const serialized = JSON.stringify({ result: results });
    const scope = contextScope(context);
    const call = await reads;
    if (!call) return false;
    const extra = async () => ({
      configFiles: files,
      projectRoots,
      listingHash: await this.listingHash(
        context.workspaceRoot,
        files,
        projectRoots
      ),
    });
    const stamp = await this.storeEntry(
      scope,
      { result: serialized, extra },
      call,
      callStartedNs,
      bypassedPluginCaches
    );
    if (!this.lastContext || this.lastContext === context) this.stamp = stamp;
    return stamp !== null;
  }
}

/**
 * The file map as the plugin is given it: each file's project, hash and cached
 * dependencies, which it can use without opening the file, including projects
 * listed with no files.
 */
function fileMapContentHash({
  projectFileMap,
  nonProjectFiles,
}: FileMap): string {
  const entries = (files: FileData[]) =>
    files.map(({ file, hash, deps }) => [file, hash, deps ?? null]);
  return hashArray([
    JSON.stringify([
      entries(nonProjectFiles),
      Object.keys(projectFileMap)
        .sort()
        .map((project) => [project, entries(projectFileMap[project])]),
    ]),
  ]);
}

/**
 * The files to process as the plugin is given them: each file's hash and the
 * project it is listed under, including projects listed with no files.
 */
function filesHash({ projectFileMap, nonProjectFiles }: FileMap): string {
  const byFile = (files: FileData[]) =>
    files
      .map(({ file, hash }) => [file, hash])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return hashArray([
    JSON.stringify([
      byFile(nonProjectFiles),
      Object.keys(projectFileMap)
        .sort()
        .map((project) => [project, byFile(projectFileMap[project])]),
    ]),
  ]);
}

type DependenciesContextField =
  | 'fileMap'
  | 'filesToProcess'
  | 'projects'
  | 'externalNodes';

/**
 * Every plugin's context is a copy that shares these fields with the build's,
 * so they are hashed once per build. The build changes none of them until every
 * plugin has answered.
 */
function sharedHash<T extends object>(
  hashes: WeakMap<T, string>,
  value: T,
  hash: (value: T) => string
): string {
  let result = hashes.get(value);
  if (result === undefined) {
    result = hash(value);
    hashes.set(value, result);
  }
  return result;
}
const fileMapContentHashes = new WeakMap<FileMap, string>();
const filesToProcessHashes = new WeakMap<FileMap, string>();
const projectsHashes = new WeakMap<object, string>();
const externalNodesHashes = new WeakMap<object, string>();

const dependenciesContextFields: Record<
  DependenciesContextField,
  (context: CreateDependenciesContext) => string
> = {
  fileMap: (context) =>
    sharedHash(fileMapContentHashes, context.fileMap, fileMapContentHash),
  filesToProcess: (context) =>
    sharedHash(filesToProcessHashes, context.filesToProcess, filesHash),
  projects: (context) =>
    sharedHash(projectsHashes, context.projects, hashObject),
  externalNodes: (context) =>
    sharedHash(externalNodesHashes, context.externalNodes ?? {}, hashObject),
};

/** The project of every file, without what is in the files. */
function fileNames({ projectFileMap, nonProjectFiles }: FileMap): string {
  const names = (files: FileData[]) => files.map(({ file }) => file).sort();
  return hashArray([
    JSON.stringify([
      names(nonProjectFiles),
      Object.keys(projectFileMap)
        .sort()
        .map((project) => [project, names(projectFileMap[project])]),
    ]),
  ]);
}
const fileNamesHashes = new WeakMap<FileMap, string>();
const projectFieldHashes = new WeakMap<object, Map<string, string>>();

function projectFieldHash(
  projects: CreateDependenciesContext['projects'],
  field: string
): string {
  let hashes = projectFieldHashes.get(projects);
  if (!hashes) {
    hashes = new Map();
    projectFieldHashes.set(projects, hashes);
  }
  let result = hashes.get(field);
  if (result === undefined) {
    result = hashObject(
      Object.fromEntries(
        Object.entries(projects).map(([name, project]) => [
          name,
          field === ''
            ? Object.keys(project).sort()
            : project[field as keyof typeof project],
        ])
      )
    );
    hashes.set(field, result);
  }
  return result;
}

/** Added to a call's reads when it was not asked to process every file. */
const SOME_FILES = 'filesToProcess.some';

/** Hashes a read recorded by `recordContextReads`, or undefined for no key part. */
function hashContextRead(
  context: CreateDependenciesContext,
  read: string
): string | undefined {
  if (Object.hasOwn(dependenciesContextFields, read)) {
    return dependenciesContextFields[read as DependenciesContextField](context);
  }
  if (read.startsWith('projects.')) {
    return projectFieldHash(context.projects, read.slice('projects.'.length));
  }
  switch (read) {
    case 'fileMap.':
    // What was processed covers any of the same files, so which are to be
    // processed now is no part of the key.
    case 'filesToProcess.':
      return sharedHash(fileNamesHashes, context.fileMap, fileNames);
    case SOME_FILES:
      return sharedHash(fileNamesHashes, context.filesToProcess, fileNames);
  }
}

type ProcessedFile = [file: string, hash: string];

/**
 * An instant before this process started, and so before Nx hashed any file, on the
 * clock `callStartedNs` was read from. The margin covers coarse file times.
 */
function beforeProcessStarted(callStartedNs: bigint): bigint {
  return callStartedNs - BigInt(Math.ceil(process.uptime() * 1e9)) - RACY_NS;
}

/** The files the plugin was asked to process, with the hash Nx gave each. */
function filesToProcess(context: CreateDependenciesContext): FileData[] {
  const { projectFileMap, nonProjectFiles } = context.filesToProcess;
  return [...nonProjectFiles, ...Object.values(projectFileMap).flat()];
}

function countFiles({ projectFileMap, nonProjectFiles }: FileMap): number {
  return Object.values(projectFileMap).reduce(
    (count, files) => count + files.length,
    nonProjectFiles.length
  );
}

/** Each workspace file's hash, built once per build's file map. */
const fileMapHashes = new WeakMap<FileMap, Map<string, string>>();

function fileMapHash(
  context: CreateDependenciesContext,
  file: string
): string | undefined {
  let hashes = fileMapHashes.get(context.fileMap);
  if (!hashes) {
    const { projectFileMap, nonProjectFiles } = context.fileMap;
    hashes = new Map(
      [...nonProjectFiles, ...Object.values(projectFileMap).flat()].map(
        (data) => [data.file, data.hash]
      )
    );
    fileMapHashes.set(context.fileMap, hashes);
  }
  return hashes.get(file);
}

/**
 * A stored dependencies result, with the files the call processed. Those can
 * cover the whole workspace, so only an entry that otherwise holds loads them.
 */
interface StoredDependencies {
  dependencies: RawProjectGraphDependency[];
  processed: ProcessedFile[];
}

export class CreateDependenciesCache extends HookCache<StoredDependencies> {
  constructor(
    name: string,
    index: number | undefined,
    plugin: PluginConfiguration,
    pluginPath: string
  ) {
    super('createDependencies', name, index, plugin, pluginPath);
  }

  /**
   * Keys on what the plugin read of the context, so an edit only misses the
   * plugins that looked at what it changed. `createNodesStamp` names the
   * createNodes entry whose in-memory state the plugin replays from, for a
   * plugin whose dependencies come from createNodes.
   */
  private scope(
    context: CreateDependenciesContext,
    fields: readonly string[],
    createNodesStamp: string | undefined
  ): string[] {
    const scope = [createNodesStamp ?? '', ...contextScope(context)];
    for (const read of [...fields].sort()) {
      const hash = hashContextRead(context, read);
      if (hash !== undefined) scope.push(read, hash);
    }
    return scope;
  }

  async lookup(
    context: CreateDependenciesContext,
    createNodesStamp?: string
  ): Promise<RawProjectGraphDependency[] | null> {
    const entry = await this.lookupEntry(
      (header) =>
        this.scope(context, header.contextFields ?? [], createNodesStamp),
      undefined,
      (result, log) => {
        const changed = result.processed.find(
          ([file, hash]) => fileMapHash(context, file) !== hash
        );
        if (changed && log) {
          logger.verbose(
            `[plugin-evaluation-cache] ${this.plugin}: ${changed[0]} changed or was removed since it was processed`
          );
        }
        return !changed;
      }
    );
    return entry?.result.dependencies ?? null;
  }

  async store(
    context: CreateDependenciesContext,
    dependencies: RawProjectGraphDependency[],
    pendingReads: PendingReads,
    callStartedNs: bigint,
    bypassedPluginCaches: boolean,
    contextFields: readonly string[],
    createNodesStamp?: string
  ): Promise<boolean> {
    const previous = bypassedPluginCaches ? null : this.entries.baseline();
    // Carried forward like inputs: a plugin cache may have skipped the fields
    // and the files it processed. An entry whose result is gone has nothing to
    // carry the files from, so this call is not stored.
    const carried = previous ? this.entries.result(previous.id) : null;
    if (previous && !carried) {
      logger.verbose(
        `[plugin-evaluation-cache] not caching ${this.plugin}: the result it would carry forward could not be read`
      );
      return false;
    }
    const reads = new Set([
      ...(previous?.contextFields ?? []),
      ...contextFields,
    ]);
    // About one call, so not carried forward.
    reads.delete(SOME_FILES);
    const readFiles =
      reads.has('filesToProcess') || reads.has('filesToProcess.');
    if (
      readFiles &&
      countFiles(context.filesToProcess) !== countFiles(context.fileMap)
    ) {
      reads.add(SOME_FILES);
    }
    const fields = [...reads];
    const files = readFiles ? filesToProcess(context) : [];
    // A pair for a file missing from the file map fails every lookup while the
    // file stays missing, so it is dropped.
    const processed = (carried?.processed ?? []).filter(
      ([file]) => fileMapHash(context, file) !== undefined
    );
    const serialized = JSON.stringify({ result: { dependencies } });
    const scope = this.scope(context, fields, createNodesStamp);
    const call = await pendingReads;
    if (!call) return false;
    const stamp = await this.storeEntry(
      scope,
      {
        result: serialized,
        extra: () => ({}),
        contextFields: fields,
        toProcess: {
          root: context.workspaceRoot,
          files: files.map(({ file }) => file),
          hashes: files.map(({ hash }) => hash),
          hashedSinceNs: beforeProcessStarted(callStartedNs),
          carried: JSON.stringify(processed),
        },
      },
      call,
      callStartedNs,
      bypassedPluginCaches
    );
    return stamp !== null;
  }
}

/**
 * Every createMetadata plugin gets the same graph, which each build creates
 * anew and changes only after all of them return.
 */
const graphHashes = new WeakMap<ProjectGraph, string>();

function graphHash(graph: ProjectGraph): string {
  let hash = graphHashes.get(graph);
  if (hash === undefined) {
    hash = hashObject(graph);
    graphHashes.set(graph, hash);
  }
  return hash;
}

export class CreateMetadataCache extends HookCache<ProjectsMetadata> {
  constructor(
    name: string,
    index: number | undefined,
    plugin: PluginConfiguration,
    pluginPath: string
  ) {
    super('createMetadata', name, index, plugin, pluginPath);
  }

  private scope(graph: ProjectGraph, context: CreateMetadataContext): string[] {
    return [...contextScope(context), graphHash(graph)];
  }

  async lookup(
    graph: ProjectGraph,
    context: CreateMetadataContext
  ): Promise<ProjectsMetadata | null> {
    const entry = await this.lookupEntry(this.scope(graph, context));
    return entry?.result ?? null;
  }

  async store(
    graph: ProjectGraph,
    context: CreateMetadataContext,
    metadata: ProjectsMetadata,
    reads: PendingReads,
    callStartedNs: bigint,
    bypassedPluginCaches: boolean
  ): Promise<boolean> {
    const serialized = JSON.stringify({ result: metadata });
    const scope = this.scope(graph, context);
    const call = await reads;
    if (!call) return false;
    const stamp = await this.storeEntry(
      scope,
      { result: serialized, extra: () => ({}) },
      call,
      callStartedNs,
      bypassedPluginCaches
    );
    return stamp !== null;
  }
}
