import {
  type BigIntStats,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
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
  changedStats,
  hashFiles,
  hashFilesArchive,
  isReflectedDaemonEnvVar,
  pathKinds,
  statPaths,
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
 *   `createDependencies` whichever of the projects, the external nodes, the
 *   file map and the files it was asked to process it read,
 *   and, for a plugin that replays createNodes state, the createNodes entry it
 *   replays; for `createMetadata` the graph;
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
 * rewrites them.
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

/** What one call touched: files it read, directories it listed, files it wrote. */
export interface CallTrace {
  reads: string[];
  listings: string[];
  /** Paths it checked with `stat`, `access` or `readlink`. */
  probes: string[];
  writes: string[];
  /** Whether it started a child process, whose environment reads go untraced. */
  spawned: boolean;
  /** Paths the worker read, listed or probed while loading the plugin. */
  loaded: string[];
}

/** A traced call's file activity and the environment variables it read. */
export interface CallReads extends CallTrace {
  env: EnvReads;
  /** When the worker started loading, which the paths in `loaded` date from. */
  loadStartedNs?: bigint;
  /** When an earlier call that also touched a path started, by path. */
  earlier?: Map<string, bigint>;
}

/**
 * `call` with what its worker read for `earlier` calls added, each path dated
 * from the first call that touched it, since the worker may still hold it.
 */
export function withEarlierCalls(
  call: CallReads,
  earlier: Array<{ call: CallReads; startedNs: bigint }>
): CallReads {
  const all = [...earlier.map((e) => e.call), call];
  const union = (key: 'reads' | 'listings' | 'probes' | 'writes') => [
    ...new Set(all.flatMap((c) => c[key])),
  ];
  const firstTouched = new Map<string, bigint>();
  for (const { call: c, startedNs } of earlier) {
    for (const path of [...c.reads, ...c.listings, ...c.probes]) {
      if (!firstTouched.has(path)) firstTouched.set(path, startedNs);
    }
  }
  return {
    ...call,
    reads: union('reads'),
    listings: union('listings'),
    probes: union('probes'),
    writes: union('writes'),
    spawned: all.some((c) => c.spawned),
    env: {
      names: [...new Set(all.flatMap((c) => c.env.names))],
      all: all.some((c) => c.env.all),
    },
    earlier: firstTouched,
  };
}

export interface TraceMarkers {
  logPath: string;
  /** The worker's entry script. Its absence means tracing never started. */
  workerScript: string;
}

let stamps = 0;

/**
 * The filesystem clock's current time. File times come from a coarser clock
 * than `performance`, so only this can say whether a write followed it.
 */
export function startStamp(): bigint | null {
  const path = join(READ_LOG_DIR, `${process.pid}-${stamps++}.stamp`);
  try {
    mkdirSync(READ_LOG_DIR, { recursive: true });
    writeFileSync(path, '');
    const now = statSync(path, { bigint: true }).mtimeNs;
    for (const dir of busyDirs()) listBusyDir(dir, now);
    return now;
  } catch {
    return null;
  } finally {
    rmSync(path, { force: true });
  }
}

const home = homedir();

/** A directory's names as last listed, and when each was last found added or removed. */
interface DirWatch {
  /** Tells the directory from another one moved to its path. */
  ino: bigint;
  names: Set<string>;
  added: Map<string, bigint>;
  removed: Map<string, bigint>;
  firstNs: bigint;
  ns: bigint;
}

const watches = new Map<string, DirWatch>();

/** Directories other programs, or Nx itself, write to while a plugin runs. */
function busyDirs(): string[] {
  return [home, cargoHome, workspaceRoot, workspaceDataDirectory];
}

function listBusyDir(dir: string, now: bigint): void {
  try {
    const { ino, mtimeNs } = statSync(dir, { bigint: true });
    const known = watches.get(dir);
    const last = known?.ino === ino ? known : undefined;
    // A change in the tick of the last listing may have followed it.
    if (last && mtimeNs < last.ns) return;
    const names = new Set(readdirSync(dir));
    const added = last?.added ?? new Map<string, bigint>();
    const removed = last?.removed ?? new Map<string, bigint>();
    if (last) {
      for (const name of names) if (!last.names.has(name)) added.set(name, now);
      for (const name of last.names)
        if (!names.has(name)) removed.set(name, now);
    }
    const firstNs = last?.firstNs ?? now;
    watches.set(dir, { ino, names, added, removed, firstNs, ns: now });
  } catch {
    watches.delete(dir);
  }
}

/** The watch on `dir` brought up to date, if it began by `startedNs`. */
function watchSince(dir: string, startedNs: bigint): DirWatch | null {
  if (startStamp() === null) return null;
  const watch = watches.get(dir);
  return watch && watch.firstNs <= startedNs ? watch : null;
}

/**
 * Whether `path`'s entry in the busy directory `dir` was added, removed or
 * replaced at or after `startedNs`. The directory's own time says nothing about
 * one entry. An entry both added and removed between two listings goes
 * unnoticed.
 */
function entryChangedSince(
  dir: string,
  path: string,
  startedNs: bigint
): boolean {
  const watch = watchSince(dir, startedNs);
  if (!watch) return true;
  const name = relative(dir, path).split(sep)[0];
  if (
    (watch.added.get(name) ?? -1n) >= startedNs ||
    (watch.removed.get(name) ?? -1n) >= startedNs
  ) {
    return true;
  }
  const entry = lstatSync(join(dir, name), {
    bigint: true,
    throwIfNoEntry: false,
  });
  return !!entry && entry.ctimeNs >= startedNs;
}

/**
 * Dates the last time a path, or a directory or symlink leading to it, could
 * have been moved into place. Moving one leaves the times below it alone, but
 * moves its own ctime and its parent's, so the earlier of the two bounds it.
 * Dates are kept, so ask for them only after reading what they vouch for.
 */
function moveDates(): (path: string) => bigint {
  const dates = new Map<string, bigint>();
  const dirCtimes = new Map<string, bigint>();
  const ctimeOf = (dir: string): bigint => {
    let ctimeNs = dirCtimes.get(dir);
    if (ctimeNs === undefined) {
      ({ ctimeNs } = statSync(dir, { bigint: true }));
      dirCtimes.set(dir, ctimeNs);
    }
    return ctimeNs;
  };
  const dateOf = (path: string): bigint => {
    const known = dates.get(path);
    if (known !== undefined) return known;
    const dir = dirname(path);
    // Ends a symlink loop.
    dates.set(path, 0n);
    if (dir === path) return 0n;
    let date = dateOf(dir);
    const include = (other: bigint) => {
      if (other > date) date = other;
    };
    try {
      const entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (entry) {
        const parentNs = ctimeOf(dir);
        const movedNs = entry.ctimeNs < parentNs ? entry.ctimeNs : parentNs;
        // Both change all the time for a busy directory in another one.
        const watch = watches.get(path);
        const heldNs = watch?.ino === entry.ino ? watch.firstNs - 1n : movedNs;
        include(heldNs < movedNs ? heldNs : movedNs);
        if (entry.isSymbolicLink()) {
          include(dateOf(resolve(realpathSync(dir), readlinkSync(path))));
        }
      }
    } catch {
      // Removed since, or unreadable, which its fingerprint covers.
    }
    dates.set(path, date);
    return date;
  };
  return dateOf;
}

/** Whether a call that started at `startedNs` wrote `path` where nothing was. */
function createdSince(
  path: string,
  writes: ReadonlySet<string>,
  startedNs: bigint
): boolean {
  if (!writes.has(path) || dirname(path) !== workspaceDataDirectory) {
    return false;
  }
  const added = watchSince(dirname(path), startedNs)?.added.get(basename(path));
  // The listing made as the call started finds what was there before it.
  return added !== undefined && added > startedNs;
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

function statOrNull(path: string): BigIntStats | null {
  try {
    return statSync(path, { bigint: true });
  } catch {
    return null;
  }
}

/** What a stat says of a path that exists. */
interface Seen {
  isFile: boolean;
  isDirectory: boolean;
  /** As `describe` gives it. */
  stat: string;
  mtimeNs: bigint;
  /** `null` for a hardlinked file, as `ownCtime` gives it. */
  ctimeNs: bigint | null;
}

/** Stats every path, or the links themselves, with `null` for an absent one. */
function seeAll(paths: string[], followLinks = true): Array<Seen | null> {
  const all = statPaths(paths, followLinks);
  if (!all) {
    return paths.map((path) => {
      const s = followLinks
        ? statOrNull(path)
        : lstatSync(path, { bigint: true, throwIfNoEntry: false });
      return s
        ? {
            isFile: s.isFile(),
            isDirectory: s.isDirectory(),
            stat: describe(s),
            mtimeNs: s.mtimeNs,
            ctimeNs: ownCtime(s),
          }
        : null;
    });
  }
  const { kinds, stats, mtimes, ctimes } = all;
  return stats.map((stat, i) =>
    kinds[i] === 0
      ? null
      : {
          isFile: kinds[i] === 1,
          isDirectory: kinds[i] === 2,
          stat,
          mtimeNs: mtimes[i],
          ctimeNs: ctimes[i] || null,
        }
  );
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
function recordedStat({ stat, mtimeNs }: Pick<Seen, 'stat' | 'mtimeNs'>) {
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
  if (isWorkspaceIndex(path)) {
    // Rewritten by every walk with a new time, so its bytes always differ.
    const files = hashFilesArchive(path);
    if (files !== null) return `files:${files}`;
  }
  return `hash:${hashFile(path) ?? '-'}`;
}

const MAX_HASHED_FILES = 50_000;
/** Contents already hashed, by stat and path. Plugins load many of the same modules. */
const hashedFiles = new Map<string, string>();

/** `portableFingerprint` of each file that still has the stat it is given with. */
function portableFingerprints(
  files: Array<[path: string, s: Seen]>
): Map<string, string> {
  const found = new Map<string, string>();
  const unhashed: Array<[path: string, s: Seen]> = [];
  for (const file of files) {
    const [path, s] = file;
    const known = hashedFiles.get(`${s.stat}|${path}`);
    if (known === undefined) unhashed.push(file);
    else found.set(path, known);
  }
  const paths = unhashed.map(([path]) => path);
  const hashes = hashFiles(paths);
  const portables = paths.map((path, i) =>
    isWorkspaceIndex(path)
      ? portableFingerprint(path)
      : `hash:${hashes[i] ?? '-'}`
  );
  const now = seeAll(paths);
  if (hashedFiles.size > MAX_HASHED_FILES) hashedFiles.clear();
  for (const [i, [path, s]] of unhashed.entries()) {
    const { stat } = s;
    const portable = portables[i];
    if (now[i]?.stat !== stat) continue;
    found.set(path, portable);
    // A racy stat may not show the next edit, so its hash is not kept.
    if (recordedStat(s) === stat) hashedFiles.set(`${stat}|${path}`, portable);
  }
  return found;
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

/**
 * The directory's entries, each as its kind (`f`ile, `d`irectory, `l`ink or
 * `o`ther) followed by its name, or `-` when it cannot be listed. A listing
 * with file types reports the kinds without checking the entries.
 */
function listingFingerprint(dir: string): string {
  try {
    return hashArray(
      readdirSync(dir, { withFileTypes: true })
        .map((entry) => {
          const kind = entry.isFile()
            ? 'f'
            : entry.isDirectory()
              ? 'd'
              : entry.isSymbolicLink()
                ? 'l'
                : 'o';
          return kind + entry.name;
        })
        .sort()
    );
  } catch {
    return '-';
  }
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

/**
 * Where Gradle and mvnd list their running daemons. A build that opens it hands
 * its work to one, whose reads are not traced when it was already running.
 */
const buildDaemonRegistry =
  /[\\/](daemon|mvnd[\\/]registry)[\\/][^\\/]+[\\/]registry\.bin(\.lock)?$/;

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
  previous: { pluginCaches: Array<[path: string, fingerprint: string]> },
  call: CallReads
): string | undefined {
  const known = new Set(
    previous.pluginCaches.map(([path]) => fromStored(path))
  );
  const written = new Set(call.writes);
  const unknown = (path: string) => isPluginCache(path) && !known.has(path);
  return (
    call.reads.find(
      (path) => unknown(path) && pathKinds([path])[0][0] !== 'd'
    ) ??
    call.probes.find(
      (path) =>
        unknown(path) && !written.has(path) && pathKinds([path])[0][0] === 'f'
    )
  );
}

/**
 * macOS's certificate stores and system preferences. Any process with an HTTPS
 * client reads them, as nx's own does in each worker, and other programs write
 * to them all the time.
 */
const macosSystemState =
  /^(\/private\/var\/db\/mds|(\/System|\/Users\/[^/]+)?\/Library\/(Keychains|Security|Preferences\/([^/]+\/)?com\.apple\.[^/]+))(\/|$)/;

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

/** The config module Vite writes, imports and deletes while it loads a config. */
const viteTemp = /[\\/]node_modules[\\/]\.vite-temp([\\/]|$)/;

/** Files that change for reasons unrelated to what a plugin computes. */
function isNoise(path: string): boolean {
  if (isUnder(path, mavenStatus)) return true;
  if (viteTemp.test(path) || cargoStores.some((dir) => isUnder(path, dir))) {
    return true;
  }
  if (derivedDirs.some((dir) => isUnder(path, dir))) {
    return true;
  }
  if (process.platform === 'darwin' && macosSystemState.test(path)) {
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
  const log = traceLogOf(markers);
  if (!log.advance()) return null;
  const call = log.finished.get(traceId);
  if (!call) return null;
  log.finished.delete(traceId);
  return log.traceOf(call);
}

/**
 * The reads and listings of the worker loading the plugin, up to the first call
 * marker. Read once the load has answered, so everything that shaped the answer
 * is already in the log.
 */
export function readLoadTrace(markers: TraceMarkers): CallTrace | null {
  const log = traceLogOf(markers);
  return log.advance() ? log.traceOf(null) : null;
}

/**
 * The directories `resolve` steps out of when it drops each `name/..` in
 * `raw`, up to the first missing one, where the kernel stops too. The kernel
 * steps out of where `name` leads, which is the same directory only while
 * `name` is not a symlink, so those directories are probed. `null` when one is
 * neither a real directory nor missing. Windows resolves `..` the same way
 * `resolve` does.
 */
function parentsLeftByDotDot(
  raw: string
): { parents: string[]; missing: boolean } | null {
  const parents: string[] = [];
  if (process.platform === 'win32' || raw[0] !== '/' || !raw.includes('/..'))
    return { parents, missing: false };
  const parts = raw.split('/');
  for (let i = 1; i < parts.length; i++) {
    if (parts[i] !== '..') continue;
    const parent = resolve('/', ...parts.slice(0, i));
    const s = lstatSync(parent, { throwIfNoEntry: false });
    if (s && !s.isDirectory()) return null;
    parents.push(parent);
    if (!s) return { parents, missing: true };
  }
  return { parents, missing: false };
}

/** `resolve` for a logged path, which is nearly always normalized already. */
function normalized(path: string): string {
  return process.platform !== 'win32' &&
    path[0] === '/' &&
    !path.endsWith('/') &&
    !path.includes('//') &&
    !path.includes('/.')
    ? path
    : resolve(path);
}

interface TraceSpan {
  reads: Set<string>;
  listings: Set<string>;
  probes: Set<string>;
  writes: Set<string>;
  /** What a tool that reported its inputs wrote for the plugin to read back. */
  outputs: Set<string>;
  spawned: boolean;
  sawWorkerScript: boolean;
  distrusted: boolean;
}

function newSpan(): TraceSpan {
  return {
    reads: new Set(),
    listings: new Set(),
    probes: new Set(),
    writes: new Set(),
    outputs: new Set(),
    spawned: false,
    sawWorkerScript: false,
    distrusted: false,
  };
}

/** Finished calls kept for their caller to read. Older ones read as untraced. */
const MAX_FINISHED_CALLS = 64;

/**
 * A worker's read log, parsed as it grows. The worker appends to it for its
 * whole life, so each read parses only the complete lines added since the last.
 */
class TraceLog {
  private offset = 0;
  private load = newSpan();
  private loadDone = false;
  private readonly active = new Map<string, TraceSpan>();
  readonly finished = new Map<string, TraceSpan>();

  constructor(private readonly markers: TraceMarkers) {}

  /** Parses what was appended since the last call. `false` when unreadable. */
  advance(): boolean {
    let fd: number;
    try {
      fd = openSync(this.markers.logPath, 'r');
    } catch {
      return false;
    }
    try {
      const size = fstatSync(fd).size;
      if (size <= this.offset) return true;
      const bytes = Buffer.alloc(size - this.offset);
      let filled = 0;
      while (filled < bytes.length) {
        const n = readSync(
          fd,
          bytes,
          filled,
          bytes.length - filled,
          this.offset + filled
        );
        if (n === 0) break;
        filled += n;
      }
      // A line still being written is left for the next read.
      const end = bytes.lastIndexOf(0x0a, filled - 1);
      if (end < 0) return true;
      const lines = bytes.toString('utf8', 0, end).split('\n');
      this.offset += end + 1;
      for (const line of lines) {
        try {
          this.parse(line);
        } catch (e) {
          this.distrust(`could not parse ${line}: ${e}`);
        }
      }
      return true;
    } catch {
      return false;
    } finally {
      closeSync(fd);
    }
  }

  /** The load plus `call`, or the load alone, or `null` when either is untrusted. */
  traceOf(call: TraceSpan | null): CallTrace | null {
    if (this.load.distrusted || call?.distrusted) return null;
    if (!this.load.sawWorkerScript && !call?.sawWorkerScript) return null;
    const union = (key: 'reads' | 'listings' | 'probes' | 'writes') => [
      ...new Set([
        ...this.load[key],
        ...[...(call?.[key] ?? [])].filter((path) => !call?.outputs.has(path)),
      ]),
    ];
    return {
      reads: union('reads'),
      listings: union('listings'),
      probes: union('probes'),
      writes: union('writes'),
      spawned: this.load.spawned || !!call?.spawned,
      loaded: [...this.load.reads, ...this.load.listings, ...this.load.probes],
    };
  }

  /** The load, or every call open now: what the line being parsed belongs to. */
  private openSpans(): TraceSpan[] {
    return this.loadDone ? [...this.active.values()] : [this.load];
  }

  private distrust(reason: string): void {
    const spans = this.openSpans();
    if (spans.length === 0) return;
    logger.verbose(`[plugin-evaluation-cache] untraced: ${reason}`);
    for (const span of spans) span.distrusted = true;
  }

  private parse(line: string): void {
    if (!line || line.startsWith('!calls: ')) return;
    if (line.startsWith('!begin ')) {
      // Reads before any call marker are the worker loading the plugin.
      this.loadDone = true;
      const id = line.slice(7);
      // A createNodes replay and the hook it runs for share an id, one after the other.
      this.active.set(id, this.finished.get(id) ?? newSpan());
      this.finished.delete(id);
      return;
    }
    if (line.startsWith('!end ')) {
      const id = line.slice(5);
      const span = this.active.get(id);
      if (span) {
        this.active.delete(id);
        this.finished.set(id, span);
        if (this.finished.size > MAX_FINISHED_CALLS) {
          this.finished.delete(this.finished.keys().next().value!);
        }
      }
      return;
    }
    const spans = this.openSpans();
    if (spans.length === 0) return;
    const record = (key: 'reads' | 'listings' | 'probes', path: string) => {
      if (isNoise(path)) return;
      for (const span of spans) span[key].add(path);
    };
    // A path that is not UTF-8 would be fingerprinted under the wrong name.
    if (line.includes('\uFFFD')) {
      return this.distrust('a logged path is not valid UTF-8');
    }
    if (line.startsWith('!untraced ')) return this.distrust(line.slice(10));
    const left = parentsLeftByDotDot(
      line.replace(/^!(list|probe|write|failed|output) /, '')
    );
    if (!left) {
      return this.distrust(`${line} steps out of a symlink with ..`);
    }
    for (const parent of left.parents) record('probes', parent);
    // It failed at the missing directory, so nothing past there was reached.
    if (left.missing) return;
    if (line.startsWith('!failed ')) {
      const path = normalized(line.slice(8));
      if (isNoise(path)) return;
      return this.distrust(
        `an open of ${path} failed for a reason no fingerprint covers`
      );
    }
    if (line.startsWith('!list '))
      return record('listings', normalized(line.slice(6)));
    if (line.startsWith('!probe '))
      return record('probes', normalized(line.slice(7)));
    if (line.startsWith('!write ')) {
      const path = normalized(line.slice(7));
      if (!isNoise(path)) for (const span of spans) span.writes.add(path);
      return;
    }
    if (line.startsWith('!output ')) {
      const path = normalized(line.slice(8));
      for (const span of spans) span.outputs.add(path);
      return;
    }
    if (line.startsWith('!exec ')) {
      for (const span of spans) span.spawned = true;
      return;
    }
    const path = normalized(line);
    if (samePath(path, this.markers.workerScript)) {
      for (const span of spans) span.sawWorkerScript = true;
    }
    record('reads', path);
  }
}

const traceLogs = new WeakMap<TraceMarkers, TraceLog>();

function traceLogOf(markers: TraceMarkers): TraceLog {
  let log = traceLogs.get(markers);
  if (!log) {
    log = new TraceLog(markers);
    traceLogs.set(markers, log);
  }
  return log;
}

/**
 * What decides which plugin code runs and on what: the plugin and its options,
 * the entry Nx resolved for it, which the worker imports without resolving it
 * again, and the runtime that starts the worker.
 */
function identityOf(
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
  return call.spawned ? { ...call.env, all: true } : call.env;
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
  for (const [dir, names] of listings) {
    if (listingFingerprint(fromStored(dir)) !== names) {
      if (log) {
        logger.verbose(
          `[plugin-evaluation-cache] ${plugin}: ${dir} entries changed`
        );
      }
      return null;
    }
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

/**
 * Fingerprints what a traced run read, listed and probed, or `null` when any
 * path changed at or after `startedOf(path)`, the time the run could first
 * have seen it, because the run may have seen either version.
 */
function fingerprintTrace(
  plugin: string,
  paths: ReadonlySet<string>,
  dirs: Iterable<string>,
  probed: Iterable<string>,
  written: ReadonlySet<string>,
  startedOf: (path: string) => bigint,
  previous?: Fingerprints | null
): Fingerprints | null {
  // A file whose stat matches the previous entry keeps its portable part.
  const known = new Map(previous?.inputs ?? []);
  const changed = (path: string) => {
    logger.verbose(
      `[plugin-evaluation-cache] not caching ${plugin}: ${path} changed while it ran`
    );
    return null;
  };
  const changedDuringCall = (path: string, s: Seen) => {
    const startedNs = startedOf(path);
    return s.mtimeNs >= startedNs || (s.ctimeNs ?? 0n) >= startedNs;
  };

  // Creating or removing a path touches its nearest surviving ancestor, and
  // creating or renaming one also moves its own ctime, which `entry` holds.
  // `parents` and `movedAt` keep what they checked, so create both only after
  // reading what is recorded of `path`.
  const addedOrRemovedDuringCall = (
    path: string,
    entry: Seen | null,
    parents: Map<string, Seen | null>,
    movedAt: (path: string) => bigint
  ): boolean => {
    if (movedAt(dirname(path)) >= startedOf(path)) return true;
    if (entry?.ctimeNs && entry.ctimeNs < startedOf(path)) return false;
    for (let dir = dirname(path); ; dir = dirname(dir)) {
      let parent = parents.get(dir);
      if (parent === undefined) {
        [parent] = seeAll([dir]);
        parents.set(dir, parent);
      }
      if (parent) {
        return (
          changedDuringCall(path, parent) &&
          (!busyDirs().includes(dir) ||
            entryChangedSince(dir, path, startedOf(path)))
        );
      }
      if (dirname(dir) === dir) return false;
    }
  };

  const stats = new Map<string, Seen | null>();
  const read = [...paths];
  for (const [i, s] of seeAll(read).entries()) stats.set(read[i], s);
  // A stat reports a file's size and times as well as whether it exists, and
  // the tracers log it as a probe, so a probed file is checked as if read.
  const onlyProbed = [...probed].filter(
    (path) => !stats.has(path) && !written.has(path)
  );
  for (const [i, s] of seeAll(onlyProbed).entries()) {
    if (s?.isFile) stats.set(onlyProbed[i], s);
  }

  const inputs: Fingerprints['inputs'] = [];
  const listed = new Set(dirs);
  const unhashed: Array<[path: string, s: Seen]> = [];
  const inputParents = new Map<string, Seen | null>();
  const inputMovedAt = moveDates();
  for (const path of [...stats.keys()].sort()) {
    const s = stats.get(path);
    if (!s) {
      // Gone because the run removed what it wrote: absent is what it left.
      if (
        !written.has(path) &&
        addedOrRemovedDuringCall(
          path,
          seeAll([path], false)[0],
          inputParents,
          inputMovedAt
        )
      )
        return changed(path);
      inputs.push([toStored(path), '-']);
      continue;
    }
    // A tracer can log a directory open as a read, as Windows does for the
    // open behind readdir. Checking it as a listing makes one the call could
    // not open miss once it can be listed.
    if (s.isDirectory) {
      if (!isUnder(path, workspaceDataDirectory)) listed.add(path);
      continue;
    }
    if (changedDuringCall(path, s) || inputMovedAt(path) >= startedOf(path)) {
      return changed(path);
    }
    const before = known.get(toStored(path));
    if (before?.startsWith(`${s.stat}|`)) {
      inputs.push([toStored(path), before]);
    } else {
      unhashed.push([path, s]);
    }
  }
  const portables = portableFingerprints(unhashed);
  for (const [path, s] of unhashed) {
    const portable = portables.get(path);
    // An edit between the stat and the hash would pair the stat of what the
    // call read with the hash of what replaced it.
    if (portable === undefined) return changed(path);
    inputs.push([toStored(path), `${recordedStat(s)}|${portable}`]);
  }

  const listings: Fingerprints['listings'] = [];
  // Fingerprint before stat, so an entry added in between moves the mtime.
  const listingFps = [...listed]
    .sort()
    .map((dir) => [dir, listingFingerprint(dir)] as const);
  const listingMovedAt = moveDates();
  for (const [dir, fp] of listingFps) {
    const [s] = seeAll([dir]);
    if (
      s
        ? changedDuringCall(dir, s) || listingMovedAt(dir) >= startedOf(dir)
        : addedOrRemovedDuringCall(
            dir,
            seeAll([dir], false)[0],
            new Map(),
            listingMovedAt
          )
    )
      return changed(dir);
    listings.push([toStored(dir), fp]);
  }

  const probes: Fingerprints['probes'] = [];
  const probedPaths = [...probed];
  // Before the checks, so a path created in between moves the parent's mtime.
  const kinds = pathKinds(probedPaths);
  const entries = seeAll(probedPaths, false);
  const probeParents = new Map<string, Seen | null>();
  const probeMovedAt = moveDates();
  for (const [i, path] of probedPaths.entries()) {
    if (
      !written.has(path) &&
      addedOrRemovedDuringCall(path, entries[i], probeParents, probeMovedAt)
    )
      return changed(path);
    probes.push([toStored(path), kinds[i]]);
  }
  // Stored paths sort the same in every checkout, so equal content is one entry.
  for (const recorded of [inputs, listings, probes]) {
    recorded.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  }
  return { inputs, listings, probes };
}

/**
 * A path the previous entry recorded that this call did not touch and that has
 * changed since, or `null`. The call may have answered from what the worker
 * kept of the old version, such as a module `require` cached.
 */
function changedCarriedInput(
  previous: Fingerprints,
  call: CallReads,
  now: Fingerprints
): string | null {
  const touched = new Set(
    [...call.reads, ...call.listings, ...call.probes, ...call.writes].map(
      toStored
    )
  );
  const content = (fp: string) => fp.slice(fp.indexOf('|') + 1);
  const movedAt = moveDates();
  // A worker that started after the change cannot have kept the old version.
  const predatesWorker = (stored: string) => {
    const { loadStartedNs } = call;
    const path = fromStored(stored);
    const s = statSync(path, { bigint: true, throwIfNoEntry: false });
    const ctime = s && ownCtime(s);
    return (
      !!ctime &&
      !!loadStartedNs &&
      ctime < loadStartedNs &&
      movedAt(path) < loadStartedNs
    );
  };
  const carried = <F extends string>(
    before: Array<[string, F]>,
    after: Array<[string, F]>,
    same: (a: F, b: F) => boolean
  ) => {
    const current = new Map(after);
    for (const [path, fp] of before) {
      if (touched.has(path)) continue;
      const fpNow = current.get(path);
      if (fpNow !== undefined && same(fp, fpNow)) continue;
      if (!predatesWorker(path)) return path;
    }
    return null;
  };
  return (
    carried(previous.inputs, now.inputs, (a, b) => content(a) === content(b)) ??
    carried(previous.listings, now.listings, (a, b) => a === b) ??
    carried(previous.probes, now.probes, (a, b) => a === b)
  );
}

/** A fingerprint's part that holds in any checkout. */
function portablePart(fp: string): string {
  return fp.slice(fp.indexOf('|') + 1);
}

/** What an entry holds for every checkout, with inputs stripped of their stats. */
function toRecord<E extends Fingerprints>(entry: E): string {
  return JSON.stringify({
    ...entry,
    inputs: entry.inputs.map(([path, fp]) => [path, portablePart(fp)]),
  });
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

/** Names what an entry holds. Stats are left out, since they differ by checkout. */
function contentStamp(
  key: string,
  { inputs, listings, probes }: Fingerprints
): string {
  return hashObject([
    key,
    inputs.map(([path, fp]) => [path, portablePart(fp)]),
    listings,
    probes,
  ]);
}

/** What decides an entry's key besides the hook's arguments. */
interface EntryHeader {
  env: EnvReads;
  /** The createDependencies context fields the plugin read. */
  contextFields?: string[];
}

type StoredEntry<Extra extends object> = Fingerprints &
  Extra &
  EntryHeader & { id: string; key: string };

/**
 * The entry this checkout last stored, which its next one carries inputs
 * forward from.
 */
type Baseline<Extra extends object> = StoredEntry<Extra> & {
  /** The plugin's own cache files, as the call that stored the entry left them. */
  pluginCaches: Array<[path: string, fingerprint: string]>;
};

/** The entries one plugin has for one hook, or for its load. */
class EntryStore<T, Extra extends object = object> {
  private readonly slot: string;

  constructor(identity: string[]) {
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
        key,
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

  baseline(): Baseline<Extra> | null {
    const stored = withPluginCache(
      (db) => db.baseline(this.slot, workspaceRoot),
      null
    );
    return (
      stored && {
        ...fromRecord<Fingerprints & Extra>(stored.record, stored.stats),
        ...(JSON.parse(stored.header) as EntryHeader),
        id: stored.id,
        key: stored.key,
        pluginCaches: JSON.parse(stored.pluginCaches),
      }
    );
  }

  /** Whether the entry was stored, as this checkout's baseline. */
  store(
    entry: Fingerprints &
      Extra &
      EntryHeader & {
        key: string;
        pluginCaches: Array<[path: string, fingerprint: string]>;
      },
    stamp: string,
    result: T
  ): boolean {
    const { key, env, contextFields, pluginCaches, ...record } = entry;
    const onlyRoot = namesWorkspaceRoot(result) ? workspaceRoot : undefined;
    const serialized = JSON.stringify({ result });
    return withPluginCache((db) => {
      db.store({
        // The result counts, because it lists the files each checkout processed.
        id: hashArray([this.slot, stamp, onlyRoot ?? '', serialized]),
        slot: this.slot,
        key,
        onlyRoot,
        header: JSON.stringify({ env, contextFields } satisfies EntryHeader),
        record: toRecord(record as unknown as Fingerprints),
        result: serialized,
        workspaceRoot,
        stats: toStats(entry.inputs),
        pluginCaches: JSON.stringify(pluginCaches),
      });
      return true;
    }, false);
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
    this.entries = new EntryStore(this.identity);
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

  store(result: T, call: CallReads, startedNs: bigint): void {
    const fingerprints = fingerprintTrace(
      this.identity[3],
      new Set(call.reads.filter((p) => !isPluginCache(p))),
      call.listings.filter((d) => !isUnder(d, workspaceDataDirectory)),
      call.probes.filter((p) => !isPluginCache(p)),
      new Set(call.writes),
      () => startedNs,
      this.entries.baseline()
    );
    if (!fingerprints) return;
    const env = envOf(call);
    const key = this.key(env);
    this.entries.store(
      { key, env, ...fingerprints, pluginCaches: [] },
      contentStamp(key, fingerprints),
      result
    );
  }
}

export type CachedHook =
  | 'createNodes'
  | 'createDependencies'
  | 'createMetadata';

/**
 * One hook's results for one plugin, each reused while its scope (the hook's
 * arguments, reduced to what decides the answer) and everything its call read
 * or listed are unchanged.
 */
class HookCache<T, Extra extends object = object> {
  /** Whether a call did what no later one can be stored for either. */
  private neverStorable = false;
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
    this.entries = new EntryStore([hook, ...this.identity]);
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

  recordUnstored(untraced: boolean): void {
    this.entries.recordFailure(untraced || this.neverStorable);
  }

  /** Names what one stored entry holds, so a result derived from it can key on it. */
  protected stampOf(entry: Fingerprints & Extra & { key: string }): string {
    return contentStamp(entry.key, entry);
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

  protected async storeEntry(
    scope: string[],
    result: T,
    call: CallReads,
    callStartedNs: bigint,
    bypassedPluginCaches: boolean,
    extra: (result: T) => Extra | Promise<Extra>
  ): Promise<string | null> {
    const baseline = this.entries.baseline();
    const previous = bypassedPluginCaches ? null : baseline;
    if (!bypassedPluginCaches && !previous) {
      // Nothing to carry forward, and plugin caches may have skipped reads.
      return null;
    }
    if (
      [...call.reads, ...call.writes, ...call.probes].some((path) =>
        buildDaemonRegistry.test(path)
      )
    ) {
      logger.verbose(
        `[plugin-evaluation-cache] not caching ${this.plugin}: a build daemon did its work, and its reads are not traced`
      );
      this.neverStorable = true;
      return null;
    }
    const unrecorded = previous && unrecordedPluginCache(previous, call);
    if (unrecorded) {
      logger.verbose(
        `[plugin-evaluation-cache] not caching: the plugin used ${unrecorded}, which a call this cache did not record may have filled`
      );
      return null;
    }
    const paths = new Set<string>();
    const writes = new Set(call.writes);
    const pluginCaches = new Set<string>(call.writes.filter(isPluginCache));
    for (const path of call.reads) {
      if (isPluginCache(path)) {
        // A cache file this call created holds only what the call worked out
        // from reads recorded here. One that was already there may not.
        if (
          bypassedPluginCaches &&
          !createdSince(path, writes, call.loadStartedNs ?? callStartedNs)
        ) {
          logger.verbose(
            `[plugin-evaluation-cache] not caching ${this.plugin}: it read ${path} with plugin caches off`
          );
          this.neverStorable = true;
          return null;
        }
        pluginCaches.add(path);
        continue;
      }
      paths.add(path);
    }
    for (const [path] of previous?.inputs ?? []) paths.add(fromStored(path));
    for (const [path] of previous?.pluginCaches ?? [])
      pluginCaches.add(fromStored(path));

    const probes = new Set<string>();
    for (const path of call.probes) {
      if (isPluginCache(path)) pluginCaches.add(path);
      else probes.add(path);
    }
    for (const [path] of previous?.probes ?? []) probes.add(fromStored(path));

    const dirs = new Set<string>();
    for (const dir of call.listings) {
      // Plugin caches list their own directory as they rewrite it.
      if (!isUnder(dir, workspaceDataDirectory)) dirs.add(dir);
    }
    for (const [dir] of previous?.listings ?? []) dirs.add(fromStored(dir));

    const { loadStartedNs } = call;
    if (call.loaded.length && loadStartedNs === undefined) {
      logger.verbose(
        `[plugin-evaluation-cache] not caching ${this.plugin}: the worker's load has no start time to check its reads against`
      );
      return null;
    }
    // The worker read these while loading, before the call started, and its
    // result may come from what it kept of them.
    const loaded = new Set(call.loaded);
    const fingerprints = fingerprintTrace(
      this.plugin,
      paths,
      dirs,
      probes,
      new Set(call.writes),
      (path) =>
        loaded.has(path)
          ? (loadStartedNs ?? callStartedNs)
          : (call.earlier?.get(path) ?? callStartedNs),
      baseline
    );
    if (!fingerprints) return null;
    const stale = previous && changedCarriedInput(previous, call, fingerprints);
    if (stale) {
      logger.verbose(
        `[plugin-evaluation-cache] not caching ${this.plugin}: ${stale} changed, and the call answered without reading it again`
      );
      return null;
    }
    const env = mergeEnvReads(previous?.env, envOf(call));
    const entry = {
      ...fingerprints,
      ...(await extra(result)),
      key: this.key(scope, env),
      env,
      pluginCaches: [...pluginCaches].sort().flatMap((path) => {
        const fp = cacheFingerprint(path);
        return fp ? [[toStored(path), fp] as [string, string]] : [];
      }),
    };
    const stamp = this.stampOf(entry);
    return this.entries.store(entry, stamp, result) ? stamp : null;
  }
}

/**
 * Whether a result spells out the workspace root, as an absolute path in a
 * target's options does, so it may be wrong in a copy of the workspace.
 */
function namesWorkspaceRoot(result: unknown): boolean {
  const json = JSON.stringify(result) ?? '';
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

  /** Makes the call with `context` the last one, whenever earlier ones finish. */
  startCall(context: CreateNodesContext): void {
    this.lastContext = context;
    this.stamp = null;
  }

  /**
   * Adds the matched config files and the listing, which a plugin can build
   * state from without opening them.
   */
  protected stampOf(
    entry: Fingerprints & {
      key: string;
      configFiles: string[];
      projectRoots: string[];
      listingHash: string;
    }
  ): string {
    return hashArray([
      super.stampOf(entry),
      entry.listingHash,
      ...entry.configFiles,
    ]);
  }

  constructor(
    name: string,
    index: number | undefined,
    plugin: PluginConfiguration,
    pluginPath: string
  ) {
    super('createNodes', name, index, plugin, pluginPath);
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
    if (this.lastContext === context) this.stamp = this.stampOf(entry);
    return entry.result;
  }

  async store(
    configFiles: readonly string[],
    context: CreateNodesContext,
    results: CreateNodesResults,
    call: CallReads,
    callStartedNs: bigint,
    bypassedPluginCaches: boolean
  ): Promise<boolean> {
    const files = [...configFiles].sort();
    const stamp = await this.storeEntry(
      contextScope(context),
      results,
      call,
      callStartedNs,
      bypassedPluginCaches,
      async (result) => {
        const projectRoots = projectRootsOf(result);
        return {
          configFiles: files,
          projectRoots,
          listingHash: await this.listingHash(
            context.workspaceRoot,
            files,
            projectRoots
          ),
        };
      }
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
 * so they are hashed once per build. `fileMap` is not: its deps change as
 * other plugins finish.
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
const filesToProcessHashes = new WeakMap<FileMap, string>();
const projectsHashes = new WeakMap<object, string>();
const externalNodesHashes = new WeakMap<object, string>();

const dependenciesContextFields: Record<
  DependenciesContextField,
  (context: CreateDependenciesContext) => string
> = {
  fileMap: (context) => fileMapContentHash(context.fileMap),
  filesToProcess: (context) =>
    sharedHash(filesToProcessHashes, context.filesToProcess, filesHash),
  projects: (context) =>
    sharedHash(projectsHashes, context.projects, hashObject),
  externalNodes: (context) =>
    sharedHash(externalNodesHashes, context.externalNodes ?? {}, hashObject),
};

/**
 * Each plugin call gets its own context object, so its lookup and store share
 * these hashes and every stored entry is checked against the same ones. The
 * exception is `fileMap`, which `pinFileMap` rehashes as the worker is sent it.
 */
const contextFieldHashes = new WeakMap<
  CreateDependenciesContext,
  Map<DependenciesContextField, string>
>();

function contextFieldHash(
  context: CreateDependenciesContext,
  field: DependenciesContextField
): string {
  let hashes = contextFieldHashes.get(context);
  if (!hashes) {
    hashes = new Map();
    contextFieldHashes.set(context, hashes);
  }
  let hash = hashes.get(field);
  if (hash === undefined) {
    hash = dependenciesContextFields[field](context);
    hashes.set(field, hash);
  }
  return hash;
}

type ProcessedFile = [file: string, hash: string];

/**
 * Splits the files the plugin was asked to process out of what it read, as
 * pairs of file and hash that lookups check against the file map instead of
 * stating each file. `null` means one no longer has the hash Nx gave it, so
 * the result may not match the key it would be stored under.
 */
function splitProcessedReads(
  call: CallReads,
  context: CreateDependenciesContext
): { call: CallReads; processed: ProcessedFile[] } | null {
  const { projectFileMap, nonProjectFiles } = context.filesToProcess;
  const hashes = new Map<string, FileData>();
  for (const data of [
    ...nonProjectFiles,
    ...Object.values(projectFileMap).flat(),
  ]) {
    hashes.set(join(context.workspaceRoot, data.file), data);
  }
  const processed: ProcessedFile[] = [];
  const reads: string[] = [];
  for (const path of call.reads) {
    const data = hashes.get(path);
    if (!data) {
      reads.push(path);
    } else if (hashFile(path) === data.hash) {
      processed.push([data.file, data.hash]);
    } else {
      return null;
    }
  }
  return { call: { ...call, reads }, processed };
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

export class CreateDependenciesCache extends HookCache<
  StoredDependencies,
  { contextFields: string[] }
> {
  constructor(
    name: string,
    index: number | undefined,
    plugin: PluginConfiguration,
    pluginPath: string
  ) {
    super('createDependencies', name, index, plugin, pluginPath);
  }

  /**
   * Hashes the file map as the worker is sent it. Other plugins add to its
   * files' deps until then, so the hash from the lookup can describe a map
   * this call never saw. Call it in the same tick as the send.
   */
  pinFileMap(context: CreateDependenciesContext): void {
    const hashes = contextFieldHashes.get(context) ?? new Map();
    hashes.set('fileMap', dependenciesContextFields.fileMap(context));
    contextFieldHashes.set(context, hashes);
  }

  /**
   * Keys on the context fields the plugin read, so an edit only misses the
   * plugins that looked at the files. `createNodesStamp` names the createNodes
   * entry whose in-memory state the plugin replays from, for a plugin whose
   * dependencies come from createNodes.
   */
  private scope(
    context: CreateDependenciesContext,
    fields: readonly string[],
    createNodesStamp: string | undefined
  ): string[] {
    const scope = [createNodesStamp ?? '', ...contextScope(context)];
    for (const field of Object.keys(dependenciesContextFields).sort()) {
      if (fields.includes(field)) {
        scope.push(
          field,
          contextFieldHash(context, field as DependenciesContextField)
        );
      }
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
    call: CallReads,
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
    const fields = [
      ...new Set([...(previous?.contextFields ?? []), ...contextFields]),
    ];
    const split = fields.includes('filesToProcess')
      ? splitProcessedReads(call, context)
      : { call, processed: [] };
    if (!split) {
      logger.verbose(
        `[plugin-evaluation-cache] not caching ${this.plugin}: a file it processed changed after Nx hashed it`
      );
      return false;
    }
    // A pair for a file missing from the file map fails every lookup while the
    // file stays missing, so it is dropped.
    const processed = new Map(
      (carried?.processed ?? []).filter(
        ([file]) => fileMapHash(context, file) !== undefined
      )
    );
    for (const [file, hash] of split.processed) processed.set(file, hash);
    const stamp = await this.storeEntry(
      this.scope(context, fields, createNodesStamp),
      {
        dependencies,
        processed: [...processed].sort(([a], [b]) => (a < b ? -1 : 1)),
      },
      split.call,
      callStartedNs,
      bypassedPluginCaches,
      () => ({ contextFields: fields })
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
    call: CallReads,
    callStartedNs: bigint,
    bypassedPluginCaches: boolean
  ): Promise<boolean> {
    const stamp = await this.storeEntry(
      this.scope(graph, context),
      metadata,
      call,
      callStartedNs,
      bypassedPluginCaches,
      () => ({})
    );
    return stamp !== null;
  }
}
